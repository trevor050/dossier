import { getConfig, MIN_ADMIN_TOKEN_LENGTH, type DossierConfig } from '../server/config.js';
import { databaseUrl, type Db } from '../server/db.js';
import { appliedMigrations, LATEST_MIGRATION, MIGRATIONS, PrereleaseSchemaError, assertSchemaReady } from '../server/migrations.js';
import { getSettings } from '../server/retention.js';
import { DEFAULT_SITE, hostMatches, invalidateSites, loadSites, moduleOn, siteModules, type Site } from '../server/sites.js';
import { checkSetting, SETTING_KEYS } from '../schemas/site-settings.js';
import { suggest } from '../schemas/validator.js';
import { alertsMode } from '../server/alerts/engine.js';
import { CliError, EXIT, collectUrl, formatChecks, isPgliteUrl, openDb, parseArgs, type Check } from './common.js';
import { metricsChecks, relayChecks } from './doctor-modules.js';
import { privacyUpgradeChanges } from './upgrade-notices.js';
import { privacyOf } from './site-agent.js';

const USAGE = `Usage: dossier doctor [--site <id>] [--url <collector url>] [--offline] [--json]

Checks an install and says what to change. Exit code 0 when no check failed, 1 when one did,
3 when the database is not configured or not reachable.

  --site <id>    check one site (default: every site)
  --url <u>      the collector URL to probe (default: DOSSIER_COLLECT_URL, or DOSSIER_PUBLIC_URL + /api/collect)
  --offline      skip network checks (collector reachability, CORS, page CSP)
  --page-url <u> a page of the site to probe for CORS and CSP, comma separated (default: the root
                 of each listed host; env DOSSIER_PAGE_URL). Use it for a page on another port or
                 path, e.g. http://localhost:3000/contact

Check ids are stable: database.*, auth.*, env.*, retention, collector.*, site.<id>.*`;

type Fetcher = typeof fetch;

export type DoctorOptions = {
  db?: Db;
  siteId?: string;
  url?: string | null;
  offline?: boolean;
  /** Pages to probe for CORS and CSP instead of the root of each listed host. */
  pageUrls?: string[];
  env?: NodeJS.ProcessEnv;
  fetch?: Fetcher;
};

const DOC_KEYS = new Set(['metrics', 'signal_kinds', 'boards']);
const RUNTIME_SERVER_KEY_REASON = 'server events, inbox forms (?kind=message), relay and metrics need it';

function envChecks(config: DossierConfig, env: NodeJS.ProcessEnv): Check[] {
  const checks: Check[] = [];
  if (config.authModes.includes('token')) {
    if (!config.adminToken) {
      checks.push({
        id: 'auth.admin',
        status: config.authModes.includes('cloudflare-access') ? 'warn' : 'fail',
        message: 'DOSSIER_ADMIN_TOKEN is not set: nobody can sign in to the dashboard with a token',
        fix: `Set DOSSIER_ADMIN_TOKEN to a random string of at least ${MIN_ADMIN_TOKEN_LENGTH} characters (dossier token prints one) where Dossier runs.`,
      });
    } else if (config.adminToken.length < MIN_ADMIN_TOKEN_LENGTH) {
      checks.push({ id: 'auth.admin', status: 'fail', message: `DOSSIER_ADMIN_TOKEN is shorter than ${MIN_ADMIN_TOKEN_LENGTH} characters and is refused`, fix: 'Use a longer token: dossier token' });
    } else checks.push({ id: 'auth.admin', status: 'pass', message: 'admin token set' });
  }
  if (config.authModes.includes('cloudflare-access')) {
    const a = config.access;
    const missing = [!a.teamDomain && 'DOSSIER_CF_TEAM_DOMAIN', !a.audiences.length && 'DOSSIER_CF_AUD'].filter(Boolean);
    checks.push(
      missing.length
        ? { id: 'auth.access', status: 'fail', message: `Cloudflare Access sign-in is on but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing`, fix: 'Set both from the Access application (team domain and its AUD tag).' }
        : { id: 'auth.access', status: 'pass', message: `Cloudflare Access for ${a.teamDomain}${a.allowedEmails.length ? ` (${a.allowedEmails.length} allowed emails)` : ''}` },
    );
  }
  checks.push(
    config.publicUrl
      ? { id: 'env.public_url', status: 'pass', message: config.publicUrl }
      : {
          id: 'env.public_url',
          status: 'warn',
          message: 'DOSSIER_PUBLIC_URL is not set: notifications link to the request origin and CLI commands cannot print the collector URL',
          fix: 'Set DOSSIER_PUBLIC_URL to the origin that serves Dossier (e.g. https://example.com when the dashboard is at https://example.com/api/admin).',
        },
  );
  checks.push({
    id: 'env.modules',
    status: 'info',
    message: `alerts=${alertsMode(env)} notifications=${config.notifyUrls.length ? 'on' : 'off'} ipinfo=${config.ipinfoToken ? 'on' : 'off'} reverse_dns=${config.ptr ? 'on' : 'off'}`,
  });
  return checks;
}

/** Stored settings re-read with the write rules: anything invalid is silently ignored at runtime. */
function storedSettingsCheck(site: Site, raw: Record<string, unknown>): Check {
  const id = `site.${site.id}.settings`;
  const problems: string[] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (!(SETTING_KEYS as string[]).includes(k)) {
      const hint = suggest(k, SETTING_KEYS);
      problems.push(`unknown key "${k}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
      continue;
    }
    const r = checkSetting(k, v, 'write');
    // Versioned documents from a newer Dossier are kept as stored (read mode), not ignored.
    if (!r.ok && DOC_KEYS.has(k) && checkSetting(k, v, 'read').ok) continue;
    if (!r.ok) problems.push(`${k}: ${r.errors.map((e) => e.message).join('; ')}`);
  }
  if (!problems.length) return { id, status: 'pass', message: `${Object.keys(raw).length} setting(s) valid` };
  return {
    id,
    status: 'warn',
    message: `stored settings are ignored at runtime: ${problems.join(' | ')}`,
    fix: `Re-apply the site config (dossier site apply --file ...) or fix them with dossier site set ${site.id} key=value (key= removes one).`,
  };
}

async function siteChecks(db: Db, site: Site, raw: Record<string, unknown>, config: DossierConfig): Promise<Check[]> {
  const p = `site.${site.id}`;
  const checks: Check[] = [storedSettingsCheck(site, raw)];
  const privacy = privacyOf(site);
  const relay = privacy.ingest === 'relay';

  const upgrade = privacyUpgradeChanges(site);
  if (upgrade.length) {
    checks.push({
      id: `${p}.upgrade.privacy`,
      status: 'info',
      message: `0.6 privacy changes for this site: ${upgrade.join('; ')}`,
      data: { changes: upgrade },
    });
  }
  if (relay) checks.push(...(await relayChecks(db, site)));
  else if (site.id === DEFAULT_SITE) {
    const hosts = [...site.hosts, ...config.allowedHosts];
    checks.push(
      hosts.length
        ? { id: `${p}.hosts`, status: 'pass', message: `accepts ${hosts.join(', ')} and the collector's own host` }
        : { id: `${p}.hosts`, status: 'info', message: "accepts only the collector's own host (DOSSIER_ALLOWED_HOSTS is empty)", fix: 'Pages on another host: set DOSSIER_ALLOWED_HOSTS or add hosts to the site.' },
    );
  } else {
    checks.push(
      site.hosts.length
        ? { id: `${p}.hosts`, status: 'pass', message: site.hosts.join(', ') }
        : {
            id: `${p}.hosts`,
            status: 'fail',
            message: 'no hosts: every browser request for this site is refused (403)',
            fix: `Add the hosts that serve the pages: "hosts" in the site config file, or dossier site set ${site.id} --add-host example.com`,
          },
    );
  }

  const { rows: counts } = await db.query<{ messages: number; sends: number; rules: number }>(
    `SELECT (SELECT COUNT(*)::int FROM messages WHERE site_id = $1) AS messages,
            (SELECT COUNT(*)::int FROM sends WHERE site_id = $1) AS sends,
            (SELECT COUNT(*)::int FROM alert_rules WHERE site_id = $1) AS rules`,
    [site.id],
  );
  const c = counts[0] ?? { messages: 0, sends: 0, rules: 0 };
  const needsKey = relay || moduleOn(site, 'metrics') || c.messages > 0;
  checks.push(
    site.hasServerKey
      ? { id: `${p}.server_key`, status: 'pass', message: 'set (stored hashed)' }
      : {
          id: `${p}.server_key`,
          status: needsKey ? 'fail' : 'info',
          message: needsKey ? `missing, and this site uses it (${RUNTIME_SERVER_KEY_REASON})` : `none (only needed for backend ingest: ${RUNTIME_SERVER_KEY_REASON})`,
          fix: `dossier site key ${site.id} --json, then store it as a secret in the site's backend`,
        },
  );

  checks.push({
    id: `${p}.privacy`,
    status: 'info',
    message: `ingest=${privacy.ingest} persist=${privacy.persist} ip_storage=${privacy.ip_storage}${privacy.cookieless_by_default ? ' (cookieless)' : ` (cookieless visits: ${privacy.ip_storage_cookieless})`} privacy_signals=${privacy.respect_privacy_signals ? 'honored' : 'ignored'}`,
    data: privacy,
  });
  if (privacy.persist === 'none' && config.ipStorage === 'full' && !site.settings.ip_storage) {
    checks.push({
      id: `${p}.ip_storage`,
      status: 'info',
      message: 'cookieless site with ip_storage=full from the environment: cookieless visits are capped at truncated anyway',
      fix: `Set ip_storage explicitly (truncated or none) in the site config so the promise is visible in one place.`,
    });
  }

  // Module switches come from the preset and `modules` (src/presets.ts); `in_use` is what the site actually uses.
  const modules = siteModules(site);
  const inUse = {
    goals: Boolean(site.settings.goals),
    funnels: Boolean(site.settings.funnels),
    links: privacy.persist === 'link' || privacy.persist === 'localStorage' || privacy.persist === 'cookie',
    inbox_messages: c.messages > 0,
    outreach_sends: c.sends > 0,
    alert_rules: c.rules > 0,
    notifications: siteNotifyOn(site, config),
  };
  const preset = site.settings.preset ?? null;
  checks.push({
    id: `${p}.modules`,
    status: 'info',
    message: `${preset ? `preset ${preset}` : 'no preset (0.5.1 module set)'}: ${Object.entries(modules)
      .map(([k, v]) => `${k}=${v ? 'on' : 'off'}`)
      .join(' ')}; in use: ${Object.entries(inUse).filter(([, v]) => v).map(([k]) => k).join(', ') || 'nothing yet'}`,
    data: { preset, ...modules, in_use: inUse },
  });
  checks.push(...(await metricsChecks(db, site)));
  if (!site.settings.goals) {
    checks.push({
      id: `${p}.goals`,
      status: 'info',
      message: 'no conversion goals: nothing counts as a conversion except tel:/mailto: clicks',
      fix: 'Map the site\'s own form submissions or backend events to goals: settings.goals = "event_name:Label,..." (see the recipe for your preset).',
    });
  }
  return checks;
}

function siteNotifyOn(site: Site, config: DossierConfig): boolean {
  return Boolean(site.settings.notify_url) || config.notifyUrls.length > 0;
}

/** Content-Security-Policy directives that matter for the tracker. */
export function cspProblems(csp: string, pageOrigin: string, collectorOrigin: string): string[] {
  if (pageOrigin === collectorOrigin) return [];
  const directives = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives.set(name.toLowerCase(), values);
  }
  const allows = (directive: string) => {
    const values = directives.get(directive) ?? directives.get('default-src');
    if (!values) return true;
    const host = new URL(collectorOrigin).host;
    return values.some((v) => v === '*' || v === collectorOrigin || v === `https:` || v.replace(/\/+$/, '') === collectorOrigin || v === host || (v.startsWith('*.') && host.endsWith(v.slice(1))) || (v.startsWith('https://*.') && host.endsWith(v.slice('https://*'.length))));
  };
  const out: string[] = [];
  if (!allows('script-src')) out.push('script-src');
  if (!allows('connect-src')) out.push('connect-src');
  return out;
}

async function networkChecks(sites: Site[], url: string, config: DossierConfig, doFetch: Fetcher, pageUrls: string[] = []): Promise<Check[]> {
  const checks: Check[] = [];
  const get = (u: string, init?: RequestInit) => doFetch(u, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
  let collectorOrigin: string;
  try {
    collectorOrigin = new URL(url).origin;
  } catch {
    return [{ id: 'collector.url', status: 'fail', message: `not a URL: ${url}`, fix: 'Pass --url https://host/api/collect or set DOSSIER_COLLECT_URL.' }];
  }
  try {
    const res = await get(url);
    const type = res.headers.get('content-type') ?? '';
    checks.push(
      res.ok && /javascript/.test(type)
        ? { id: 'collector.script', status: 'pass', message: `${url} serves the tracker` }
        : { id: 'collector.script', status: 'fail', message: `${url} answered ${res.status} ${type || '(no content-type)'} instead of the tracker script`, fix: 'Check the route: the collector must be mounted at this URL (Vercel: api/collect.ts; Node: dossier serve).' },
    );
  } catch (err) {
    checks.push({ id: 'collector.script', status: 'fail', message: `cannot reach ${url}: ${err instanceof Error ? err.message : err}`, fix: 'Deploy first, or pass --url, or use --offline to skip network checks.' });
    return checks;
  }
  // Pages to probe: the given page URLs (any port or path), else the root of each listed host.
  const probes: Array<{ site: Site; host: string; page: URL }> = [];
  if (pageUrls.length) {
    for (const raw of pageUrls) {
      let page: URL;
      try {
        page = new URL(raw);
      } catch {
        checks.push({ id: 'page_url', status: 'fail', message: `not a URL: ${raw}`, fix: 'Pass --page-url http(s)://host[:port]/path' });
        continue;
      }
      const host = page.host.toLowerCase();
      const site = sites.find((s) => (s.id === DEFAULT_SITE ? [...s.hosts, ...config.allowedHosts] : s.hosts).some((h) => hostMatches(h, host)));
      if (!site) {
        checks.push({
          id: `page_url.${host}`,
          status: 'fail',
          message: `no site lists ${host}${page.port ? ' (hosts match with their port)' : ''}`,
          fix: `Add "${host}" to the site's hosts in dossier/site.json and run dossier site apply.`,
        });
        continue;
      }
      if (privacyOf(site).ingest !== 'relay') probes.push({ site, host, page });
    }
  } else {
    for (const site of sites) {
      if (privacyOf(site).ingest === 'relay') continue;
      const hosts = site.id === DEFAULT_SITE ? [...site.hosts, ...config.allowedHosts] : site.hosts;
      for (const host of hosts.filter((h) => !h.startsWith('*.')).slice(0, 5)) {
        probes.push({ site, host, page: new URL(/^(localhost|127\.)/.test(host) ? `http://${host}/` : `https://${host}/`) });
      }
    }
  }
  for (const { site, host, page } of probes) {
    const origin = page.origin;
    const id = `site.${site.id}.origin.${host}`;
    try {
      const res = await get(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
      const acao = res.headers.get('access-control-allow-origin');
      checks.push(
        origin === collectorOrigin || (res.status === 204 && acao === origin)
          ? { id, status: 'pass', message: `collector accepts browser events from ${origin}` }
          : {
              id,
              status: 'fail',
              message: `collector refused a preflight from ${origin} (${res.status}${acao ? `, allow-origin ${acao}` : ''})`,
              fix: `The deployed collector does not list ${host} for site "${site.id}": apply the site config against the database the deployment uses, and wait 30 s for its cache.`,
            },
      );
    } catch (err) {
      checks.push({ id, status: 'warn', message: `preflight failed: ${err instanceof Error ? err.message : err}` });
    }
    try {
      const res = await get(page.href);
      const csp = res.headers.get('content-security-policy');
      const problems = csp ? cspProblems(csp, origin, collectorOrigin) : [];
      checks.push(
        problems.length
          ? {
              id: `site.${site.id}.csp.${host}`,
              status: 'fail',
              message: `${page.href} sends a Content-Security-Policy whose ${problems.join(' and ')} does not allow ${collectorOrigin}`,
              fix: `Add ${collectorOrigin} to ${problems.join(' and ')} in the site's CSP, or serve the collector from the site's own origin (proxy /api/collect).`,
            }
          : { id: `site.${site.id}.csp.${host}`, status: 'pass', message: csp ? `${page.href}: CSP allows the collector` : `${page.href} sends no CSP header` },
      );
    } catch {
      checks.push({
        id: `site.${site.id}.csp.${host}`,
        status: 'skip',
        message: `could not load ${page.href} to read its CSP`,
        fix: 'If the site runs on another port or path, pass it: --page-url http://host:port/path (or DOSSIER_PAGE_URL).',
      });
    }
  }
  return checks;
}

/** Run every check. Never throws for a failed check; returns them all. */
export async function runDoctor(opts: DoctorOptions = {}): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const config = getConfig(env);
  const checks: Check[] = [];
  const url = databaseUrl(env);
  if (!opts.db && !url) {
    checks.push({
      id: 'database.url',
      status: 'fail',
      message: 'DATABASE_URL is not set',
      fix: 'Set DATABASE_URL to your Postgres URL (in the environment or .env). For a local trial: DATABASE_URL=pglite:./.dossier/db',
    });
    return [...checks, ...envChecks(config, env)];
  }
  checks.push({ id: 'database.url', status: 'pass', message: opts.db ? 'provided' : isPgliteUrl(url) ? `embedded (${url})` : redactUrl(url!) });
  let db = opts.db;
  try {
    db ??= await openDb(url);
    await db.query('SELECT 1');
    checks.push({ id: 'database.reachable', status: 'pass', message: 'connected' });
  } catch (err) {
    checks.push({
      id: 'database.reachable',
      status: 'fail',
      message: `cannot connect: ${err instanceof Error ? err.message : err}`,
      fix: isPgliteUrl(url)
        ? 'PGlite serves one process: stop `dossier serve` or any other command using this directory, then retry. A process killed while writing can leave the directory unreadable; for a local trial, delete it and run `dossier migrate` again.'
        : 'Check DATABASE_URL (host, port, user, password, database), network access from this machine, and DOSSIER_DB_SSL=no-verify for self-signed certificates.',
    });
    if (db && !opts.db) await db.close().catch(() => {});
    return [...checks, ...envChecks(config, env)];
  }
  try {
    const applied = await appliedMigrations(db);
    const pending = MIGRATIONS.filter((m) => !applied.includes(m.id));
    if (pending.length) {
      checks.push({
        id: 'database.migrations',
        status: 'fail',
        message: applied.length ? `${pending.length} migration(s) pending (at ${Math.max(...applied)}, latest ${LATEST_MIGRATION})` : 'Dossier tables are missing',
        fix: 'Run: dossier migrate (uses DOSSIER_MIGRATE_URL or the unpooled URL when set)',
      });
      return [...checks, ...envChecks(config, env)];
    }
    await assertSchemaReady(db);
    checks.push({ id: 'database.migrations', status: 'pass', message: `schema at ${LATEST_MIGRATION}` });

    checks.push(...envChecks(config, env));
    const retention = await getSettings(db);
    checks.push({
      id: 'retention',
      status: 'info',
      message: `instance-wide: human visits ${retention.retention_human_days} d, bots ${retention.retention_bot_days} d, replay ${retention.retention_replay_days} d (dossier retention --json to change)`,
      data: retention,
    });

    invalidateSites(db);
    let sites = await loadSites(db);
    if (opts.siteId) {
      sites = sites.filter((s) => s.id === opts.siteId);
      if (!sites.length) {
        checks.push({ id: `site.${opts.siteId}.exists`, status: 'fail', message: `no site "${opts.siteId}"`, fix: 'Create it: dossier site apply --file dossier/site.json' });
      }
    } else {
      // The default site is checked only when it is in use (no other site, or hosts configured).
      const others = sites.filter((s) => s.id !== DEFAULT_SITE);
      if (others.length && !config.allowedHosts.length) sites = others;
    }
    const { rows } = await db.query<{ id: string; settings: Record<string, unknown> | null }>(`SELECT id, settings FROM sites`);
    const raw = new Map(rows.map((r) => [r.id, r.settings ?? {}]));
    for (const site of sites) {
      if (opts.siteId) checks.push({ id: `site.${site.id}.exists`, status: 'pass', message: site.name });
      checks.push(...(await siteChecks(db, site, raw.get(site.id) ?? {}, config)));
    }

    const target = opts.url === undefined ? collectUrl(undefined, env) : opts.url;
    if (opts.offline) checks.push({ id: 'collector', status: 'skip', message: '--offline' });
    else if (!target) {
      checks.push({
        id: 'collector',
        status: 'skip',
        message: 'no collector URL to probe',
        fix: 'Pass --url https://<host>/api/collect, or set DOSSIER_PUBLIC_URL / DOSSIER_COLLECT_URL, to check reachability, CORS and CSP.',
      });
    } else checks.push(...(await networkChecks(sites, target, config, opts.fetch ?? fetch, opts.pageUrls ?? splitList(env.DOSSIER_PAGE_URL))));
  } catch (err) {
    if (err instanceof PrereleaseSchemaError) checks.push({ id: 'database.migrations', status: 'fail', message: err.message, fix: 'Recreate the database, then dossier migrate.' });
    else throw err;
  } finally {
    if (!opts.db) await db.close().catch(() => {});
  }
  return checks;
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(set)';
  }
}

function splitList(v: string | undefined): string[] {
  return (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
}

export async function doctorCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { booleans: ['offline'], strings: ['site', 'url', 'page-url'] }, USAGE);
  if (args.bool('help')) {
    console.log(USAGE);
    return EXIT.ok;
  }
  const pageUrls = args.str('page-url');
  const checks = await runDoctor({ siteId: args.str('site'), url: args.str('url'), offline: args.bool('offline'), ...(pageUrls ? { pageUrls: splitList(pageUrls) } : {}) });
  const failed = checks.filter((c) => c.status === 'fail');
  const environment = failed.some((c) => c.id === 'database.url' || c.id === 'database.reachable');
  if (args.json) console.log(JSON.stringify({ ok: !failed.length, checks }, null, 2));
  else {
    console.log(formatChecks(checks));
    console.log(failed.length ? `\n${failed.length} check(s) failed.` : '\nNo failures.');
  }
  return failed.length ? (environment ? EXIT.environment : EXIT.failed) : EXIT.ok;
}

export { CliError };
