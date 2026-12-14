import { openDb } from './common.js';
import { issueReadToken, revokeReadToken } from '../server/read-token.js';
import { MODULE_NAMES, PRESET_NAMES, PRESETS, trackerChunks, trackerSnippet } from '../presets.js';
import { links as listLinks, publicSiteSettings } from '../server/admin/api.js';
import { getConfig } from '../server/config.js';
import { databaseUrl, type Db } from '../server/db.js';
import { createLink, deleteLink, findLink } from '../server/links.js';
import { assertSchemaReady } from '../server/migrations.js';
import { dashboardBase } from '../server/notify.js';
import {
  createSite,
  getSite,
  issueServerKey,
  loadSites,
  serverKeyInfo,
  SITE_SETTING_KEYS,
  siteModules,
  updateSite,
  type Site,
} from '../server/sites.js';

/** Parsed `--name value` options and positional arguments of a subcommand. */
function parse(argv: string[], booleans: string[]) {
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (booleans.includes(name) || next === undefined || next.startsWith('--')) opts[name] = true;
      else {
        opts[name] = next;
        i++;
      }
    } else positional.push(a);
  }
  const str = (name: string) => (typeof opts[name] === 'string' ? (opts[name] as string) : undefined);
  return { opts, positional, str };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const url = databaseUrl();
  if (!url) fail('DATABASE_URL is not set. Put it in .env or export it.');
  const db = await openDb(url);
  try {
    await assertSchemaReady(db);
    return await fn(db);
  } finally {
    await db.close();
  }
}

const SITE_HELP = `Usage: dossier site <command>

  list                                  Every site with its hosts, team flag and server key status
  add <id> [--name N] [--hosts a,b] [--team] [key=value ...]
                                        Create a site. Ids: lowercase letters, digits, dashes
  set <id> [--name N] [--hosts a,b] [--add-host h] [--remove-host h] [--team true|false] [key=value ...]
                                        Change a site; key= (empty) removes a setting
  token <id> --read [--label N] [--rotate|--revoke]  Manage the site read token
  key <id> [--rotate]                   Create the site's server key (shown once), or replace it

The 'default' site always exists; DOSSIER_ALLOWED_HOSTS stays its host list.
Settings (env fallback when unset): ${SITE_SETTING_KEYS.join(', ')}
`;

function settingArgs(positional: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of positional) {
    const i = p.indexOf('=');
    if (i <= 0) fail(`expected key=value, got "${p}"`);
    out[p.slice(0, i)] = p.slice(i + 1);
  }
  return out;
}

function modulesLine(s: Site): string {
  const on = siteModules(s);
  return MODULE_NAMES.map((m) => `${m}=${on[m] ? 'on' : 'off'}`).join(' ');
}

const PRESETS_HELP = `Usage: dossier presets [<name>] [--json]

Lists the presets (bundles of modules, site-setting defaults, dashboard flags and tracker options).
Apply one with: dossier site set <site> preset=<name>. Override a module with modules='{"replay":true}'.`;

/** \`dossier presets [name] [--json]\`: the preset definitions, for people and agents. */
export function presetsCommand(argv: string[]): void {
  if (argv.includes('--help') || argv.includes('help')) {
    console.log(PRESETS_HELP);
    return;
  }
  const name = argv.find((a) => !a.startsWith('--'));
  if (name && !(PRESET_NAMES as readonly string[]).includes(name)) fail(`unknown preset "${name}". Known: ${PRESET_NAMES.join(', ')}`);
  const names = name ? [name as (typeof PRESET_NAMES)[number]] : [...PRESET_NAMES];
  const rows = names.map((n) => ({ ...PRESETS[n], tracker_chunks: trackerChunks(PRESETS[n].tracker), snippet: trackerSnippet(n) }));
  if (argv.includes('--json')) {
    console.log(JSON.stringify(name ? rows[0] : { presets: rows }, null, 2));
    return;
  }
  for (const p of rows) {
    const on = MODULE_NAMES.filter((m) => p.modules[m]);
    console.log(`${p.name}\n  ${p.description}\n  modules   ${on.length ? on.join(', ') : '(none)'}\n  settings  ${JSON.stringify(p.settings)}\n  dashboard ${p.dashboard.preset}\n  tracker   ${JSON.stringify(p.tracker)}\n`);
  }
}

function describeSite(s: Site): string {
  const hosts = s.hosts.length ? s.hosts.join(', ') : s.id === 'default' ? '(DOSSIER_ALLOWED_HOSTS + collector host)' : '(none)';
  // Webhook URLs carry secrets in their path or query: print hosts only.
  const settings = Object.entries(publicSiteSettings(s.settings))
    .filter(([k]) => k !== 'team')
    .map(([k, v]) => {
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      return `${k}=${text.length > 80 ? `${text.slice(0, 77)}...` : text}`;
    })
    .join(' ');
  return [
    `${s.id}${s.settings.team ? '  [team]' : ''}`,
    `  name      ${s.name}`,
    `  hosts     ${hosts}`,
    `  key       ${s.hasServerKey ? 'set' : 'none'}`,
    `  preset    ${s.settings.preset ?? '(none: 0.5.1 behavior)'}`,
    `  modules   ${modulesLine(s)}`,
    ...(settings ? [`  settings  ${settings}`] : []),
  ].join('\n');
}

/**
 * What to do after `dossier site add`. Browser sites get the tracker tag; relay sites refuse browser
 * collection, so they get the relay setup (server key for the host backend, `createRelay`, the browser
 * `transport` hook) instead of a script tag that would never be accepted.
 */
export function nextSteps(site: Pick<Site, 'id' | 'hosts' | 'settings'>): string[] {
  if (site.settings.ingest === 'relay') {
    return [
      `Relay site: browser collection is off. Events arrive only through ${site.hosts[0] ?? 'the host'}'s backend.`,
      `Server key (for the host backend): dossier site key ${site.id}`,
      `Backend: forward with createRelay() from @trevor050/dossier/relay. Browser: initDossier({ transport }) on public pages.`,
      `Dashboard read token (optional, for embedding): dossier site token ${site.id} --read`,
      `Guide: docs/relay.md. Check it end to end: DOSSIER_SERVER_KEY=<key> dossier verify --site ${site.id}`,
    ];
  }
  return [
    `Tracker: <script defer src="https://<dossier>/api/collect"></script> on ${site.hosts[0] ?? 'the site'}`,
    `Server key: dossier site key ${site.id}`,
  ];
}

export async function siteCommand(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === 'help') {
    console.log(SITE_HELP);
    return;
  }
  // `--team` is a plain flag for add; set takes `--team true|false`.
  const { opts, positional, str } = parse(rest, cmd === 'add' ? ['rotate', 'team'] : ['rotate', 'read', 'revoke']);
  await withDb(async (db) => {
    switch (cmd) {
      case 'list': {
        const sites = await loadSites(db);
        console.log(sites.map(describeSite).join('\n\n'));
        return;
      }
      case 'add': {
        const [id, ...kv] = positional;
        if (!id) fail('Usage: dossier site add <id> [--name N] [--hosts a,b] [--team] [key=value ...]');
        const settings = settingArgs(kv);
        if (opts.team) settings.team = opts.team === true ? true : opts.team;
        try {
          const site = await createSite(db, { id, name: str('name'), hosts: str('hosts') ? [str('hosts')!] : [], settings });
          console.log(describeSite(site));
          console.log(`\n${nextSteps(site).join('\n')}`);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      case 'set': {
        const [id, ...kv] = positional;
        if (!id) fail('Usage: dossier site set <id> [--name N] [--hosts a,b] [--add-host h] [--remove-host h] [--team true|false] [key=value ...]');
        const settings = settingArgs(kv);
        if (opts.team !== undefined) settings.team = opts.team === true ? true : opts.team;
        try {
          const site = await updateSite(db, id, {
            name: str('name'),
            hosts: str('hosts') !== undefined ? [str('hosts')!] : undefined,
            addHosts: str('add-host') ? [str('add-host')!] : undefined,
            removeHosts: str('remove-host') ? [str('remove-host')!] : undefined,
            settings,
          });
          console.log(describeSite(site));
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      case 'token': {
        const [id] = positional;
        if (!id || positional.length !== 1 || !opts.read || opts.label === true || (opts.rotate && opts.revoke)) fail('Usage: dossier site token <id> --read [--label N] [--rotate|--revoke]');
        if (opts.revoke) {
          if (!(await getSite(db, id))) fail(`no site "${id}"`);
          console.log(await revokeReadToken(db, id) ? `Read token for "${id}" revoked.` : `No read token for "${id}".`);
          return;
        }
        try {
          const token = await issueReadToken(db, id, str('label') ?? 'default', Boolean(opts.rotate));
          console.log(`Read token for "${id}" (shown once; store it as a secret):\n\n  ${token}\n`);
        } catch (err) { fail(err instanceof Error ? err.message : String(err)); }
        return;
      }
      case 'key': {
        const [id] = positional;
        if (!id) fail('Usage: dossier site key <id> [--rotate]');
        const info = await serverKeyInfo(db, id);
        if (!info) fail(`no site "${id}"`);
        if (info.exists && !opts.rotate) {
          console.log(`Site "${id}" already has a server key (created ${info.createdAt}). Keys are stored hashed and cannot be shown again.`);
          console.log(`Replace it with: dossier site key ${id} --rotate   (the old key stops working immediately)`);
          return;
        }
        const key = await issueServerKey(db, id);
        console.log(`Server key for "${id}" (shown once; store it as a secret in the site's backend):\n\n  ${key}\n`);
        console.log(`curl -X POST 'https://<dossier>/api/collect?kind=server' \\
  -H 'authorization: Bearer ${key.slice(0, 8)}…' -H 'content-type: application/json' \\
  -d '{"events":[{"name":"form_delivered","page":"/contact","ip":"<visitor ip>"}]}'`);
        return;
      }
      default:
        fail(`Unknown site command "${cmd}".\n\n${SITE_HELP}`);
    }
  });
}

// ---- links -------------------------------------------------------------------

const LINKS_HELP = `Usage: dossier links <command> [--site <id>]

  list                                       Links of the site, with visit counts
  add <label> [--slug s] [--path /p] [--note n] [--test]
                                             Create a link; prints the URL to send
  rm <id|slug> [--purge]                     Delete a link. --purge also deletes every visit
                                             that came through it (for test links)

Uses the database when DATABASE_URL is set, otherwise the admin API at
DOSSIER_PUBLIC_URL with DOSSIER_ADMIN_TOKEN.
`;

type LinkInfo = { id: string; slug: string; label: string; path: string; note: string | null; test: boolean; archived: boolean; visits?: number; last_seen?: string | null };

type LinkBackend = {
  list(): Promise<LinkInfo[]>;
  add(input: Record<string, unknown>): Promise<LinkInfo>;
  rm(idOrSlug: string, purge: boolean): Promise<{ sessions: number; visitors: number }>;
  siteUrl(): Promise<string | null>;
  close(): Promise<void>;
};

function dbBackend(db: Db, siteId: string): LinkBackend {
  return {
    async list() {
      return listLinks(db, siteId);
    },
    async add(input) {
      const row = await createLink(db, siteId, input);
      return { ...row, archived: false, note: row.note ?? null };
    },
    async rm(idOrSlug, purge) {
      const link = await findLink(db, siteId, idOrSlug);
      if (!link) throw new Error(`no link "${idOrSlug}" on site "${siteId}"`);
      return deleteLink(db, siteId, link.id, { purge });
    },
    async siteUrl() {
      const site = await getSite(db, siteId);
      const host = site?.hosts.find((h) => !h.startsWith('*.'));
      if (host) return `https://${host}`;
      const publicUrl = getConfig().publicUrl;
      return publicUrl ? new URL(publicUrl).origin : null;
    },
    close: () => db.close(),
  };
}

function httpBackend(publicUrl: string, token: string, siteId: string): LinkBackend {
  const base = dashboardBase(publicUrl, publicUrl);
  const call = async <T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}?api=${route}&site=${encodeURIComponent(siteId)}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
    if (!res.ok) throw new Error(`${base}: ${data.message ?? data.error ?? `HTTP ${res.status}`}`);
    return data;
  };
  return {
    async list() {
      return (await call<{ links: LinkInfo[] }>('GET', 'links')).links;
    },
    async add(input) {
      return (await call<{ link: LinkInfo }>('POST', 'links', input)).link;
    },
    async rm(idOrSlug, purge) {
      const all = await this.list();
      const link = all.find((l) => l.id === idOrSlug || l.slug === idOrSlug.toLowerCase());
      if (!link) throw new Error(`no link "${idOrSlug}" on site "${siteId}"`);
      return call<{ sessions: number; visitors: number }>('POST', 'link', { id: link.id, delete: true, purge });
    },
    async siteUrl() {
      try {
        const { sites } = await call<{ sites: Array<{ id: string; hosts: string[] }> }>('GET', 'sites');
        const host = sites.find((s) => s.id === siteId)?.hosts.find((h) => !h.startsWith('*.'));
        return host ? `https://${host}` : new URL(publicUrl).origin;
      } catch {
        return new URL(publicUrl).origin;
      }
    },
    close: async () => {},
  };
}

function linkUrl(siteUrl: string | null, link: LinkInfo): string {
  const path = link.path || '/';
  return `${siteUrl ?? ''}${path}${path.includes('?') ? '&' : '?'}to=${link.slug}`;
}

export async function linksCommand(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === 'help') {
    console.log(LINKS_HELP);
    return;
  }
  const { opts, positional, str } = parse(rest, ['test', 'purge']);
  const siteId = str('site') ?? 'default';
  const config = getConfig();
  let backend: LinkBackend;
  const url = databaseUrl();
  if (url) {
    const db = await openDb(url);
    await assertSchemaReady(db);
    if (!(await getSite(db, siteId))) {
      await db.close();
      fail(`no site "${siteId}"`);
    }
    backend = dbBackend(db, siteId);
  } else if (config.publicUrl && config.adminToken) {
    backend = httpBackend(config.publicUrl, config.adminToken, siteId);
  } else {
    fail('Set DATABASE_URL, or DOSSIER_PUBLIC_URL and DOSSIER_ADMIN_TOKEN to use the admin API.');
  }

  try {
    switch (cmd) {
      case 'list': {
        const links = await backend.list();
        if (!links.length) {
          console.log(`No links on site "${siteId}".`);
          return;
        }
        const siteUrl = await backend.siteUrl();
        for (const l of links) {
          const flags = [l.test ? 'test' : '', l.archived ? 'archived' : ''].filter(Boolean).join(', ');
          console.log(
            `${l.slug.padEnd(28)} ${String(l.visits ?? '').padStart(4)} visits  ${l.label}${flags ? `  [${flags}]` : ''}\n${' '.repeat(29)}${linkUrl(siteUrl, l)}`,
          );
        }
        return;
      }
      case 'add': {
        const label = positional.join(' ').trim();
        if (!label) fail('Usage: dossier links add <label> [--slug s] [--path /p] [--note n] [--test]');
        const link = await backend.add({ label, slug: str('slug'), path: str('path'), note: str('note'), test: opts.test === true });
        console.log(`${link.label}${link.test ? ' [test]' : ''}\n  ${linkUrl(await backend.siteUrl(), link)}\n  opaque: ?to=${link.id}`);
        return;
      }
      case 'rm': {
        const [target] = positional;
        if (!target) fail('Usage: dossier links rm <id|slug> [--purge]');
        const result = await backend.rm(target, opts.purge === true);
        console.log(
          opts.purge
            ? `Deleted ${target} and ${result.sessions} visit(s) through it (${result.visitors} visitor(s) left with nothing were removed).`
            : `Deleted ${target}. Its visits stay, unlinked.`,
        );
        return;
      }
      default:
        fail(`Unknown links command "${cmd}".\n\n${LINKS_HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  } finally {
    await backend.close();
  }
}

