import { openDb } from './common.js';
import { randomUUID } from 'node:crypto';
import { writeProspect } from '../server/outreach/prospect-state.js';
import { importAttioSnapshot } from '../server/outreach/attio-snapshot.js';
import { attioEnabled, diffAttio } from '../server/outreach/crm-reconcile.js';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { databaseUrl, type Db } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { AttioClient, AttioListSync, type PushPlan } from '../server/outreach/attio.js';
import { crmAnalytics, syncFromCrm } from '../server/outreach/crm.js';
import { getSite, moduleOffMessage, type Site } from '../server/sites.js';

const HELP = `Usage: dossier crm <upsert|set|note> --site <id> [--actor <name>] [--file <json>]
       dossier crm import-attio-snapshot <dir> --site <id> [--list <slug>]
       dossier crm diff-attio --site <id> --list <slug> [--out <private-json>]
       dossier crm <sync|push> attio --site <id> --list <slug>[,<slug>...] [options]

  sync attio   Pull every entry of the lists (and their people and companies) into sends of
               source attio:<slug>. Stages fill outcome columns (sticky), "Sent at (actual)"
               confirms the send. Campaign = the entry's wave. A first sync takes over the
               matching rows of the send manifest (same email, and same wave or send time
               within 12 h), keeping their links. Safe to re-run.
               --campaign C        campaign for every entry
               --campaign-attr A   entry attribute naming the campaign (default: wave; else the arm)
  push attio   Write Dossier's inferred activity onto each entry, in its own "Site: ..."
               attributes (dossier_*). Dry run by default: prints the per-entry diff.
               --apply        create missing attributes and write the diff
               --out <file>   also write the plan as JSON

The token comes from ATTIO_API_KEY (or the variable named by --token-env). Needs DATABASE_URL.
See docs/outreach.md.`;

function parse(argv: string[]) {
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (name === 'apply' || name === 'json' || next === undefined || next.startsWith('--')) opts[name] = true;
      else {
        opts[name] = next;
        i++;
      }
    } else positional.push(a);
  }
  return { opts, positional, str: (n: string) => (typeof opts[n] === 'string' ? (opts[n] as string) : undefined) };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

export async function crmCommand(argv: string[]): Promise<void> {
  const { opts, positional, str } = parse(argv);
  const [command, crm] = positional;
  if (!command || opts.help || command === 'help') {
    console.log(HELP);
    return;
  }
  const native = ['upsert', 'set', 'note', 'import-attio-snapshot'].includes(command);
  if (!native && !['sync', 'push', 'diff-attio'].includes(command)) fail(`Unknown crm command: ${command}\n\n${HELP}`);
  if (!native && !attioEnabled()) {
    console.log(JSON.stringify({ disabled: true, reason: 'DOSSIER_ATTIO=off' }));
    return;
  }
  if (!native && command !== 'diff-attio' && crm !== 'attio') fail('Supported CRM: attio');
  const siteId = str('site') ?? fail('--site is required');
  const lists = native
    ? []
    : (str('list') ?? fail('--list is required'))
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const tokenEnv = str('token-env') ?? 'ATTIO_API_KEY';
  const token = native ? '' : (process.env[tokenEnv] ?? '');
  if (!native && !token) fail(`${tokenEnv} is not set`);
  const url = databaseUrl() ?? fail('DATABASE_URL is not set');

  const db = await openDb(url);
  try {
    await assertSchemaReady(db);
    const site = (await getSite(db, siteId)) ?? fail(`Unknown site: ${siteId}`);
    const off = moduleOffMessage(site, 'outreach');
    if (off) fail(off);
    if (native) {
      if (command === 'import-attio-snapshot') {
        if (!crm) throw new Error('Snapshot directory is required');
        console.log(JSON.stringify(await importAttioSnapshot(db, site.id, crm, { listSlug: str('list') })));
      } else {
        const file = str('file');
        const raw = file ? readFileSync(file, 'utf8') : await readStdin();
        if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('CRM JSON exceeds 64 KB');
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          throw new Error('CRM input must be valid JSON');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected a JSON object');
        console.log(
          JSON.stringify(
            await writeProspect(db, site, command as 'upsert' | 'set' | 'note', body as Record<string, unknown>, {
              actor: str('actor') ?? 'cli',
              source: 'cli',
            }),
          ),
        );
      }
      return;
    }
    const client = new AttioClient({ token });
    if (command === 'diff-attio') {
      const reports = [];
      for (const list of lists) {
        const crm = new AttioListSync({
          client,
          listSlug: list,
          nextStepAttribute: site.settings.attio_next_step_attribute,
          waitingOnAttribute: site.settings.attio_waiting_on_attribute,
          notes: false,
        });
        reports.push({ list, ...(await diffAttio(db, site.id, await crm.pull())) });
      }
      if (str('out')) privateJson(str('out')!, { site: site.id, reports });
      console.log(
        JSON.stringify({
          site: site.id,
          reports: reports.map((r) => ({
            ...r,
            rows: r.rows.map(({ send_id, external_id, fields }) => ({ send_id, external_id, fields })),
          })),
        }),
      );
      return;
    }
    if (command === 'sync')
      await sync(
        db,
        site,
        lists,
        client,
        { campaign: str('campaign'), campaignAttribute: str('campaign-attr') },
        opts.json === true,
      );
    else await push(db, site, lists, client, opts.apply === true, str('out'));
  } finally {
    await db.close();
  }
}

async function sync(
  db: Db,
  site: Site,
  lists: string[],
  client: AttioClient,
  map: { campaign?: string; campaignAttribute?: string },
  json: boolean,
) {
  const out = [];
  let failed = false;
  for (const list of lists) {
    const crm = new AttioListSync({
      client,
      listSlug: list,
      ...map,
      nextStepAttribute: site.settings.attio_next_step_attribute,
      waitingOnAttribute: site.settings.attio_waiting_on_attribute,
    });
    try {
      const result = await syncFromCrm(db, site.id, crm);
      const summary = {
        at: new Date().toISOString(),
        site: site.id,
        source: crm.source,
        entries: crm.report.entries,
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
        adopted: result.adopted ?? 0,
        skipped: result.skipped.length,
        warnings: result.warnings.length,
        problems: crm.report.problems.length,
        requests: client.requests,
        retries: client.retries,
      };
      out.push(summary);
    } catch (err) {
      failed = true;
      out.push({
        at: new Date().toISOString(),
        site: site.id,
        source: crm.source,
        error: err instanceof Error ? err.name : 'sync_failed',
      });
    }
  }
  if (json) console.log(JSON.stringify(out.length === 1 ? out[0] : out));
  else for (const s of out) console.log(JSON.stringify(s));
  if (failed) process.exitCode = 1;
}

function printPlan(plan: PushPlan) {
  console.log(
    `${plan.source}: ${plan.entries} entries, ${plan.with_signal} with credited visits, ${plan.changes.length} to update`,
  );
  if (plan.missing_attributes.length) console.log(`  attributes to create: ${plan.missing_attributes.join(', ')}`);
  if (plan.conflicting_attributes.length)
    console.log(`  CONFLICT (same slug, other type): ${plan.conflicting_attributes.join(', ')}`);
  if (plan.orphaned) console.log(`  ${plan.orphaned} sends whose entry is gone from the list`);
  if (plan.cleared_unlinked)
    console.log(`  ${plan.cleared_unlinked} entries without a live send: their Dossier values are cleared`);
  for (const c of plan.changes) console.log(JSON.stringify({ entry_id: c.entry_id, fields: Object.keys(c.changes) }));
}

async function push(
  db: Db,
  site: Site,
  lists: string[],
  client: AttioClient,
  apply: boolean,
  outFile: string | undefined,
) {
  const plans: PushPlan[] = [];
  for (const list of lists) {
    const crm = new AttioListSync({ client, listSlug: list });
    await crm.pull(); // entries + org names for the preview; nothing is stored
    const rows = await crmAnalytics(db, site, crm.source);
    if (apply) {
      const res = await crm.push(rows);
      plans.push(res.plan);
      console.log(
        JSON.stringify({
          source: crm.source,
          applied: true,
          created: res.created,
          updated: res.updated,
          failed: res.failed.map((f) => ({ externalId: f.externalId })),
        }),
      );
      if (res.failed.length) process.exitCode = 1;
    } else {
      const plan = await crm.plan(rows);
      plans.push(plan);
      printPlan(plan);
    }
  }
  if (outFile) {
    privateJson(outFile, { dry_run: !apply, site: site.id, plans });
  }
}

function privateJson(file: string, value: unknown) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}
async function readStdin(): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const b = Buffer.from(chunk);
    size += b.length;
    if (size > 64 * 1024) throw new Error('CRM JSON exceeds 64 KB');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}
