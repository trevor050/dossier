import { renameSync, writeFileSync } from 'node:fs';
import { createPgDb, databaseUrl, type Db } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { AttioClient, AttioListSync, type PushPlan } from '../server/outreach/attio.js';
import { crmAnalytics, syncFromCrm } from '../server/outreach/crm.js';
import { getSite, type Site } from '../server/sites.js';

const HELP = `Usage: dossier crm <sync|push> attio --site <id> --list <slug>[,<slug>...] [options]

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
  if (command !== 'sync' && command !== 'push') fail(`Unknown crm command: ${command}\n\n${HELP}`);
  if (crm !== 'attio') fail(`Unknown CRM: ${crm ?? '(none)'}. Supported: attio`);
  const siteId = str('site') ?? fail('--site is required');
  const lists = (str('list') ?? fail('--list is required')).split(',').map((s) => s.trim()).filter(Boolean);
  const tokenEnv = str('token-env') ?? 'ATTIO_API_KEY';
  const token = process.env[tokenEnv] ?? '';
  if (!token) fail(`${tokenEnv} is not set`);
  const url = databaseUrl() ?? fail('DATABASE_URL is not set');

  const db = createPgDb(url);
  try {
    await assertSchemaReady(db);
    const site = (await getSite(db, siteId)) ?? fail(`Unknown site: ${siteId}`);
    const client = new AttioClient({ token });
    if (command === 'sync') await sync(db, site, lists, client, { campaign: str('campaign'), campaignAttribute: str('campaign-attr') }, opts.json === true);
    else await push(db, site, lists, client, opts.apply === true, str('out'));
  } finally {
    await db.close();
  }
}

async function sync(db: Db, site: Site, lists: string[], client: AttioClient, map: { campaign?: string; campaignAttribute?: string }, json: boolean) {
  const out = [];
  let failed = false;
  for (const list of lists) {
    const crm = new AttioListSync({ client, listSlug: list, ...map,nextStepAttribute:site.settings.attio_next_step_attribute,waitingOnAttribute:site.settings.attio_waiting_on_attribute });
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
        skipped: result.skipped,
        warnings: result.warnings,
        problems: crm.report.problems,
        requests: client.requests,
        retries: client.retries,
      };
      out.push(summary);
    } catch (err) {
      failed = true;
      out.push({ at: new Date().toISOString(), site: site.id, source: crm.source, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (json) console.log(JSON.stringify(out.length === 1 ? out[0] : out));
  else for (const s of out) console.log(JSON.stringify(s));
  if (failed) process.exitCode = 1;
}

function printPlan(plan: PushPlan) {
  console.log(`${plan.source}: ${plan.entries} entries, ${plan.with_signal} with credited visits, ${plan.changes.length} to update`);
  if (plan.missing_attributes.length) console.log(`  attributes to create: ${plan.missing_attributes.join(', ')}`);
  if (plan.conflicting_attributes.length) console.log(`  CONFLICT (same slug, other type): ${plan.conflicting_attributes.join(', ')}`);
  if (plan.orphaned) console.log(`  ${plan.orphaned} sends whose entry is gone from the list`);
  if (plan.cleared_unlinked) console.log(`  ${plan.cleared_unlinked} entries without a live send: their Dossier values are cleared`);
  for (const c of plan.changes) {
    const parts = Object.entries(c.changes).map(([k, v]) => `${k.replace(/^dossier_/, '')}: ${JSON.stringify(v.from)} -> ${JSON.stringify(v.to)}`);
    console.log(`  #${c.lead_number || '?'} ${c.org || c.entry_id}: ${parts.join('; ')}`);
  }
}

async function push(db: Db, site: Site, lists: string[], client: AttioClient, apply: boolean, outFile: string | undefined) {
  const plans: PushPlan[] = [];
  for (const list of lists) {
    const crm = new AttioListSync({ client, listSlug: list });
    await crm.pull(); // entries + org names for the preview; nothing is stored
    const rows = await crmAnalytics(db, site, crm.source);
    if (apply) {
      const res = await crm.push(rows);
      plans.push(res.plan);
      console.log(JSON.stringify({ source: crm.source, applied: true, created: res.created, updated: res.updated, failed: res.failed }));
      if (res.failed.length) process.exitCode = 1;
    } else {
      const plan = await crm.plan(rows);
      plans.push(plan);
      printPlan(plan);
    }
  }
  if (outFile) {
    const body = JSON.stringify({ dry_run: !apply, site: site.id, plans }, null, 2) + '\n';
    const tmp = `${outFile}.tmp`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, outFile);
  }
}
