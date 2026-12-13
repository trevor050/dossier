import { publicSiteSettings } from '../server/admin/api.js';
import { getConfig } from '../server/config.js';
import { databaseUrl, type Db } from '../server/db.js';
import { assertSchemaReady, SchemaNotReadyError } from '../server/migrations.js';
import {
  createSite,
  getSite,
  issueServerKey,
  loadSites,
  normalizeHost,
  parseSiteSettings,
  serverKeyInfo,
  siteConfig,
  updateSite,
  type Site,
} from '../server/sites.js';
import { checkSiteConfig, formatErrors, type SiteConfigFile } from '../schemas/index.js';
import { issueReadToken, revokeReadToken } from '../server/read-token.js';
import { CliError, EXIT, collectUrl, emit, openDb, parseArgs, readJsonFile, type Args } from './common.js';

/**
 * The machine-readable side of `dossier site`: `apply` (declarative, idempotent), `show` (what to
 * paste where), and `--json` forms of list/add/set/key.
 */

const USAGE = `Usage: dossier site <command> [--json]

  apply --file <site.json> [--dry-run] [--prune]
                    Create or update the site described by a config file (idempotent).
                    --dry-run validates the file (no database needed) and, when a database is
                    configured, prints what would change. --prune removes settings the file omits.
  show <id>         The site, its privacy mode, the tracker snippet and collector URL
  token <id> --read [--label <name>] [--rotate | --revoke]
                    The dsr_ read token a host dashboard embeds analytics with (idempotent)
  list | add | set | key   (see dossier site --help)`;

export async function withSchemaDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const db = await openDb();
  try {
    try {
      await assertSchemaReady(db);
    } catch (err) {
      if (err instanceof SchemaNotReadyError) {
        throw new CliError(err.message, 'schema_not_ready', EXIT.environment, 'Run: dossier migrate');
      }
      throw new CliError(
        `cannot reach the database: ${err instanceof Error ? err.message : err}`,
        'database_unreachable',
        EXIT.environment,
        'Check DATABASE_URL (host, port, credentials, sslmode) and that the database is running.',
      );
    }
    return await fn(db);
  } finally {
    await db.close();
  }
}

/** Effective privacy behavior of a site (settings over environment). */
export function privacyOf(site: Site) {
  const config = siteConfig(getConfig(), site);
  const s = site.settings as Site['settings'] & { ingest?: string; respect_privacy_signals?: boolean };
  const persist = s.persist ?? 'localStorage';
  const ingest = s.ingest ?? 'browser';
  const cookieless = persist === 'none' || ingest === 'relay';
  return {
    ingest,
    persist,
    cookieless_by_default: cookieless,
    ip_storage: config.ipStorage,
    ip_storage_cookieless: config.ipStorage === 'full' ? 'truncated' : config.ipStorage,
    respect_privacy_signals: s.respect_privacy_signals ?? true,
  };
}

/** The tracker snippet that matches the site's settings (the tracker reads its options from data attributes). */
export function trackerSnippet(site: Site, url: string): string {
  const s = site.settings;
  const attrs: string[] = [];
  if (s.persist && s.persist !== 'localStorage') attrs.push(`data-persist="${s.persist}"`);
  if (s.sections) attrs.push(`data-sections="${s.sections}"`);
  if (s.link_params) attrs.push(`data-link-params="${s.link_params}"`);
  if (s.opt_out_param) attrs.push(`data-opt-out-params="${s.opt_out_param}"`);
  if (s.goals || s.funnels) attrs.push('data-forms');
  return `<script defer src="${url}"${attrs.length ? ` ${attrs.join(' ')}` : ''}></script>`;
}

function siteJson(site: Site) {
  return { id: site.id, name: site.name, hosts: site.hosts, has_server_key: site.hasServerKey, created_at: site.createdAt, settings: publicSiteSettings(site.settings) };
}

export function showSite(site: Site) {
  const url = collectUrl(undefined);
  const collector = url ?? 'https://<your-dossier-host>/api/collect';
  return {
    site: siteJson(site),
    privacy: privacyOf(site),
    collector: {
      url: collector,
      configured: Boolean(url),
      ...(url ? {} : { fix: 'Set DOSSIER_PUBLIC_URL (the origin serving /api/admin) or DOSSIER_COLLECT_URL so commands can print the real URL.' }),
      tracker_snippet: trackerSnippet(site, collector),
      bundled_init: `import { initDossier } from '@trevor050/dossier/client';\ninitDossier({ endpoint: '${collector}'${site.settings.persist && site.settings.persist !== 'localStorage' ? `, persist: '${site.settings.persist}'` : ''} });`,
      server_events: `${collector}?kind=server`,
      inbox_messages: `${collector}?kind=message`,
      server_key_header: 'Authorization: Bearer <dsk_ server key>',
    },
    test: `dossier verify --site ${site.id} --json`,
  };
}

type ApplyPlan = { action: 'create' | 'update' | 'unchanged'; changes: string[]; removed: string[] };

function planApply(existing: Site | null, rawStored: Record<string, unknown> | null, file: SiteConfigFile, prune: boolean): ApplyPlan {
  if (!existing) return { action: 'create', changes: ['name', 'hosts', ...Object.keys(file.settings ?? {})].filter((k) => k !== 'name' || file.name), removed: [] };
  const changes: string[] = [];
  if (file.name && file.name !== existing.name) changes.push('name');
  if (file.hosts) {
    const want = file.hosts.map((h) => normalizeHost(h) ?? h);
    if (want.join(',') !== existing.hosts.join(',')) changes.push('hosts');
  }
  const stored = parseSiteSettings(rawStored ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(file.settings ?? {})) {
    if (v === null ? k in stored : JSON.stringify(stored[k]) !== JSON.stringify(v)) changes.push(k);
  }
  const removed = prune ? Object.keys(rawStored ?? {}).filter((k) => k !== 'team' && !(k in (file.settings ?? {}))) : [];
  return { action: changes.length || removed.length ? 'update' : 'unchanged', changes, removed };
}

async function rawSettings(db: Db, id: string): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query<{ settings: Record<string, unknown> | null }>(`SELECT settings FROM sites WHERE id = $1`, [id]);
  return rows[0] ? (rows[0].settings ?? {}) : null;
}

async function apply(args: Args): Promise<number> {
  const { path, value } = readJsonFile(args.str('file'), USAGE);
  const check = checkSiteConfig(value);
  if (!check.ok) {
    throw new CliError(`${path} is invalid:\n${formatErrors(check.errors, '  ')}`, 'invalid_config', EXIT.usage, 'Fix the fields listed above; the schema is schemas/site-config.schema.json (dossier schema site-config).', {
      errors: check.errors,
    });
  }
  const file = check.value;
  const prune = args.bool('prune');

  if (args.bool('dry-run')) {
    // Offline validation always; a diff only when a database is configured and reachable.
    let plan: ApplyPlan | null = null;
    let note = 'valid (no database configured, so no diff)';
    if (databaseUrl()) {
      try {
        plan = await withSchemaDb(async (db) => planApply(await getSite(db, file.site), await rawSettings(db, file.site), file, prune));
        note = plan.action === 'unchanged' ? 'valid; already applied' : `valid; would ${plan.action} site "${file.site}"`;
      } catch (err) {
        note = `valid (database not checked: ${err instanceof Error ? err.message : err})`;
      }
    }
    emit(args, { dry_run: true, file: path, site: file.site, valid: true, ...(plan ? { plan } : {}) }, () =>
      [`${path}: ${note}`, ...(plan ? [...plan.changes.map((c) => `  change  ${c}`), ...plan.removed.map((c) => `  remove  ${c}`)] : [])].join('\n'),
    );
    return EXIT.ok;
  }

  return withSchemaDb(async (db) => {
    const existing = await getSite(db, file.site);
    const stored = await rawSettings(db, file.site);
    const plan = planApply(existing, stored, file, prune);
    let site: Site;
    try {
      if (!existing) site = await createSite(db, { id: file.site, name: file.name, hosts: file.hosts ?? [], settings: file.settings ?? {} });
      else if (plan.action === 'unchanged') site = existing;
      else {
        const settings: Record<string, unknown> = { ...(file.settings ?? {}) };
        for (const k of plan.removed) settings[k] = null;
        site = await updateSite(db, file.site, { name: file.name, hosts: file.hosts, settings });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CliError(message, /already belongs/.test(message) ? 'host_taken' : 'apply_failed', EXIT.failed, /already belongs/.test(message) ? 'A host can belong to one site only: remove it from the other site (dossier site set <other> --remove-host <host>) or from this file.' : undefined);
    }
    const action = existing ? (plan.action === 'unchanged' ? 'unchanged' : 'updated') : 'created';
    const next = !site.hasServerKey && (site.settings.goals || file.preset === 'business' || file.preset === 'product') ? `dossier site key ${site.id} --json` : `dossier site show ${site.id} --json`;
    emit(args, { action, site: siteJson(site), changed: plan.changes, removed: plan.removed, next }, () =>
      [`${action} site "${site.id}"${plan.changes.length ? ` (${plan.changes.join(', ')})` : ''}${plan.removed.length ? `, removed ${plan.removed.join(', ')}` : ''}`, `next: ${next}`].join('\n'),
    );
    return EXIT.ok;
  });
}

/** `dossier site apply|show`, and `--json` for every site subcommand. */
export async function siteAgentCommand(cmd: string, argv: string[]): Promise<number> {
  const args = parseArgs(
    argv,
    { booleans: ['dry-run', 'prune', 'rotate', 'team', 'read', 'revoke'], strings: ['file', 'name', 'hosts', 'add-host', 'remove-host', 'label'] },
    USAGE,
  );
  if (args.bool('help')) {
    console.log(USAGE);
    return EXIT.ok;
  }
  if (cmd === 'apply') return apply(args);
  const [id, ...kv] = args.positional;
  return withSchemaDb(async (db) => {
    switch (cmd) {
      case 'list': {
        const sites = await loadSites(db);
        emit(args, { sites: sites.map(siteJson) }, () => sites.map((s) => s.id).join('\n'));
        return EXIT.ok;
      }
      case 'show': {
        if (!id) throw new CliError('site id required', 'usage', EXIT.usage, 'dossier site show <id> --json');
        const site = await getSite(db, id);
        if (!site) throw new CliError(`no site "${id}"`, 'site_missing', EXIT.failed, `Create it: dossier site apply --file dossier/site.json (or dossier init --preset <p> --site ${id} first)`);
        const shown = showSite(site);
        emit(args, shown, () =>
          [
            `${site.id} (${site.name})  hosts: ${site.hosts.join(', ') || '(none)'}  server key: ${site.hasServerKey ? 'set' : 'none'}`,
            `privacy: ${Object.entries(shown.privacy).map(([k, v]) => `${k}=${v}`).join(' ')}`,
            `collector: ${shown.collector.url}${shown.collector.configured ? '' : `  (${shown.collector.fix})`}`,
            `snippet:   ${shown.collector.tracker_snippet}`,
            `test:      ${shown.test}`,
          ].join('\n'),
        );
        return EXIT.ok;
      }
      case 'key': {
        if (!id) throw new CliError('site id required', 'usage', EXIT.usage, 'dossier site key <id> [--rotate] --json');
        const info = await serverKeyInfo(db, id);
        if (!info) throw new CliError(`no site "${id}"`, 'site_missing', EXIT.failed, 'Create the site first: dossier site apply --file dossier/site.json');
        if (info.exists && !args.bool('rotate')) {
          emit(args, { site: id, created: false, created_at: info.createdAt, note: 'The site already has a server key. Keys are stored hashed and cannot be shown again; --rotate replaces it (the old key stops working).' }, () => '');
          return EXIT.ok;
        }
        const key = await issueServerKey(db, id);
        emit(args, { site: id, created: true, rotated: info.exists, server_key: key, store_as: 'DOSSIER_SERVER_KEY (a secret in the site backend)' }, () => key);
        return EXIT.ok;
      }
      case 'token': {
        const usage = 'dossier site token <id> --read [--label <name>] [--rotate | --revoke] --json';
        if (!id || !args.bool('read')) throw new CliError('site id and --read required (read tokens are the only kind)', 'usage', EXIT.usage, usage);
        if (args.bool('rotate') && args.bool('revoke')) throw new CliError('--rotate and --revoke exclude each other', 'usage', EXIT.usage, usage);
        if (!(await getSite(db, id))) throw new CliError(`no site "${id}"`, 'site_missing', EXIT.failed, 'Create the site first: dossier site apply --file dossier/site.json');
        if (args.bool('revoke')) {
          const revoked = await revokeReadToken(db, id);
          emit(args, { site: id, revoked }, () => (revoked ? 'revoked' : 'no read token'));
          return EXIT.ok;
        }
        const { rows } = await db.query<{ label: string; created_at: string }>(`SELECT label, created_at::text FROM site_read_tokens WHERE site_id = $1`, [id]);
        if (rows[0] && !args.bool('rotate')) {
          emit(args, { site: id, created: false, label: rows[0].label, created_at: rows[0].created_at, note: 'The site already has a read token. Tokens are stored hashed and cannot be shown again; --rotate replaces it.' }, () => '');
          return EXIT.ok;
        }
        const token = await issueReadToken(db, id, args.str('label') ?? 'default', args.bool('rotate'));
        emit(args, { site: id, created: true, rotated: Boolean(rows[0]), read_token: token, store_as: 'a secret of the host dashboard backend (docs/embed.md)' }, () => token);
        return EXIT.ok;
      }
      case 'add':
      case 'set': {
        if (!id) throw new CliError('site id required', 'usage', EXIT.usage, `dossier site ${cmd} <id> [key=value ...] --json`);
        const settings: Record<string, unknown> = {};
        for (const p of kv) {
          const i = p.indexOf('=');
          if (i <= 0) throw new CliError(`expected key=value, got "${p}"`, 'usage', EXIT.usage);
          settings[p.slice(0, i)] = p.slice(i + 1);
        }
        if (args.bool('team')) settings.team = true;
        try {
          const site =
            cmd === 'add'
              ? await createSite(db, { id, name: args.str('name'), hosts: args.str('hosts') ? [args.str('hosts')!] : [], settings })
              : await updateSite(db, id, {
                  name: args.str('name'),
                  hosts: args.str('hosts') !== undefined ? [args.str('hosts')!] : undefined,
                  addHosts: args.str('add-host') ? [args.str('add-host')!] : undefined,
                  removeHosts: args.str('remove-host') ? [args.str('remove-host')!] : undefined,
                  settings,
                });
          emit(args, { site: siteJson(site) }, () => site.id);
        } catch (err) {
          throw new CliError(err instanceof Error ? err.message : String(err), 'invalid_setting', EXIT.usage, 'Valid keys and values: dossier schema site-settings');
        }
        return EXIT.ok;
      }
      default:
        throw new CliError(`unknown site command "${cmd}"`, 'usage', EXIT.usage, USAGE);
    }
  });
}
