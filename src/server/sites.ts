import { createHash, randomBytes } from 'node:crypto';
import { parseGoals, type DossierConfig, type IpStorage, type NotifyFormat } from './config.js';
import type { Db } from './db.js';
import { hostFromUrl } from './http.js';
import { safeEqual } from './security.js';
import { checkSetting, settingErrorMessage, SETTING_KEYS, WHO_SEGMENTS } from '../schemas/site-settings.js';
import { suggest } from '../schemas/validator.js';
import { boardsOf, kindsOf, pinRegistry, registryOf, type BoardsDoc, type MetricsDoc, type SignalKindsDoc } from './metrics/registry.js';
import type { PathPolicy } from './paths.js';
import { presetFor, resolveModules, withPresetDefaults, type ModuleName, type Modules, type PresetName } from '../presets.js';

/**
 * Sites
 * -----
 * One Dossier instance serves many sites. Every data row carries `site_id`, and
 * nothing (visitors, sessions, identity edges, links, salts) is shared between
 * sites. Databases from 0.3 have exactly one site, `default`, whose allowed
 * hosts come from DOSSIER_ALLOWED_HOSTS plus any hosts stored on its row.
 *
 * Settings resolve per site: a key in `sites.settings` wins, otherwise the
 * environment (`getConfig()`) applies. See `siteConfig`.
 */

export const DEFAULT_SITE = 'default';
export const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Per-site overrides. Every key is optional; unset keys fall back to the environment. */
export type SiteSettings = {
  /** Named bundle of modules, setting defaults, dashboard flags and tracker options (src/presets.ts). Unset = 0.5.1 behavior. */
  preset?: PresetName;
  /** Module switches over the preset (or over the 0.5.1 set when no preset): `{"replay": true, "alerts": false}`. */
  modules?: Partial<Modules>;
  /** Mark every network that loads this site as a team network for the UTC day (e.g. a staff or demo host). */
  team?: boolean;
  /** `relay`: events arrive only through the site's backend (`?kind=relay`); browser collection is refused. */
  ingest?: 'browser' | 'relay';
  /** Path allow/deny rules enforced for every ingest kind. */
  paths?: PathPolicy;
  /** Relay sites: accept inbox messages with personal fields. */
  relay_messages?: boolean;
  ip_storage?: IpStorage;
  /** Same syntax as DOSSIER_GOALS: `name:Label,other`. */
  goals?: string;
  notify_url?: string;
  notify_format?: NotifyFormat;
  notify_return_hours?: number;
  bot_threshold?: number;
  link_threshold?: number;
  /** Browser persistence ceiling, also enforced by the collector. */
  persist?: 'localStorage' | 'cookie' | 'none' | 'link';
  /** Honor browser GPC and DNT signals (default true). */
  respect_privacy_signals?: boolean;
  link_params?: string;
  opt_out_param?: string;
  sections?: string;
  /** Dashboard brand: logo as an https URL or a data:image URL (max 100 KB). */
  brand_logo?: string;
  /** Dashboard accent colors, `#rrggbb`. The second one colors secondary chart series. */
  brand_accent?: string;
  brand_accent_2?: string;
  /** React dashboard design-token overrides per mode (`paper`, `accent`, `viz-1`, `font-sans`, ...). */
  theme?: { light?: Record<string, string>; dark?: Record<string, string> };
  /** IANA time zone for day boundaries and times in the dashboard (default: UTC). */
  timezone?: string;
  /** Suggested task assignee by task kind or group. */
  task_owners?: Record<string, string>;
  team_members?: string;
  /** Sign-in email (Cloudflare Access) to teammate name, when the name can't be read off the email. */
  team_emails?: Record<string, string>;
  attio_next_step_attribute?: string;
  attio_waiting_on_attribute?: string;
  outreach_wait_business_days?: number;
  deploy_mapping?: {ignore_titles?:string[];ignore_files?:string[];file_pages?:Array<{prefix:string;page:string}>};
  /** Configured funnels for the Funnels view. */
  funnels?: FunnelDef[];
  /** Outreach: the page recipients open to check that an email really came from you (e.g. `/contacted`). */
  sender_check_page?: string;
  /** Outreach: lead score page weights, `/pricing=15,/contact=10,/services/*=5`. */
  intent_pages?: string;
  /** Outreach: pages only campaign recipients are expected to open (city signal bonus), comma separated. */
  campaign_pages?: string;
  /** Outreach: the sender's own domains, never matched to a prospect, comma separated. */
  own_domains?: string;
  /** Outreach: arms that are not cold outreach (e.g. a spec request to a buyer), comma separated; `-` = none. Default none. */
  non_cold_arms?: string;
  /** Outreach: home region for the city signal and forward detection, `US:VT|Vermont` (country:regions). */
  home_region?: string;
  /** Outreach: arm-name prefixes that set a prospect's segment, `K12:school,TOWN:town,SMB:business` (checked in order). */
  arm_segments?: string;
  /** Outreach: names of shared K-12 networks (e.g. a state research and education network), comma separated. */
  k12_networks?: string;
  /** Outreach: extra words that mark a network organization as a target account, comma separated. */
  target_words?: string;
  /** Outreach: event names (browser or server) that count as a contact conversion, comma separated. */
  conversion_events?: string;
  /** Human labels for codes shown in the dashboard: `page:/path`, `event:type`, `section:key`, `value:raw`, `source:<link or utm_campaign code>`. */
  labels?: Record<string, string>;
  /** Content groups: pages matching `match` (exact path, or a prefix ending in `*`) count as `label`. */
  page_groups?: Array<{ label: string; match: string }>;
  /** Which network segments count as target organizations, e.g. `k12,gov` (default none: only outreach prospects). */
  target_segments?: string;
  /** ISO country codes the site serves (`US,CA`). Visits from elsewhere with no interaction are not counted as likely humans. */
  home_countries?: string;
  /** ASNs of the site's own audience networks (`64500,AS64501`), e.g. a district's or town's egress that public lists call hosting. Never excluded for their network. */
  network_allow?: string;
  /** Store chat text and pre-chat form fields sent by the tracker's `chatCapture` (`?kind=chat`) in the inbox. Default off. */
  chat_capture?: boolean;
  /** Hosts only the team opens (a staff or demo copy of the site), comma separated. Alert presets tag or drop their traffic; the beacon-log importer marks networks that open them as team. */
  staff_hosts?: string;
  /** Extra words the dashboard writes in capitals when it turns paths and codes into labels (`faq,crm`), comma separated. */
  acronyms?: string;
  /** Metrics module: the host's metric registry, signal kinds and boards (docs/metrics.md). Unset = module off. */
  metrics?: MetricsDoc;
  signal_kinds?: SignalKindsDoc;
  boards?: BoardsDoc;
};

export const WHO_SEGMENT_KEYS = WHO_SEGMENTS;

/** A funnel step matches a page (exact path, or a prefix ending in `*`) or an event type. */
export type FunnelStep = { label: string; page?: string; event?: string };
export type FunnelDef = { name: string; steps: FunnelStep[] };

export type Site = {
  id: string;
  name: string;
  hosts: string[];
  settings: SiteSettings;
  hasServerKey: boolean;
  createdAt: string;
};

type SiteRow = {
  id: string;
  name: string;
  hosts: string[] | null;
  settings: Record<string, unknown> | null;
  server_key_hash: string | null;
  created_at: Date | string;
};

/** Every setting key, in the order of the schema table (`src/schemas/site-settings.ts`). */
export const SITE_SETTING_KEYS = SETTING_KEYS;

/** Versioned documents of the metrics module: kept as stored JSON unless a write replaces them. */
const DOC_KEYS = ['metrics', 'signal_kinds', 'boards'] as const;

/**
 * Settings to store after applying `patch` to the stored JSON `raw`. Patched keys are validated;
 * versioned documents the patch does not touch are kept exactly as stored (a document from a newer
 * Dossier, which this version may not fully read, survives an unrelated change). A written metric
 * registry has its metrics' time zones and grains pinned against the stored one, whatever path the
 * write comes through.
 */
function nextSettings(raw: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const stored = parseSiteSettings(raw);
  const out: Record<string, unknown> = { ...stored };
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  for (const k of DOC_KEYS) if (!Object.hasOwn(patch, k) && rawObj[k] !== undefined && rawObj[k] !== null) out[k] = rawObj[k];
  for (const [k, v] of Object.entries(patch)) {
    const [key, value] = validateSetting(k, v);
    if (value === null) delete out[key];
    else out[key] = value;
  }
  const doc = Object.hasOwn(patch, 'metrics') ? (out.metrics as MetricsDoc | undefined) : undefined;
  if (doc) {
    const tz = (typeof out.timezone === 'string' && out.timezone) || 'UTC';
    out.metrics = { ...doc, metrics: pinRegistry(doc.metrics, registryOf({ settings: stored }), tz) };
  }
  return out;
}

/** The site's `staff_hosts`, normalized (empty when unset). */
export function staffHosts(settings: SiteSettings): string[] {
  return (settings.staff_hosts ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/** Keep only known keys with valid values. Unknown or invalid keys are dropped (stored JSON is never trusted blindly). */
export function parseSiteSettings(raw: unknown): SiteSettings {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of SITE_SETTING_KEYS) {
    const v = (raw as Record<string, unknown>)[key];
    if (v === undefined || v === null) continue;
    const r = checkSetting(key, v, 'read');
    if (r.ok) out[key] = r.value;
  }
  return out as SiteSettings;
}

/** Validate one `key=value` change against the settings schema. Throws with a readable message. `null` value removes the key. */
export function validateSetting(key: string, value: unknown): [keyof SiteSettings, unknown] {
  if (!(SITE_SETTING_KEYS as string[]).includes(key)) {
    const hint = suggest(key, SITE_SETTING_KEYS);
    throw new Error(`unknown setting "${key}"${hint ? ` (did you mean "${hint}"?)` : ''}. Known: ${SITE_SETTING_KEYS.join(', ')}`);
  }
  const k = key as keyof SiteSettings;
  if (value === null || value === '') return [k, null];
  const r = checkSetting(k, value, 'write');
  if (!r.ok) throw new Error(settingErrorMessage(key, r.errors));
  return [k, r.value];
}

/**
 * One canonical form for configured hosts and request hosts alike, via WHATWG URL parsing:
 * lowercase, Unicode names in punycode (`bücher.example` -> `xn--bcher-kva.example`), default
 * ports (80, 443) dropped, a trailing dot removed. `*.` is kept as a prefix for wildcards.
 */
export function normalizeHost(h: string | null | undefined): string | null {
  let v = String(h ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
  const wildcard = v.startsWith('*.');
  if (wildcard) v = v.slice(2);
  if (!v) return null;
  let host: string;
  try {
    host = new URL(`http://${v}`).host;
  } catch {
    return null;
  }
  host = host.replace(/:(80|443)$/, '').replace(/\.(?=:|$)/, '');
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(host) && !/^\[[0-9a-f:.]+\](:\d{1,5})?$/.test(host)) return null;
  if (wildcard && host.startsWith('[')) return null;
  return wildcard ? `*.${host}` : host;
}

/** `*.example.com` matches any subdomain of example.com (not example.com itself). Both sides normalized. */
export function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return pattern === host;
}

/**
 * The site that owns `host`, most specific first: a literal host beats any wildcard, and a
 * longer wildcard beats a shorter one (`*.shop.example.com` over `*.example.com`). Two sites can
 * never list the same pattern (rejected on write), so the result is deterministic.
 */
export function siteForHost(sites: Site[], host: string): Site | undefined {
  let best: { site: Site; score: number } | undefined;
  for (const site of sites) {
    for (const p of site.hosts) {
      if (!hostMatches(p, host)) continue;
      const score = p.startsWith('*.') ? p.length : Number.MAX_SAFE_INTEGER;
      if (!best || score > best.score) best = { site, score };
    }
  }
  return best?.site;
}

function toSite(r: SiteRow): Site {
  return {
    id: r.id,
    name: r.name,
    hosts: (r.hosts ?? []).map((h) => normalizeHost(h) ?? h.toLowerCase()),
    // Preset defaults sit under the stored settings, so every reader sees the effective value.
    settings: parseSiteSettings(withPresetDefaults(parseSiteSettings(r.settings))),
    hasServerKey: Boolean(r.server_key_hash),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

/** How long a process keeps its view of the sites table. CLI changes apply within this window. */
export const SITES_CACHE_MS = 30_000;
const cache = new WeakMap<Db, { at: number; sites: Site[] }>();

/** Every site, `default` first. Cached per Db for SITES_CACHE_MS. */
export async function loadSites(db: Db, now = Date.now()): Promise<Site[]> {
  const hit = cache.get(db);
  if (hit && now - hit.at < SITES_CACHE_MS) return hit.sites;
  const { rows } = await db.query<SiteRow>(
    `SELECT id, name, hosts, settings, server_key_hash, created_at FROM sites ORDER BY (id = 'default') DESC, created_at, id`,
  );
  const sites = rows.map(toSite);
  cache.set(db, { at: now, sites });
  return sites;
}

export function invalidateSites(db: Db): void {
  cache.delete(db);
}

export async function getSite(db: Db, id: string): Promise<Site | null> {
  return (await loadSites(db)).find((s) => s.id === id) ?? null;
}

/**
 * Which modules are on for this site (preset, then `modules`; no preset = 0.5.1 behavior). The
 * metrics module of a site that sets it neither by preset nor by `modules` (a 0.5.1 site) is on
 * only once the site defines metrics, signal kinds or boards: until then it has no routes, tab or
 * queries, exactly as before the module existed.
 */
export function siteModules(site: Pick<Site, 'settings'>): Modules {
  const modules = resolveModules(site.settings);
  if (modules.metrics && !metricsSwitched(site)) modules.metrics = definesMetrics(site);
  return modules;
}

const metricsSwitched = (site: Pick<Site, 'settings'>) => presetFor(site.settings.preset) !== undefined || site.settings.modules?.metrics !== undefined;
const definesMetrics = (site: Pick<Site, 'settings'>) =>
  Object.keys(registryOf(site)).length > 0 || Object.keys(kindsOf(site)).length > 0 || boardsOf(site).length > 0;

/**
 * Whether the site may define metrics, signal kinds and boards: its metrics switch (preset or
 * `modules`; on for a 0.5.1 site), whether or not it has defined any yet.
 */
export function metricsAllowed(site: Pick<Site, 'settings'>): boolean {
  return resolveModules(site.settings).metrics;
}

export function moduleOn(site: Pick<Site, 'settings'>, name: ModuleName): boolean {
  return siteModules(site)[name];
}

/** Why a command cannot use module `name` on this site, with the fix; null when the module is on. */
export function moduleOffMessage(site: Pick<Site, 'id' | 'settings'>, name: ModuleName): string | null {
  if (moduleOn(site, name)) return null;
  if (name === 'relay') return `site "${site.id}" does not use relay ingest. Turn it on with: dossier site set ${site.id} ingest=relay`;
  return `the ${name} module is off for site "${site.id}" (preset ${site.settings.preset ?? 'none'}). Turn it on with: dossier site set ${site.id} 'modules={"${name}":true}'`;
}

/** The effective configuration for one site: its settings over the environment. */
export function siteConfig(base: DossierConfig, site: Site | null): DossierConfig {
  if (!site) return base;
  const s = site.settings;
  return {
    ...base,
    ...(s.ingest === 'relay' ? { ipStorage: 'none' as const } : s.ip_storage ? { ipStorage: s.ip_storage } : {}),
    ...(s.goals ? { goals: parseGoals(s.goals) } : {}),
    ...(s.notify_url ? { notifyUrls: s.notify_url.split(/[\s,]+/).filter((u) => /^https?:\/\//i.test(u)) } : {}),
    ...(s.notify_format ? { notifyFormat: s.notify_format } : {}),
    ...(s.notify_return_hours != null ? { notifyReturnHours: s.notify_return_hours } : {}),
    ...(s.bot_threshold != null ? { botThreshold: s.bot_threshold } : {}),
    ...(s.link_threshold != null ? { linkThreshold: s.link_threshold } : {}),
  };
}

const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export type SiteResolution =
  | { ok: true; site: Site; corsOrigin: string | null }
  | { ok: false; corsOrigin: null; reason: 'origin' | 'unknown_site' };

/**
 * Which site a browser request belongs to, from its Origin (or Referer) host.
 *
 * 1. A site whose `hosts` list the source host (exact, or `*.domain`) owns it.
 * 2. Otherwise the `default` site accepts what 0.3 accepted: the collector's own host,
 *    DOSSIER_ALLOWED_HOSTS, and localhost when allowed.
 * 3. With no Origin/Referer, only a browser-vouched same-origin request is accepted,
 *    matched by the request's Host.
 *
 * `explicit` (the tracker's `site` option) must name a site that accepts the source host.
 */
export function resolveSite(
  req: Request,
  sites: Site[],
  config: Pick<DossierConfig, 'allowedHosts' | 'allowLocalhost'>,
  explicit: string | null = null,
): SiteResolution {
  const host = normalizeHost(req.headers.get('host') ?? hostFromUrl(req.url)) ?? '';
  const origin = req.headers.get('origin');
  const originHost = normalizeHost(hostFromUrl(origin));
  const sourceHost = originHost ?? normalizeHost(hostFromUrl(req.headers.get('referer')));
  const fetchSite = req.headers.get('sec-fetch-site');

  const listedOn = (site: Site, h: string) => site.hosts.some((p) => hostMatches(p, h));
  const allowed = config.allowedHosts.map((h) => normalizeHost(h) ?? h);
  const defaultAccepts = (h: string) => h === host || allowed.includes(h) || (config.allowLocalhost && LOCAL_HOST_RE.test(h));
  const accepts = (site: Site, h: string) => listedOn(site, h) || (site.id === DEFAULT_SITE && defaultAccepts(h));

  let checkHost: string;
  if (sourceHost) checkHost = sourceHost;
  else if (fetchSite === 'same-origin') checkHost = host;
  else return { ok: false, corsOrigin: null, reason: 'origin' };

  let site: Site | undefined;
  if (explicit) {
    site = sites.find((s) => s.id === explicit);
    if (!site) return { ok: false, corsOrigin: null, reason: 'unknown_site' };
    if (!accepts(site, checkHost)) return { ok: false, corsOrigin: null, reason: 'origin' };
  } else {
    site = siteForHost(sites, checkHost);
    if (!site) {
      const fallback = sites.find((s) => s.id === DEFAULT_SITE);
      if (fallback && defaultAccepts(checkHost)) site = fallback;
    }
    if (!site) return { ok: false, corsOrigin: null, reason: 'origin' };
  }
  // Only echo an Origin for genuinely cross-origin callers; same-origin needs no CORS headers.
  return { ok: true, site, corsOrigin: origin && originHost && originHost !== host ? origin : null };
}

// ---- administration --------------------------------------------------------

export async function createSite(db: Db, input: { id: string; name?: string; hosts?: string[]; settings?: Record<string, unknown> }): Promise<Site> {
  const id = input.id.trim().toLowerCase();
  if (!SITE_ID_RE.test(id)) throw new Error('site id must be 1-40 lowercase letters, digits or dashes, starting with a letter or digit');
  const hosts = normalizeHosts(input.hosts ?? []);
  const settings = nextSettings({}, input.settings ?? {});
  await assertHostsFree(db, id, hosts);
  const { rows } = await db.query<SiteRow>(
    `INSERT INTO sites (id, name, hosts, settings) VALUES ($1, $2, $3::text[], $4::jsonb)
     ON CONFLICT (id) DO NOTHING
     RETURNING id, name, hosts, settings, server_key_hash, created_at`,
    [id, (input.name ?? '').trim().slice(0, 80) || id, hosts, JSON.stringify(settings)],
  );
  invalidateSites(db);
  if (!rows[0]) throw new Error(`site "${id}" already exists`);
  return toSite(rows[0]);
}

export type SitePatch = {
  name?: string;
  hosts?: string[];
  addHosts?: string[];
  removeHosts?: string[];
  settings?: Record<string, unknown>;
};

export async function updateSite(db: Db, id: string, patch: SitePatch): Promise<Site> {
  const { rows } = await db.query<SiteRow>(
    `SELECT id, name, hosts, settings, server_key_hash, created_at FROM sites WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no site "${id}"`);
  let hosts = patch.hosts ? normalizeHosts(patch.hosts) : (row.hosts ?? []);
  if (patch.addHosts) hosts = [...new Set([...hosts, ...normalizeHosts(patch.addHosts)])];
  if (patch.removeHosts) {
    const drop = new Set(normalizeHosts(patch.removeHosts));
    hosts = hosts.filter((h) => !drop.has(h));
  }
  await assertHostsFree(db, id, hosts);
  const settings = nextSettings(row.settings, patch.settings ?? {});
  const { rows: updated } = await db.query<SiteRow>(
    `UPDATE sites SET name = $2, hosts = $3::text[], settings = $4::jsonb, updated_at = NOW() WHERE id = $1
     RETURNING id, name, hosts, settings, server_key_hash, created_at`,
    [id, (patch.name ?? row.name).trim().slice(0, 80) || id, hosts, JSON.stringify(settings)],
  );
  invalidateSites(db);
  return toSite(updated[0]!);
}

function normalizeHosts(list: string[]): string[] {
  const out: string[] = [];
  for (const raw of list.flatMap((h) => h.split(','))) {
    if (!raw.trim()) continue;
    const h = normalizeHost(raw);
    if (!h) throw new Error(`invalid host "${raw.trim()}"`);
    if (!out.includes(h)) out.push(h);
  }
  return out.slice(0, 50);
}

/** A host belongs to one site, or events would be ambiguous. */
async function assertHostsFree(db: Db, id: string, hosts: string[]): Promise<void> {
  if (!hosts.length) return;
  const { rows } = await db.query<{ id: string; host: string }>(
    `SELECT id, h AS host FROM sites, unnest(hosts) AS h WHERE id <> $1 AND h = ANY($2::text[])`,
    [id, hosts],
  );
  if (rows[0]) throw new Error(`host ${rows[0].host} already belongs to site "${rows[0].id}"`);
}

// ---- server keys -----------------------------------------------------------

export const SERVER_KEY_PREFIX = 'dsk_';

export function hashServerKey(key: string): string {
  return createHash('sha256').update(`dossier-server-key\0${key}`).digest('hex');
}

/** Create (or replace) a site's server key. The key is returned once; only its hash is stored. */
export async function issueServerKey(db: Db, siteId: string): Promise<string> {
  const key = `${SERVER_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const { rows } = await db.query(
    `UPDATE sites SET server_key_hash = $2, server_key_created_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING id`,
    [siteId, hashServerKey(key)],
  );
  if (!rows.length) throw new Error(`no site "${siteId}"`);
  invalidateSites(db);
  return key;
}

export async function serverKeyInfo(db: Db, siteId: string): Promise<{ exists: boolean; createdAt: string | null } | null> {
  const { rows } = await db.query<{ server_key_hash: string | null; server_key_created_at: Date | string | null }>(
    `SELECT server_key_hash, server_key_created_at FROM sites WHERE id = $1`,
    [siteId],
  );
  const r = rows[0];
  if (!r) return null;
  const at = r.server_key_created_at;
  return { exists: Boolean(r.server_key_hash), createdAt: at ? (at instanceof Date ? at.toISOString() : String(at)) : null };
}

/** A dedicated key takes precedence so Authorization can authenticate to the hosting service. */
export function requestServerKey(req: Request): string | null {
  const dedicated = req.headers.get('x-dossier-key');
  if (dedicated !== null) return dedicated.trim() || null;
  return /^bearer (.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]?.trim() || null;
}

/** The site a server key belongs to, or null. Compared by hash, in constant time. */
export async function siteForServerKey(db: Db, key: string | null): Promise<Site | null> {
  if (!key || !key.startsWith(SERVER_KEY_PREFIX) || key.length > 200) return null;
  const hash = hashServerKey(key);
  const { rows } = await db.query<SiteRow>(
    `SELECT id, name, hosts, settings, server_key_hash, created_at FROM sites WHERE server_key_hash = $1`,
    [hash],
  );
  const row = rows[0];
  if (!row?.server_key_hash || !safeEqual(row.server_key_hash, hash)) return null;
  return toSite(row);
}
