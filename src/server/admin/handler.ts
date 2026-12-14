import { lookupReadToken, READ_TOKEN_PREFIX } from '../read-token.js';
import { log } from '../log.js';
import { ProspectInputError } from '../outreach/prospect-state.js';
import { dataVersion } from '../data-version.js';
import { NEXT_ASSETS, NEXT_BUILD, NEXT_HTML } from '../../generated/next-assets.js';
import { VERSION } from '../../version.js';
import { graphReport, wavesReport, orgReport } from '../dashboard/graph.js';
import { listTasks, teammateFor, updateTask } from '../dashboard/tasks.js';
import { listDeploys } from '../dashboard/deploys.js';
import { compareReport, siteReport } from '../dashboard/site-report.js';

import { ADMIN_ASSETS } from '../../generated/admin-assets.js';
import { getConfig, MIN_ADMIN_TOKEN_LENGTH, type DossierConfig } from '../config.js';
import { getDb, type Db } from '../db.js';
import { clientIp, HttpError, json, logError, readJsonObject, text, type Handler, type RequestContext } from '../http.js';
import { ACCESS_HEADER, AccessError, defaultJwks, verifyAccessJwt, type JwksCache } from '../cfaccess.js';
import { createLink, deleteLink, updateLink } from '../links.js';
import { assertSchemaReady, SchemaNotReadyError } from '../migrations.js';
import { markTeamNetwork, networkHash } from '../network.js';
import { DEFAULT_SITE, loadSites, siteConfig, siteModules, type Site } from '../sites.js';
import { presetFor, type ModuleName, type Modules } from '../../presets.js';
import { deleteVisitors, getSettings, pruneExpired, updateSettings } from '../retention.js';
import { RateLimiter, readCookie, safeEqual, SESSION_COOKIE, SESSION_TTL_SECONDS, signSession, verifySession } from '../security.js';
import * as api from './api.js';
import * as analytics from '../analytics/report.js';
import * as explore from '../analytics/explore.js';
import { pulse } from '../analytics/pulse.js';
import { parseRange } from '../analytics/range.js';
import { deleteMessages, inboxBadge, inboxItem, inboxList } from './inbox.js';
import { IMPORT_BODY_BYTES, OUTREACH_GET_ROUTES, OUTREACH_POST_ROUTES, OutreachInputError, outreachGet, outreachPost } from '../outreach/api.js';
import { ALERT_GET_ROUTES, ALERT_POST_ROUTES, ALERT_WRITE_ROUTES, AlertInputError, alertsGet, alertsPost } from '../alerts/api.js';
import { METRICS_ROUTES, MetricsReadError, metricsGet } from '../metrics/read.js';
import { boardsOf } from '../metrics/registry.js';

export type AdminOptions = {
  db?: Db;
  /** Demo mode: no login, a banner, and seeded data. Only the CLI turns this on. */
  demo?: boolean;
  /** Cloudflare Access key cache (tests inject one with a local fetcher). */
  jwks?: JwksCache;
  /** Presentation defaults; API access is unchanged. */
  dashboard?: {
    preset?: 'full' | 'analytics';
    outreach?: boolean;
    inbox?: boolean;
    /** Public display name. Use per-site settings on multi-site installations. */
    name?: string;
    defaultRange?: 'today' | '7d' | '30d' | '90d' | 'all';
    /** Defaults for sites without their own time zone and labels. */
    timezone?: string;
    labels?: Record<string, string>;
    /** Ordered selection for the actions report. Omit to discover custom events. */
    actions?: string[];
    /** event type -> public subject code -> title. Never expose free-form event payloads. */
    subjects?: Record<string, Record<string, string>>;
  };
};

const loginLimiter = new RateLimiter(10, 15 * 60_000);

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // rrweb-player and replayed pages rely on inline styles.
  "style-src 'self' 'unsafe-inline'",
  // Replays load images and fonts from the recorded site.
  'img-src * data: blob:',
  'font-src * data:',
  "connect-src 'self'",
  "frame-src 'self' about: blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const PAGE_HEADERS = {
  'content-security-policy': CSP,
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
};

type DashboardConfig = { name?: string; defaultRange?: string; preset: 'full' | 'analytics'; outreach: boolean; inbox: boolean };
/** Instance dashboard options as given (unset values stay undefined so a site preset can fill them). */
type DashboardRequest = { name?: string; defaultRange?: string; preset?: 'full' | 'analytics'; outreach?: boolean; inbox?: boolean };

function dashboardRequest(options: AdminOptions['dashboard']): DashboardRequest {
  const requested = options?.preset ?? process.env.DOSSIER_DASHBOARD_PRESET;
  const flag = (value: string | undefined): boolean | undefined => value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : undefined;
  return {
    name: options?.name,
    defaultRange: options?.defaultRange,
    preset: requested === 'analytics' ? 'analytics' : requested === 'full' ? 'full' : undefined,
    outreach: options?.outreach ?? flag(process.env.DOSSIER_DASHBOARD_OUTREACH),
    inbox: options?.inbox ?? flag(process.env.DOSSIER_DASHBOARD_INBOX),
  };
}

/**
 * The dashboard flags for one site: explicit instance options win, then the site's preset, then the
 * 0.5.1 defaults (`full`, outreach and inbox on). A module that is off for the site never shows.
 */
function dashboardConfig(request: DashboardRequest, site?: Pick<Site, 'settings'> | null): DashboardConfig {
  // An explicit instance preset brings its own defaults: the site preset's flags only fill in when
  // the instance names no preset.
  const preset = site && !request.preset ? presetFor(site.settings.preset)?.dashboard : undefined;
  const kind = request.preset ?? preset?.preset ?? 'full';
  const modules: Modules | null = site ? siteModules(site) : null;
  return {
    preset: kind,
    name: request.name,
    defaultRange: request.defaultRange,
    outreach: (request.outreach ?? preset?.outreach ?? kind === 'full') && (modules?.outreach ?? true),
    inbox: (request.inbox ?? preset?.inbox ?? kind === 'full') && (modules?.inbox ?? true),
  };
}

/** Admin routes that belong to a module: they answer 404 when the module is off for the site. */
const MODULE_ROUTES: Array<[ModuleName, readonly string[]]> = [
  ['outreach', [...OUTREACH_GET_ROUTES, ...OUTREACH_POST_ROUTES, 'outreach.graph', 'waves', 'org']],
  ['inbox', ['inbox', 'inbox_item', 'inbox_badge', 'inbox_delete']],
  ['alerts', [...ALERT_GET_ROUTES, ...ALERT_POST_ROUTES]],
  ['replay', ['replay']],
  ['metrics', METRICS_ROUTES],
];

/** The module that serves `route` and is off for this site, if any. Today's tasks need outreach or the inbox. */
export function offModuleFor(route: string, modules: Modules): ModuleName | null {
  for (const [name, routes] of MODULE_ROUTES) if (routes.includes(route) && !modules[name]) return name;
  if ((route === 'tasks' || route === 'task') && !modules.outreach && !modules.inbox) return 'outreach';
  return null;
}

function dashboardMeta(config: DashboardConfig): string {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const title = config.name ? `<meta name="dossier-dashboard-name" content="${escape(config.name)}">` : '';
  const range = config.defaultRange ? `<meta name="dossier-dashboard-range" content="${escape(config.defaultRange)}">` : '';
  return `${title}${range}<meta name="dossier-dashboard-preset" content="${config.preset}"><meta name="dossier-dashboard-outreach" content="${config.outreach}"><meta name="dossier-dashboard-inbox" content="${config.inbox}">`;
}

function page(demo: boolean, dashboard: DashboardConfig): Response {
  const v = (name: string) => ADMIN_ASSETS[name]?.hash ?? '0';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${dashboardMeta(dashboard)}
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>Dossier</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect x='5' y='3' width='22' height='26' rx='3' fill='%23c2410c'/%3E%3Crect x='10' y='10' width='12' height='2.5' rx='1' fill='white'/%3E%3Crect x='10' y='15.5' width='12' height='2.5' rx='1' fill='white'/%3E%3Crect x='10' y='21' width='7' height='2.5' rx='1' fill='white'/%3E%3C/svg%3E">
<link rel="stylesheet" href="?asset=app.css&v=${v('app.css')}">
</head>
<body${demo ? ' data-demo="1"' : ''}>
<div id="app"></div>
<script type="module" src="?asset=app.js&v=${v('app.js')}"></script>
</body>
</html>`;
  return new Response(html, { status: 200, headers: { ...PAGE_HEADERS, 'content-type': 'text/html; charset=utf-8' } });
}

function asset(name: string): Response {
  const a = ADMIN_ASSETS[name];
  if (!a) return text('Not found', 404);
  return new Response(a.body, {
    status: 200,
    headers: {
      'content-type': a.type,
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}

function isHttps(req: Request): boolean {
  return new URL(req.url).protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';
}

function sessionCookie(req: Request, value: string, maxAge: number): string {
  const path = new URL(req.url).pathname;
  return [
    `${SESSION_COOKIE}=${value}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Strict',
    isHttps(req) ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

type Auth =
  | { ok: true; via: 'demo' | 'token' | 'access'; email: string | null }
  | { ok: true; via: 'read-token'; email: string; siteId: string }
  | { ok: false; response: Response };

const accessConfigured = (config: DossierConfig) => Boolean(config.access.teamDomain && config.access.audiences.length);

// Explicit allowlist. New analytics routes need to opt in after their read behavior is checked.
/** Admin API routes a site read token (`dsr_`) may call: analytics reads, `sites` and `deploys`. Hosts proxying the embed allow exactly these. */
export const READ_TOKEN_ROUTES: ReadonlySet<string> = new Set([
  'analytics.site', 'analytics.compare', 'analytics.brief', 'analytics.visits', 'analytics.segments',
  'analytics.flows', 'analytics.attention', 'analytics.actions', 'analytics.overview', 'analytics.acquisition',
  'analytics.content', 'analytics.page', 'analytics.behavior', 'analytics.funnels', 'analytics.audience',
  'analytics.quality', 'analytics.live', 'analytics.pulse', 'sites', 'deploys',
  // Metrics module reads (metrics/read.ts): aggregates after k-suppression, 404 when the site has no module.
  'metrics.registry', 'metrics.series', 'metrics.breakdown', 'signals.list', 'boards',
]);

/**
 * Dashboard authentication. DOSSIER_AUTH picks the methods: `token` (bearer or the signed
 * session cookie from /login), `cloudflare-access` (a verified Cf-Access-Jwt-Assertion),
 * or both, in which case a valid Access token suffices and the admin token still works.
 */
async function authenticate(req: Request, config: DossierConfig, demo: boolean, jwks: JwksCache): Promise<Auth> {
  if (demo) return { ok: true, via: 'demo', email: null };
  const tokenAllowed = config.authModes.includes('token');
  if (config.authModes.includes('cloudflare-access')) {
    const assertion = req.headers.get(ACCESS_HEADER);
    if (!accessConfigured(config)) {
      if (!tokenAllowed) return { ok: false, response: json({ error: 'access_not_configured' }, { status: 503 }) };
    } else if (assertion) {
      try {
        const identity = await verifyAccessJwt(assertion, config.access, jwks);
        return { ok: true, via: 'access', email: identity.email };
      } catch (err) {
        if (!(err instanceof AccessError)) logError('admin:access', err);
        if (!tokenAllowed) {
          return { ok: false, response: json({ error: 'access_denied', message: err instanceof Error ? err.message : 'denied' }, { status: 403 }) };
        }
      }
    } else if (!tokenAllowed) {
      return { ok: false, response: json({ error: 'access_required' }, { status: 401 }) };
    }
  }
  const token = config.adminToken;
  if (!token) return { ok: false, response: json({ error: 'not_configured' }, { status: 503 }) };
  if (token.length < MIN_ADMIN_TOKEN_LENGTH) return { ok: false, response: json({ error: 'weak_token' }, { status: 503 }) };
  const bearer = req.headers.get('authorization');
  if (bearer?.toLowerCase().startsWith('bearer ') && safeEqual(bearer.slice(7).trim(), token)) return { ok: true, via: 'token', email: null };
  if (verifySession(token, readCookie(req, SESSION_COOKIE))) return { ok: true, via: 'token', email: null };
  return { ok: false, response: json({ error: 'unauthorized' }, { status: 401 }) };
}

/** Same-origin check for state-changing requests (defense in depth on top of SameSite=Strict). */
function sameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return req.headers.get('sec-fetch-site') !== 'cross-site';
  try {
    return new URL(origin).host === (req.headers.get('host') ?? new URL(req.url).host);
  } catch {
    return false;
  }
}

function q(url: URL, name: string): string | null {
  const v = url.searchParams.get(name);
  return v && v.length <= 200 ? v : null;
}

function days(url: URL, fallback = 90): number {
  const n = Number(url.searchParams.get('days'));
  return Number.isFinite(n) && n > 0 ? Math.min(3650, Math.trunc(n)) : fallback;
}

function strArray(v: unknown, max = 100): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= 128).slice(0, max) : [];
}

/** Sites with outreach sends. Only sites with the outreach module on are looked up (no query when none is). */
async function sitesWithSends(db: Db, sites: Site[]): Promise<Set<string>> {
  const ids = sites.filter((s) => siteModules(s).outreach).map((s) => s.id);
  if (!ids.length) return new Set();
  const { rows } = await db.query<{ site_id: string }>(`SELECT DISTINCT site_id FROM sends WHERE site_id = ANY($1::text[])`, [ids]);
  return new Set(rows.map((r) => r.site_id));
}

function publicSite(s: Site, outreach: ReadonlySet<string> = new Set()) {
  return {
    id: s.id,
    name: s.name,
    hosts: s.hosts,
    team: s.settings.team === true,
    brand: { logo: s.settings.brand_logo ?? null, accent: s.settings.brand_accent ?? null, accent2: s.settings.brand_accent_2 ?? null },
    timezone: s.settings.timezone ?? null,
    // The query parameter links use on this site (first of link_params; `to` by default).
    link_param: s.settings.link_params?.split(',')[0]?.trim() || 'to',
    // Has outreach sends: the dashboard shows Prospects and Campaigns.
    outreach: outreach.has(s.id),
    preset: s.settings.preset ?? null,
    // Modules on for this site; the dashboards hide tabs of modules that are off.
    modules: siteModules(s),
    // Metrics module: the dashboard shows a tab per board (none = module off, no tab).
    boards: siteModules(s).metrics ? boardsOf(s).map((x) => ({ id: x.id, label: x.label })) : [],
  };
}

export function createAdminHandler(options: AdminOptions = {}): Handler {
  const demo = options.demo === true;
  const dashboardOptions = dashboardRequest(options.dashboard);
  const dashboard = dashboardConfig(dashboardOptions);
  const jwks = options.jwks ?? defaultJwks;
  return async (req: Request, ctx?: RequestContext) => {
    const url = new URL(req.url, 'http://localhost');
    // A read-token bearer always takes precedence over cookies, Access and demo auth.
    // Intercept before public assets/status/login so it cannot inherit broader privileges.
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]?.trim();
    let readAuth: Extract<Auth, { ok: true; via: 'read-token' }> | null = null;
    if (bearer?.startsWith(READ_TOKEN_PREFIX)) {
      const tokenDb = options.db ?? getDb();
      if (!tokenDb) return json({ error: 'no_database' }, { status: 503 });
      try {
        await assertSchemaReady(tokenDb);
        const token = await lookupReadToken(tokenDb, bearer);
        if (!token) return json({ error: 'forbidden' }, { status: 403 });
        // Read tokens exist for embedding hosts: a site with the embed module off has no read-token API.
        const tokenSite = (await loadSites(tokenDb)).find((s) => s.id === token.siteId);
        if (!tokenSite || !siteModules(tokenSite).embed) return json({ error: 'not_found', module: 'embed' }, { status: 404 });
        readAuth = { ok: true, via: 'read-token', email: `read-token:${token.label}`, siteId: token.siteId };
        const route = url.searchParams.get('api');
        const allowed = route !== null && READ_TOKEN_ROUTES.has(route);
        log('info', 'admin read token', { actor: readAuth.email, site: token.siteId, route: allowed ? route : 'forbidden', method: req.method });
        if (!route || url.searchParams.has('asset') || url.searchParams.has('next_asset') ||
            !allowed || !['GET', 'POST'].includes(req.method) ||
            url.searchParams.getAll('site').some((site) => site !== token.siteId)) {
          return json({ error: 'forbidden' }, { status: 403 });
        }
      } catch (err) {
        if (err instanceof SchemaNotReadyError) return json({ error: 'schema_not_ready' }, { status: 503 });
        logError('admin:read-token', err);
        return json({ error: 'internal_error' }, { status: 500 });
      }
    }
    const nextAsset = url.searchParams.get('next_asset');
    if (nextAsset) {
      const a = NEXT_ASSETS[nextAsset];
      if(!a)return text('Not found',404);
      let body=Buffer.from(a.body,'base64');
      if(/javascript|css/.test(a.type)) {
        // './?' is a valid module specifier, but drops the final admin path segment.
        // Resolve it at the serving mount so chunks and CSS fonts stay on this handler.
        let mount:string;
        try{mount=url.pathname.split('/').map(p=>encodeURIComponent(decodeURIComponent(p))).join('/');}
        catch{return text('Invalid asset mount',400);}
        body=Buffer.from(body.toString().replaceAll('./?next_asset=',mount+'?next_asset='));
      }
      return new Response(body,{headers:{'content-type':a.type,'cache-control':'private, max-age=31536000, immutable','x-content-type-options':'nosniff'}});
    }
    const assetName = url.searchParams.get('asset');
    if (assetName) return asset(assetName);
    const route = url.searchParams.get('api');
    // Open dashboard tabs poll this to notice a newer UI build. Public: it reveals the release (as
    // /health does) and an opaque build id, nothing about sites or data.
    if (route === 'version') {
      if (req.method !== 'GET') return text('Method not allowed', 405);
      return json({ version: VERSION, build: NEXT_BUILD });
    }
    if (!route) {
      if (req.method !== 'GET') return text('Method not allowed',405);
      // The React dashboard is the default; `?ui=classic` keeps the previous one reachable.
      // Signed-out requests get the classic page, which carries the sign-in form.
      if (url.searchParams.get('ui') === 'classic') return page(demo, dashboard);
      const auth = await authenticate(req,getConfig(),demo,jwks);
      if (!auth.ok) return page(demo, dashboard);
      // The React app shows one site per page load (`?site=`, else the default site): its tabs follow that site's modules.
      const pageSiteId = url.searchParams.get('site') ?? process.env.DOSSIER_DEFAULT_SITE ?? DEFAULT_SITE;
      const pageDb = options.db ?? getDb();
      let pageSite: Site | null = null;
      if (pageDb) {
        try {
          await assertSchemaReady(pageDb);
          pageSite = (await loadSites(pageDb)).find((s) => s.id === pageSiteId) ?? null;
        } catch {
          // The data routes report schema and database problems.
        }
      }
      const siteDashboard = dashboardConfig(dashboardOptions, pageSite);
      const defaultSite = (process.env.DOSSIER_DEFAULT_SITE??'default').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
      // `dossier-auth` tells the shell which Sign out applies (none in the demo).
      const authMeta = '<meta name="dossier-auth" content="' + auth.via + '">';
      return new Response(NEXT_HTML.replace('<head>',() => '<head>'+dashboardMeta(siteDashboard)+'<meta name="dossier-default-site" content="'+defaultSite+'">'+authMeta),{headers:{...PAGE_HEADERS,'content-type':'text/html; charset=utf-8'}});
    }

    const base = getConfig();
    const db = options.db ?? getDb();

    try {
      if (route === 'status') {
        const auth = await authenticate(req, base, demo, jwks);
        let sites: ReturnType<typeof publicSite>[] = [];
        if (auth.ok && db) {
          try {
            await assertSchemaReady(db);
            const all = await loadSites(db);
            const withSends = await sitesWithSends(db, all);
            sites = all.map((s) => publicSite(s, withSends));
          } catch {
            // reported by the data routes
          }
        }
        return json({
          demo,
          authed: auth.ok,
          auth_via: auth.ok ? auth.via : null,
          email: auth.ok ? auth.email : null,
          auth_modes: base.authModes,
          access_configured: accessConfigured(base),
          db_configured: Boolean(db),
          token_configured: Boolean(base.adminToken),
          token_too_short: Boolean(base.adminToken && base.adminToken.length < MIN_ADMIN_TOKEN_LENGTH),
          sites,
          // The team toggle only matters once something can mark a network as team.
          team_exclusion: base.authModes.includes('cloudflare-access') || sites.some((s) => s.team),
        });
      }

      if (route === 'login') {
        if (req.method !== 'POST' || !sameOrigin(req)) return text('Forbidden', 403);
        if (!base.authModes.includes('token')) return json({ error: 'token_disabled' }, { status: 403 });
        const config = base;
        if (!loginLimiter.take(clientIp(req, ctx) ?? 'unknown')) return json({ error: 'too_many_attempts' }, { status: 429 });
        const token = config.adminToken;
        if (!token || token.length < MIN_ADMIN_TOKEN_LENGTH) return json({ error: 'not_configured' }, { status: 503 });
        const body = await readJsonObject(req, 4096);
        if (typeof body.token !== 'string' || !safeEqual(body.token, token)) {
          return json({ error: 'invalid_token' }, { status: 401 });
        }
        return json({ ok: true }, { headers: { 'set-cookie': sessionCookie(req, signSession(token), SESSION_TTL_SECONDS) } });
      }

      if (route === 'logout') {
        if (req.method !== 'POST') return text('Method not allowed', 405);
        return json({ ok: true }, { headers: { 'set-cookie': sessionCookie(req, '', 0) } });
      }

      const auth = readAuth ?? await authenticate(req, base, demo, jwks);
      if (!auth.ok) return auth.response;
      if (!db) return json({ error: 'no_database' }, { status: 503 });
      await assertSchemaReady(db);

      // Someone signed in through Cloudflare Access is staff: their network is team for the day.
      if (auth.via === 'access') {
        const hash = await networkHash(db, clientIp(req, ctx));
        if (hash) await markTeamNetwork(db, hash, 'access');
      }

      // Every data route is scoped to one site (`?site=`, default `default`).
      const siteId = readAuth?.siteId ?? q(url, 'site') ?? DEFAULT_SITE;
      await dataVersion(db,siteId);
      const stored = (await loadSites(db)).find((s) => s.id === siteId);
      if (!stored) return json({ error: 'unknown_site' }, { status: 404 });
      const settings = options.dashboard;
      const site = {
        ...stored,
        settings: {
          ...stored.settings,
          timezone: stored.settings.timezone || settings?.timezone,
          labels: { ...settings?.labels, ...stored.settings.labels },
        },
      };
      const config = siteConfig(base, site);
      const scope = { siteId, includeStaff: url.searchParams.get('staff') === '1' };
      const off = offModuleFor(route, siteModules(site));
      if (off) return json({ error: 'not_found', module: off, hint: `The ${off} module is off for site "${siteId}" (site settings preset/modules).` }, { status: 404 });

      if (req.method === 'GET' && OUTREACH_GET_ROUTES.includes(route)) {
        try {
          const data = await outreachGet(db, site, route, url);
          return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
        } catch (err) {
          if (err instanceof ProspectInputError) return json({error:err.message},{status:err.status});
          if (err instanceof OutreachInputError) return json({ error: err.message }, { status: 400 });
          throw err;
        }
      }

      if (req.method === 'GET' && ALERT_GET_ROUTES.includes(route)) {
        const data = await alertsGet(db, site, route, url);
        return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
      }

      // Metrics module (metrics/read.ts): 404 for a site that has not turned it on.
      if ((req.method === 'GET' || (readAuth && req.method === 'POST')) && METRICS_ROUTES.includes(route)) {
        try {
          return json(await metricsGet(db, site, route, url));
        } catch (err) {
          if (err instanceof MetricsReadError) return json({ error: err.message }, { status: err.status });
          throw err;
        }
      }

      if (req.method === 'GET' || (readAuth && req.method === 'POST')) {
        const includeBots = url.searchParams.get('bots') === '1';
        if (route.startsWith('analytics.')) {
          const host = q(url, 'host');
          const filter = (name: string) => {
            const value = url.searchParams.get(name);
            if (value && value.length > 4096) throw new HttpError(400, `${name} filter is too long`);
            return value || null;
          };
          const opts: analytics.ReportOpts = {
            siteId,
            site,
            config,
            range: parseRange(url.searchParams.get('range'), url.searchParams.has('days') ? days(url) : null),
            host: host && site.hosts.includes(host.toLowerCase()) ? host.toLowerCase() : null,
            includeBots,
            includeStaff: scope.includeStaff,
            segment: q(url, 'seg'),
            quality: (['all', 'engaged'] as const).find((x) => x === url.searchParams.get('qt')) ?? 'humans',
          };
          switch (route) {
            case 'analytics.pulse':
              return json(await pulse(db, opts, { actions: settings?.actions, subjects: settings?.subjects }, {
                sourceLabel: filter('sourceLabel'),
                campaign: filter('campaign'),
                place: filter('place'),
                network: filter('network'),
                device: filter('device'),
              }));
            case 'analytics.site': return json(await siteReport(db,opts));
            case 'analytics.compare': {
              const at = Date.parse(url.searchParams.get('at') ?? '');
              const span = Number(url.searchParams.get('days') ?? 14);
              const path = q(url,'path');
              if (!Number.isFinite(at) || ![7,14,30].includes(span) || at>Date.now()) return json({error:'invalid comparison window'},{status:400});
              const known=(await siteReport(db,opts)).pages.map(p=>p.key);
              if(path&&!known.includes(path))return json({error:'unknown comparison page'},{status:400});
              return json(await compareReport(db,opts,at,span,path ? [path] : known));
            }
            case 'analytics.brief':
              return json(await explore.brief(db, opts));
            case 'analytics.visits': {
              return json(
                await explore.visits(db, {
                  ...opts,
                  q: filter('q'),
                  org: filter('org'),
                  page: filter('pg'),
                  channel: filter('src'),
                  group: filter('group'),
                  offset: Number(url.searchParams.get('offset') ?? 0) || 0,
                  bucket: filter('bucket'), weekday: filter('weekday'), hour: filter('hour'),
                  action: filter('action'), area: filter('area'), sourceLabel: filter('sourceLabel'),
                  place: filter('place'), network: filter('network'), device: filter('device'),
                  tier: filter('tier'), campaign: filter('campaign'),
                  subject: filter('subject'),
                  sid: filter('sid'), pageGroup:filter('page_group'),pathId:filter('path_id'),mode:filter('mode'),
                }),
              );
            }
            case 'analytics.segments':
              return json(await explore.segments(db, { ...opts, focus: q(url, 'focus') }));
            case 'analytics.flows':
              return json(await explore.flows(db, { ...opts, path: q(url, 'pg') }));
            case 'analytics.attention':
              return json(await explore.attention(db, { ...opts, path: q(url, 'pg') }));
            case 'analytics.actions':
              return json(await explore.actions(db, { ...opts, type: q(url, 'ev') }));
            case 'analytics.overview':
              return json(await analytics.overview(db, opts));
            case 'analytics.acquisition':
              return json(await analytics.acquisition(db, opts));
            case 'analytics.content':
              return json(await analytics.content(db, { ...opts, sectionPage: q(url, 'sp') }));
            case 'analytics.page': {
              const path = q(url, 'path');
              if (!path) return json({ error: 'missing path' }, { status: 400 });
              return json(await analytics.page(db, { ...opts, path }));
            }
            case 'analytics.behavior':
              return json(await analytics.behavior(db, opts));
            case 'analytics.funnels':
              return json(await analytics.funnels(db, opts));
            case 'analytics.audience':
              return json(await analytics.audience(db, opts));
            case 'analytics.quality':
              return json(await analytics.quality(db, opts));
            case 'analytics.live':
              return json(await analytics.live(db, opts));
            default:
              return json({ error: 'unknown route' }, { status: 404 });
          }
        }
        switch (route) {
          case 'outreach.graph': return json({ ...(await graphReport(db, site)), me: teammateFor(site, auth.email) });
          case 'waves': return json(await wavesReport(db,site));
          case 'org': {
            const key=q(url,'key');
            if (!key) return json({error:'missing key'},{status:400});
            const data=await orgReport(db,site,key);
            return data?json(data):json({error:'not_found'},{status:404});
          }
          case 'tasks': return json(await listTasks(db,site));
          case 'deploys': return json(await listDeploys(db,siteId));
          case 'overview':
            return json(await api.overview(db, config, { ...scope, days: days(url), includeBots }));
          case 'person': {
            const id = q(url, 'id');
            if (!id) return json({ error: 'missing id' }, { status: 400 });
            const data = await api.person(db, config, siteId, id, days(url, 3650), scope.includeStaff);
            return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
          }
          case 'session': {
            const sid = q(url, 'sid');
            if (!sid) return json({ error: 'missing sid' }, { status: 400 });
            const data = await api.session(db, config, siteId, sid, scope.includeStaff);
            return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
          }
          case 'replay': {
            const sid = q(url, 'sid');
            if (!sid) return json({ error: 'missing sid' }, { status: 400 });
            const from = Number(url.searchParams.get('from') ?? 0);
            return json(await api.replay(db, siteId, sid, Number.isFinite(from) ? from : 0));
          }
          case 'map':
            return json(await api.map(db, config, { ...scope, days: days(url, 365), includeBots }));
          case 'bots':
            return json(await api.bots(db, siteId, days(url, 30)));
          case 'content':
            return json(await api.content(db, { ...scope, days: days(url, 30) }));
          case 'settings':
            return json(await api.settings(db, config, site));
          case 'sites': {
            const all = (await loadSites(db)).filter((s) => !readAuth || s.id === readAuth.siteId);
            const withSends = await sitesWithSends(db, all);
            return json({ sites: all.map((s) => publicSite(s, withSends)) });
          }
          case 'links':
            return json({ links: await api.links(db, siteId) });
          case 'inbox': {
            const kind = url.searchParams.get('kind');
            const delivery = url.searchParams.get('delivery');
            return json(
              await inboxList(db, siteId, {
                // The inbox has its own team-test toggle (`?staff=1`), off by default like everywhere else.
                includeStaff: scope.includeStaff,
                q: q(url, 'q'),
                kind: kind === 'form' || kind === 'chat' ? kind : null,
                delivery: delivery === 'sent' || delivery === 'failed' ? delivery : null,
                topic: url.searchParams.has('topic') ? (url.searchParams.get('topic') ?? '').slice(0, 60) || null : null,
                focus: q(url, 'focus'),
                all: url.searchParams.get('all') === '1',
                limit: Number(url.searchParams.get('limit')) || undefined,
                cursor: q(url, 'cursor'),
              }),
            );
          }
          case 'inbox_item': {
            const key = q(url, 'key');
            if (!key) return json({ error: 'missing key' }, { status: 400 });
            const data = await inboxItem(db, siteId, key);
            return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
          }
          case 'inbox_badge':
            return json(await inboxBadge(db, siteId));
          default:
            return json({ error: 'unknown route' }, { status: 404 });
        }
      }

      if (req.method !== 'POST') return text('Method not allowed', 405);
      if (!sameOrigin(req)) return text('Forbidden', 403);
      if (demo && ['delete', 'prune', 'settings', 'inbox_delete', 'outreach_import', 'task', 'send', 'prospect.upsert', 'prospect.set', 'prospect.note'].includes(route)) {
        return json({ error: 'Disabled in demo mode' }, { status: 403 });
      }
      const body = await readJsonObject(req, route === 'outreach_import' ? IMPORT_BODY_BYTES : 16_384);
      if (route === 'task') return json(await updateTask(db,site,body,auth.email ?? (auth.via === 'demo' ? 'demo' : 'token')));
      if (ALERT_POST_ROUTES.includes(route)) {
        if (demo && ALERT_WRITE_ROUTES.includes(route)) return json({ error: 'Disabled in demo mode' }, { status: 403 });
        try {
          const data = await alertsPost(db, site, route, body);
          return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
        } catch (err) {
          if (err instanceof AlertInputError) return json({ error: err.message }, { status: 400 });
          throw err;
        }
      }
      if (OUTREACH_POST_ROUTES.includes(route)) {
        try {
          const data = await outreachPost(db, site, route, body,{actor:auth.email??'token',source:'api'});
          return data ? json(data) : json({ error: 'not_found' }, { status: 404 });
        } catch (err) {
          if (err instanceof ProspectInputError) return json({error:err.message},{status:err.status});
          if (err instanceof OutreachInputError) return json({ error: err.message }, { status: 400 });
          throw err;
        }
      }
      // Visitor commands only touch visitors of this site.
      const siteVids = async () => {
        const { rows } = await db.query<{ vid: string }>(`SELECT vid FROM visitors WHERE vid = ANY($1::text[]) AND site_id = $2`, [
          strArray(body.vids),
          siteId,
        ]);
        return rows.map((r) => r.vid);
      };
      switch (route) {
        case 'links':
          try {
            return json({ link: await createLink(db, siteId, body) });
          } catch (err) {
            return json({ error: err instanceof Error ? err.message : 'invalid link' }, { status: 400 });
          }
        case 'link': {
          const id = typeof body.id === 'string' ? body.id : null;
          if (!id) return json({ error: 'missing id' }, { status: 400 });
          if (body.delete === true) {
            if (demo && body.purge === true) return json({ error: 'Disabled in demo mode' }, { status: 403 });
            const result = await deleteLink(db, siteId, id, { purge: body.purge === true });
            return result.deleted ? json({ ok: true, ...result }) : json({ error: 'not_found' }, { status: 404 });
          }
          await updateLink(db, siteId, id, body);
          return json({ ok: true });
        }
        case 'label': {
          const vids = await siteVids();
          const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) || null : null;
          await db.query(`UPDATE visitors SET label = $2 WHERE vid = ANY($1::text[])`, [vids, label]);
          return json({ ok: true });
        }
        case 'mark': {
          const vids = await siteVids();
          const isBot = typeof body.is_bot === 'boolean' ? body.is_bot : null;
          await db.query(`UPDATE visitors SET bot_override = $2 WHERE vid = ANY($1::text[])`, [vids, isBot]);
          if (isBot != null) await db.query(`UPDATE sessions SET is_bot = $2 WHERE vid = ANY($1::text[])`, [vids, isBot]);
          return json({ ok: true });
        }
        case 'delete':
          return json(await deleteVisitors(db, await siteVids()));
        case 'prune':
          return json(await pruneExpired(db, await getSettings(db), 5000, { offModules: true }));
        case 'inbox_delete': {
          const key = typeof body.key === 'string' && body.key.length <= 200 ? body.key : null;
          const visitor = typeof body.visitor === 'string' && body.visitor.length <= 128 ? body.visitor : null;
          const email = typeof body.email === 'string' && body.email.includes('@') && body.email.length <= 254 ? body.email : null;
          if (!key && !visitor && !email) return json({ error: 'missing key, visitor or email' }, { status: 400 });
          const deleted = await deleteMessages(db, siteId, key ? { key } : visitor ? { visitor } : { email });
          return deleted.messages ? json({ ok: true, deleted: deleted.messages, ...deleted }) : json({ error: 'not_found' }, { status: 404 });
        }
        case 'settings':
          return json({ settings: await updateSettings(db, body) });
        default:
          return json({ error: 'unknown route' }, { status: 404 });
      }
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
      if (err instanceof SchemaNotReadyError) return json({ error: 'schema', message: err.message }, { status: 503 });
      logError(`admin:${route}`, err);
      return json({ error: 'internal_error' }, { status: 500 });
    }
  };
}
