import { CLIENT_ASSETS } from '../generated/client-assets.js';
import { computeBotScore } from './bot.js';
import { getConfig, type DossierConfig } from './config.js';
import { getDb, inTransaction, type Db } from './db.js';
import { lookupIp, lookupPtr, type IpDetails } from './enrich.js';
import { lookupNetwork } from './asn.js';
import {
  clientIp,
  empty,
  hostFromUrl,
  HttpError,
  json,
  logError,
  readJson,
  text,
  type Handler,
  type RequestContext,
} from './http.js';
import { activeCookielessSid, cookielessSid, dailySalt, existingSalt } from './cookieless.js';
import { cookielessCandidates, cookielessSiteKey, isCookielessVid, previousUtcDay } from './cookieless-ids.js';
import { storeChatCapture, ingestMessages } from './messages.js';
import { isTeamNetwork, markTeamNetwork, networkHash, networkOf } from './network.js';
import { ingestServerEvents } from './server-events.js';
import { DEFAULT_SITE, hashServerKey, hostMatches, loadSites, moduleOn, normalizeHost, requestServerKey, resolveSite, siteConfig, siteForServerKey, type Site } from './sites.js';
import { ingestMetrics } from './metrics/ingest.js';
import { buildIdentityEdges, upsertIdentityEdges } from './identity.js';
import { storedIp, stricter, truncateIp } from './ipstore.js';
import { resolveLinkId } from './links.js';
import { assertSchemaReady, SchemaNotReadyError } from './migrations.js';
import { makeDisplayName } from './names.js';
import { inBackground, notifyLinkVisit } from './notify.js';
import { getSettings, pruneExpired } from './retention.js';
import { RateLimiter } from './security.js';
import { LEGACY_PAGEVIEW, rollupPageViews, type PageViewRow, type PageViewSummary } from './rollup.js';
import { parseUserAgent } from './ua.js';
import { collectPathAllowed, countPathRejection, hasPathRules, pathAllowed, referrerForPolicy } from './paths.js';
import { parseRelayCollect, parseRelayEnrichment, record, relayIds, scrubRelayMetadata, type RelayEnrichment } from './relay-payload.js';
import { RELAY_LANG_CHARS, RELAY_UA_CHARS, RELAY_WIRE_BYTES, relaySourceUrl } from './relay-limits.js';
import type { CollectResponse } from '../protocol.js';
import type { RelayCollectorDetail } from '../relay-errors.js';
import { cleanString, LIMITS, parseChat, parseCollect, parseReplay, type ChatInput, type CollectInput } from './validate.js';

export type CollectOptions = {
  /** Use this database instead of DATABASE_URL. */
  db?: Db;
};

const IMPLICIT_DEFAULT: Site = { id: DEFAULT_SITE, name: 'Default', hosts: [], settings: {}, hasServerKey: false, createdAt: '' };

/**
 * Decide whether a browser request may post events to a single-site (0.3 style) install,
 * and which origin to echo for CORS. Multi-site resolution lives in `resolveSite`.
 */
export function checkOrigin(
  req: Request,
  config: Pick<DossierConfig, 'allowedHosts' | 'allowLocalhost'>,
): { allowed: boolean; corsOrigin: string | null } {
  const r = resolveSite(req, [IMPLICIT_DEFAULT], config);
  return { allowed: r.ok, corsOrigin: r.corsOrigin };
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
    vary: 'Origin',
  };
}

function serveAsset(name: string): Response {
  const asset = CLIENT_ASSETS[name];
  if (!asset) return text('Not found', 404);
  const versioned = name !== 'tracker.js';
  return new Response(asset.body, {
    status: 200,
    headers: {
      'content-type': asset.type,
      'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'cross-origin',
    },
  });
}

/**
 * Cloudflare's visitor location headers (the "Add visitor location headers" managed transform),
 * for sites served through Cloudflare or a Cloudflare Tunnel. A client can only fake its own location.
 */
function cloudflareGeo(req: Request) {
  const country = req.headers.get('cf-ipcountry');
  if (!country || !req.headers.get('cf-ray') || country === 'XX' || country === 'T1') return null;
  const h = (name: string) => req.headers.get(name) || null;
  const lat = Number(h('cf-iplatitude'));
  const lon = Number(h('cf-iplongitude'));
  const tz = h('cf-timezone')?.slice(0, 64) ?? null;
  return {
    city: h('cf-ipcity'),
    region: h('cf-region'),
    country,
    lat: h('cf-iplatitude') && Number.isFinite(lat) ? lat : null,
    lon: h('cf-iplongitude') && Number.isFinite(lon) ? lon : null,
    // The IP's time zone, compared with the browser's own by the quality tiers.
    ...(tz ? { tz } : {}),
    source: 'cloudflare',
  };
}

function vercelGeo(req: Request) {
  const h = (name: string) => {
    const v = req.headers.get(name);
    if (!v) return null;
    try {
      return decodeURIComponent(v.replace(/\+/g, '%20'));
    } catch {
      return v;
    }
  };
  const lat = Number(h('x-vercel-ip-latitude'));
  const lon = Number(h('x-vercel-ip-longitude'));
  const country = h('x-vercel-ip-country');
  if (!country) return null;
  return {
    city: h('x-vercel-ip-city'),
    region: h('x-vercel-ip-country-region'),
    country,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    source: 'vercel',
  };
}

const limiter = new RateLimiter(120, 60_000);
const relayLimiter = new RateLimiter(getConfig().relayRateLimit, 60_000);
/** Stored chat lines per site and network (IPv4 address or IPv6 /64), so the browser endpoint can't flood the inbox. */
export const CHAT_LINES_PER_MINUTE = 30;
const chatLimiter = new RateLimiter(CHAT_LINES_PER_MINUTE, 60_000);

// An explicit alias cannot weaken the policy of the site that owns the origin.
function nativePolicy(...sites: Site[]): 'none' | 'link' | 'normal' {
  if (sites.some((s) => s.settings.persist === 'none')) return 'none';
  if (sites.some((s) => s.settings.persist === 'link')) return 'link';
  return 'normal';
}

function privacyRequested(req: Request, ...sites: Site[]): boolean {
  return sites.some((s) => s.settings.respect_privacy_signals !== false) &&
    (req.headers.get('sec-gpc')?.trim() === '1' || req.headers.get('dnt')?.trim() === '1');
}

function siteHasHostname(site: Site, hostname: string): boolean {
  return site.hosts.some((pattern) => hostMatches(pattern.replace(/:\d+$/, ''), hostname));
}

async function linkedSession(db: Db, site: Site, sid: string, vid: string): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM sessions WHERE site_id = $1 AND sid = $2 AND vid = $3 AND link_id IS NOT NULL AND cookieless = false`, [site.id, sid, vid]);
  return rows.length > 0;
}

/**
 * The collector serves the tracker and its lazy assets on GET, and accepts these POSTs:
 *   No kind         -> native analytics events and session summaries
 *   kind=replay     -> session replay chunks
 *   kind=chat       -> browser chat capture on opted-in sites
 *   kind=server     -> backend events authenticated by the site's server key
 *   kind=message    -> backend inbox messages authenticated by the site's server key
 *   kind=relay      -> cookieless analytics authenticated by the site's server key
 *   kind=metrics    -> aggregate metrics from a site's backend (server key, see metrics/ingest.ts)
 *   kind=signals    -> signals and conditions from a site's backend (server key)
 *
 * The tracker finds the collector from its own script URL, so a site can proxy any path to it.
 */
export function createCollectHandler(options: CollectOptions = {}): Handler {
  return async (req: Request, ctx?: RequestContext) => {
    const url = new URL(req.url, 'http://localhost');
    const kind = url.searchParams.get('kind');
    if (kind === 'relay') return ingestRelay(req, url, options.db ?? getDb());
    if (req.method === 'GET' || req.method === 'HEAD') {
      const asset = url.searchParams.get('asset');
      if (asset === 'fingerprint' || asset === 'recorder') {
        const db = options.db ?? getDb();
        if (db) {
          try {
            const sites = await loadSites(db);
            const relay = sites.some((s) => s.settings.ingest === 'relay');
            // The replay recorder is not served to a site whose replay module is off.
            const replayGate = asset === 'recorder' && sites.some((s) => !moduleOn(s, 'replay'));
            if (relay || replayGate) {
              const base = getConfig();
              const explicit = url.searchParams.get('site');
              const resolution = resolveSite(req, sites, base, explicit);
              if (relay) {
                const source = explicit ? resolveSite(req, sites, base) : resolution;
                if (!resolution.ok || resolution.site.settings.ingest === 'relay' || (source.ok && source.site.settings.ingest === 'relay')) {
                  return text('Forbidden', 403);
                }
              }
              if (replayGate && resolution.ok && !moduleOn(resolution.site, 'replay')) return text('Not found', 404);
              const response = serveAsset(`${asset}.js`);
              response.headers.set('cache-control', 'no-store');
              return response;
            }
          } catch {
            // Assets remain available even when site configuration is temporarily unreadable.
            const response = serveAsset(`${asset}.js`);
            response.headers.set('cache-control', 'no-store');
            return response;
          }
        }
      }
      return serveAsset(asset ? `${asset}.js` : 'tracker.js');
    }

    const base = getConfig();
    const db = options.db ?? getDb();
    if (kind === 'server') return ingestServerEvents(req, db, base, ctx);
    if (kind === 'message') return ingestMessages(req, db, ctx);
    // Metrics module: host-pushed aggregates and signals (server key; see metrics/ingest.ts).
    if (kind === 'metrics' || kind === 'signals') return ingestMetrics(req, db, kind, ctx);

    // Origin decides the site; without a database only the 0.3 rules (default site) can apply.
    let sites: Site[] = [IMPLICIT_DEFAULT];
    if (db) {
      try {
        sites = await loadSites(db);
      } catch {
        // Site policy is required before any browser request can be accepted.
        return text('Site configuration unavailable', 503);
      }
    }
    const resolution = resolveSite(req, sites, base, url.searchParams.get('site'));
    const cors = corsHeaders(resolution.corsOrigin);

    const source = url.searchParams.has('site') ? resolveSite(req, sites, base) : resolution;
    const relaySite = (resolution.ok && resolution.site.settings.ingest === 'relay') || (source.ok && source.site.settings.ingest === 'relay');
    if (req.method === 'OPTIONS') return empty(resolution.ok && !relaySite ? 204 : 403, cors);
    if (req.method !== 'POST') return text('Method not allowed', 405, { allow: 'GET, POST, OPTIONS' });
    if (!resolution.ok) return text(resolution.reason === 'unknown_site' ? 'Unknown site' : 'Forbidden', 403, cors);
    if (relaySite) return text('Forbidden', 403, cors);
    const site = resolution.site;
    const sourceSite = source.ok ? source.site : site;
    // Chat capture feeds the inbox, replay chunks feed replay: both 404 when that module is off.
    if ((kind === 'chat' && !moduleOn(site, 'inbox')) || (kind === 'replay' && !moduleOn(site, 'replay'))) return text('Not found', 404, cors);
    if (kind !== 'chat' && privacyRequested(req, site, sourceSite)) return empty(204, cors);
    const policy = nativePolicy(site, sourceSite);

    const ip = clientIp(req, ctx);
    if (!limiter.take(ip ?? 'unknown')) return text('Too many requests', 429, cors);

    if (!db) {
      logError('collect', new Error('DATABASE_URL is not set; dropping events'));
      return empty(204, cors);
    }

    try {
      await assertSchemaReady(db);
      if (kind === 'chat') {
        const parsed = parseChat(await readJson(req, LIMITS.chatBodyBytes));
        if (!parsed.ok) return text(parsed.error, 400, cors);
        if (!pathAllowed(site.settings.paths, parsed.value.page)) return empty(rejectPath('chat'), cors);
        // Text reaches the inbox only on sites that turned chat capture on; otherwise it is dropped here
        // (the counts still arrive as normal `chat` events).
        if (site.settings.chat_capture !== true) return empty(204, cors);
        if (!chatLimiter.take(`${site.id}|${(ip && networkOf(ip)) ?? ip ?? 'unknown'}`)) return text('Too many requests', 429, cors);
        const sid = await chatSessionId(db, site, req, ip, parsed.value, policy);
        const chat = sid !== parsed.value.sid && parsed.value.thread === parsed.value.sid ? { ...parsed.value, thread: sid } : parsed.value;
        const stored = await storeChatCapture(db, site, req, ip, chat, sid, ctx);
        // A conversation that belongs to another visitor is refused.
        return stored ? empty(204, cors) : text('Conversation belongs to another visitor', 409, cors);
      }
      const isReplay = kind === 'replay';
      const body = await readJson(req, isReplay ? LIMITS.replayBodyBytes : LIMITS.collectBodyBytes);
      const reply = (result: number | CollectResponse) => (typeof result === 'number' ? empty(result, cors) : json(result, { headers: cors }));
      // The tracker may name its site; it must agree with the one its origin resolved to.
      const named = record(body)?.site;
      const target = typeof named === 'string' && named && named !== site.id ? resolveSite(req, sites, base, named) : resolution;
      if (!target.ok || target.site.settings.ingest === 'relay') return text('Forbidden', 403, cors);
      if (isReplay && !moduleOn(target.site, 'replay')) return text('Not found', 404, cors);
      if (privacyRequested(req, target.site, site, sourceSite)) return empty(204, cors);
      return reply(await ingest(db, target.site, siteConfig(base, target.site), req, body, ip, isReplay, nativePolicy(target.site, site, sourceSite), ctx));
    } catch (err) {
      if (err instanceof HttpError) return text(err.message, err.status, cors);
      if (err instanceof SchemaNotReadyError) {
        logError('collect', err);
        return text('Dossier is not migrated yet', 503, cors);
      }
      logError('collect', err);
      // Never break the host site over analytics.
      return empty(204, cors);
    }
  };
}

/**
 * Visitor and session ids of a browser that stores nothing. The default site keys by host,
 * exactly as 0.3 did; other sites by id, so their hosts share one id.
 */
export async function cookielessIds(db: Db, site: Site, req: Request, ip: string | null, userAgent: string): Promise<{ vid: string; sid: string }> {
  const host = hostFromUrl(req.headers.get('origin')) ?? hostFromUrl(req.headers.get('referer')) ?? req.headers.get('host') ?? hostFromUrl(req.url) ?? '';
  const now = new Date();
  const salt = await dailySalt(db, now, site.id);
  const previousSalt = await existingSalt(db, previousUtcDay(now), site.id);
  const { vid, previousVid } = cookielessCandidates(salt, previousSalt, cookielessSiteKey(site.id, host), ip ?? '', userAgent, now);
  if (previousVid) {
    const sid = await activeCookielessSid(db, previousVid, now, site.id);
    if (sid) return { vid: previousVid, sid };
  }
  return { vid, sid: await cookielessSid(db, vid, now, { siteId: site.id }) };
}

function rejectPath(kind: Parameters<typeof countPathRejection>[0]): number {
  countPathRejection(kind);
  return 403;
}

type Relayed = { netHash: string; ua: string; lang: string; enrich: RelayEnrichment; host: string | null };

function invalidRelay(detail: RelayCollectorDetail, status = 400): Response {
  return json({ error: 'invalid', detail }, { status });
}

async function ingestRelay(req: Request, url: URL, db: Db | null): Promise<Response> {
  if (req.method !== 'POST') return text('Method not allowed', 405, { allow: 'POST' });
  const key = requestServerKey(req);
  if (!key) return text('Missing server key', 401);
  if (!db) return text('Dossier is not configured', 503);
  try {
    await assertSchemaReady(db);
    const site = await siteForServerKey(db, key);
    if (!site) return text('Invalid server key', 401);
    if (site.settings.ingest !== 'relay' || url.searchParams.getAll('site').some((named) => named !== site.id)) {
      return text('Forbidden', 403);
    }
    const config = siteConfig(getConfig(), site);
    if (!relayLimiter.take(hashServerKey(key), Date.now(), config.relayRateLimit)) return text('Too many requests', 429);
    const wire = record(await readJson(req, RELAY_WIRE_BYTES));
    if (!wire) return invalidRelay('envelope');
    if (typeof wire.site !== 'string') return invalidRelay('site');
    if (wire.site !== site.id) return text('Forbidden', 403);
    const ids = relayIds(wire.ids);
    if (!ids) return invalidRelay('ids');
    const enrich = parseRelayEnrichment(wire.enrich);
    if (!enrich) return invalidRelay('enrichment');
    const source = relaySourceUrl(wire.host);
    if ((site.id === DEFAULT_SITE || wire.host !== undefined) && !source) return invalidRelay('host');
    if (source) {
      const host = normalizeHost(source.host);
      if (!host || !site.hosts.some((pattern) => hostMatches(pattern, host))) return invalidRelay('host_not_allowed');
    }
    const previousVid = wire.previousVid;
    if (previousVid !== undefined && !isCookielessVid(previousVid)) return invalidRelay('previous_vid');
    const body = record(wire.body);
    if (!body) return invalidRelay('body_shape');
    const paths = site.settings.paths;
    if (hasPathRules(paths)) {
      const raw = parseCollect({ ...body, vid: ids.vid, sid: ids.sid });
      if (!raw.ok) return invalidRelay(raw.detail);
      if (!collectPathAllowed(paths, raw.value)) return empty(rejectPath('relay'));
    }
    const refHostMatches = (host: string) => source?.hostname.replace(/\.$/, '') === host || siteHasHostname(site, host);
    body.referrer = referrerForPolicy(typeof body.referrer === 'string' ? body.referrer : null, paths, refHostMatches, true);
    const { ua, lang, org } = scrubRelayMetadata(cleanString(wire.ua, RELAY_UA_CHARS) ?? '', cleanString(wire.lang, RELAY_LANG_CHARS) ?? '', enrich.org);
    const relayed = { netHash: ids.net, ua, lang, enrich: { ...enrich, org }, host: source?.host ?? null };
    const status = await inTransaction(db, async (tx) => {
      const now = new Date();
      // Serialize new-session selection for a visitor, including requests racing at a bucket boundary.
      if (db.transaction) await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`dossier-relay:${site.id}:${ids.vid}`]);
      const previousSid = previousVid ? await activeCookielessSid(tx, previousVid, now, site.id) : null;
      const vid = previousSid && previousVid ? previousVid : ids.vid;
      const sid = previousSid ?? await cookielessSid(tx, vid, now, { siteId: site.id, fallbackSid: ids.sid });
      const parsed = parseRelayCollect(body, { ...ids, vid, sid });
      if (!parsed.ok) return invalidRelay(parsed.detail, parsed.detail === 'body_size' ? 413 : 400);
      if (!collectPathAllowed(paths, parsed.value)) return rejectPath('relay');
      if (parsed.value.internal) return 204;
      return storeEvents(tx, site, req, parsed.value, null, config, undefined, relayed);
    });
    if (status instanceof Response) return status;
    return status == null && body.link_pending === true ? json({ link: false }) : empty(status ?? 204);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.detail === 'body_json') return invalidRelay('body_json');
      if (err.detail === 'body_size') return invalidRelay('envelope_size', 413);
      return text(err.message, err.status);
    }
    if (err instanceof SchemaNotReadyError) return text('Dossier is not migrated yet', 503);
    // Driver errors may include a rejected parameter. Relay errors never log them.
    logError('collect:relay', new Error('Relay ingest failed'));
    return text('Relay ingest failed', 500);
  }
}

/**
 * The session a chat line belongs to, resolved the way `ingestEvents` resolves ids: a cookieless
 * browser's own ids are never trusted (they are derived here), and a pending link tag keeps its
 * browser ids only when that session was stored (the tag named a registered link).
 */
async function chatSessionId(db: Db, site: Site, req: Request, ip: string | null, chat: ChatInput, policy: ReturnType<typeof nativePolicy>): Promise<string> {
  const userAgent = (req.headers.get('user-agent') ?? '').slice(0, 500);
  if (policy === 'normal' && chat.linkPending) {
    const { rows } = await db.query(`SELECT 1 FROM sessions WHERE sid = $1 AND site_id = $2`, [chat.sid, site.id]);
    if (rows.length) return chat.sid;
  }
  if (policy === 'link' && !chat.cookieless && await linkedSession(db, site, chat.sid, chat.vid)) return chat.sid;
  if (policy !== 'normal' || chat.cookieless || chat.linkPending) return (await cookielessIds(db, site, req, ip, userAgent)).sid;
  return chat.sid;
}

function ingest(
  db: Db,
  site: Site,
  config: DossierConfig,
  req: Request,
  body: unknown,
  ip: string | null,
  isReplay: boolean,
  policy: ReturnType<typeof nativePolicy>,
  ctx?: RequestContext,
): Promise<number | CollectResponse> {
  return isReplay ? ingestReplay(db, site, body, config, policy) : ingestEvents(db, site, req, body, ip, config, policy, ctx);
}

async function ingestEvents(
  db: Db,
  site: Site,
  req: Request,
  body: unknown,
  ip: string | null,
  config: DossierConfig,
  policy: ReturnType<typeof nativePolicy>,
  ctx?: RequestContext,
): Promise<number | CollectResponse> {
  const parsed = parseCollect(body);
  if (!parsed.ok) throw new HttpError(400, parsed.error);
  const input = { ...parsed.value };
  if (input.internal) return 204;
  if (!collectPathAllowed(site.settings.paths, input)) return rejectPath('browser');
  if (hasPathRules(site.settings.paths)) {
    const pageHost = req.headers.get('origin') ?? req.headers.get('referer') ?? req.url;
    const pageHostname = relaySourceUrl(hostFromUrl(pageHost))?.hostname.replace(/\.$/, '');
    input.referrer = referrerForPolicy(input.referrer, site.settings.paths, (host) => host === pageHostname || siteHasHostname(site, host), false);
  }

  // `persist: 'link'` with a tag the browser has not kept yet: only a registered link makes
  // this a stored (non-cookieless) visit, and the answer tells the tracker whether to keep its ids.
  let linkAnswer: boolean | null = null;
  if (input.linkPending) {
    linkAnswer = policy !== 'none' && (await resolveLinkId(db, site.id, input.refTag)) != null;
    input.cookieless = !linkAnswer;
  }
  if (policy === 'none') input.cookieless = true;
  if (policy === 'link' && !input.cookieless && !input.linkPending) {
    input.cookieless = input.refTag
      ? (await resolveLinkId(db, site.id, input.refTag)) === null
      : !await linkedSession(db, site, input.sid, input.vid);
  }

  // A cookieless browser stores nothing, so its ids are derived here from a daily salt of
  // this site, the site, the IP and the user agent. It never carries a cookie or fingerprint id.
  const cookieless = input.cookieless;
  if (cookieless) {
    const userAgent = (req.headers.get('user-agent') ?? '').slice(0, 500);
    const ids = await cookielessIds(db, site, req, ip, userAgent);
    input.vid = ids.vid;
    input.sid = ids.sid;
    input.scid = null;
    input.fpid = null;
  }
  const status = await storeEvents(db, site, req, input, ip, config, ctx);
  return status ?? (linkAnswer == null ? 204 : { link: linkAnswer });
}

/** Native and relayed visits share classification, session writes and page rollups. */
async function storeEvents(
  db: Db,
  site: Site,
  req: Request,
  input: CollectInput,
  ip: string | null,
  config: DossierConfig,
  ctx?: RequestContext,
  relay?: Relayed,
): Promise<number | null> {
  const cookieless = input.cookieless;
  const userAgent = relay?.ua ?? (req.headers.get('user-agent') ?? '').slice(0, 500);
  const acceptLanguage = relay?.lang ?? (req.headers.get('accept-language') ?? '').slice(0, 200);
  // What may be written to the database. The raw IP is only used in memory (rate limit, hashing, lookups).
  const ipPolicy = relay ? 'none' : cookieless ? stricter(config.ipStorage, 'truncated') : config.ipStorage;
  const keptIp = storedIp(ip, ipPolicy);

  const existing = (
    await db.query<{
      site_id: string;
      vid: string;
      is_bot: boolean | null;
      ipinfo: Record<string, unknown> | null;
      event_count: number;
      link_id: string | null;
      net_hash: string | null;
      net_asn: number | null;
    }>(`SELECT site_id, vid, is_bot, ipinfo, event_count, link_id, net_hash, net_asn FROM sessions WHERE sid = $1`, [input.sid])
  ).rows[0];
  // Ids are global; one that already belongs to another site is never reused (no cross-site identity).
  if (existing && (existing.site_id !== site.id || (relay && existing.vid !== input.vid))) return relay ? 403 : 204;
  const owner = (await db.query<{ site_id: string }>(`SELECT site_id FROM visitors WHERE vid = $1`, [input.vid])).rows[0];
  if (owner && owner.site_id !== site.id) return relay ? 403 : 204;

  // Team networks are judged per request, on today's hash: a tab left open across UTC midnight
  // gets today's verdict for today's events, not the one its session started with.
  const netHash = relay?.netHash ?? await networkHash(db, ip);
  const teamNetwork = site.settings.team === true || (!relay && await isTeamNetwork(db, netHash));

  let highVelocity = false;
  if (keptIp && !existing) {
    const { rows } = await db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM sessions WHERE site_id = $2 AND ip = $1 AND started_at > NOW() - INTERVAL '60 seconds'`,
      [keptIp, site.id],
    );
    highVelocity = Number(rows[0]?.n ?? 0) >= 25;
  }

  const botBase = {
    userAgent,
    acceptLanguage,
    webdriver: input.client.webdriver,
    highVelocity,
    activeSeconds: input.summary?.activeSeconds ?? null,
    idleSeconds: input.summary?.idleSeconds ?? null,
    sessionSeconds: input.summary?.sessionSeconds ?? null,
    interactions: input.summary?.interactions ?? null,
  };
  const prelim = computeBotScore(botBase, config.botThreshold);

  // Enrich once per session. Skip third-party lookups for obvious bots to save quota.
  // Cookieless visits are never sent to third parties. Truncated storage looks up the
  // network address only, and skips reverse DNS because hostnames often spell out the full IP.
  let details: IpDetails | null = null;
  let ptr: string | null = null;
  if (!existing && ip && !cookieless && ipPolicy !== 'none') {
    const lookupAddress = ipPolicy === 'full' ? ip : truncateIp(ip);
    if (!prelim.isBot && lookupAddress) details = await lookupIp(db, lookupAddress, config).catch(() => null);
    if (ipPolicy === 'full') ptr = await lookupPtr(db, ip, config).catch(() => null);
  }
  const org = details?.org ?? (typeof existing?.ipinfo?.org === 'string' ? existing.ipinfo.org : null);
  const bot = computeBotScore({ ...botBase, org }, config.botThreshold);

  const geo = relay ? (relay.enrich.country ? { country: relay.enrich.country, source: 'relay' } : null)
    : vercelGeo(req) ?? cloudflareGeo(req) ?? (details ? { ...details } : null);
  const device = { ...parseUserAgent(userAgent), screen: input.client.screen, tz: input.client.tz, lang: input.client.lang };
  const linkId = relay ? null : await resolveLinkId(db, site.id, input.refTag);
  // Local ASN lookup (in-process, no third party), once per session, in every privacy mode: only the network owner is stored.
  const network = relay
    ? relay.enrich.prefix ? (existing?.net_asn == null ? lookupNetwork(relay.enrich.prefix.split('/')[0]!) : undefined) : relay.enrich
    : !existing && ip ? lookupNetwork(ip) : undefined;
  const pageHost = relay ? (relay.host ?? (site.hosts.length === 1 && !site.hosts[0]!.startsWith('*.') ? site.hosts[0] : null))
    : hostFromUrl(req.headers.get('origin')) ?? hostFromUrl(req.headers.get('referer'));
  const startedAt = input.events[0]?.ts ?? new Date();

  const { rows: ownedVisitor } = await db.query(
    `INSERT INTO visitors (vid, display_name, first_ip, last_ip, first_user_agent, last_user_agent,
                           first_referrer, last_referrer, first_ref_tag, last_ref_tag, first_fingerprint_id, last_fingerprint_id, ptr, cookieless,
                           site_id)
     VALUES ($1, $2, $3, $3, $4, $4, $5, $5, $6, $6, $7, $7, $8, $9, $10)
     ON CONFLICT (vid) DO UPDATE SET
       last_seen_at = NOW(),
       last_ip = COALESCE(EXCLUDED.last_ip, visitors.last_ip),
       last_user_agent = COALESCE(EXCLUDED.last_user_agent, visitors.last_user_agent),
       last_referrer = COALESCE(EXCLUDED.last_referrer, visitors.last_referrer),
       last_ref_tag = COALESCE(EXCLUDED.last_ref_tag, visitors.last_ref_tag),
       last_fingerprint_id = COALESCE(EXCLUDED.last_fingerprint_id, visitors.last_fingerprint_id),
       ptr = COALESCE(EXCLUDED.ptr, visitors.ptr)
     WHERE visitors.site_id = EXCLUDED.site_id
     RETURNING vid`,
    [input.vid, makeDisplayName(input.vid), keptIp, userAgent, input.referrer, input.refTag, input.fpid, ptr, cookieless, site.id],
  );
  // Nothing inserted or updated: another site created this vid between the check above and now.
  if (!ownedVisitor.length) return relay ? 403 : 204;

  const sessionRows = await insertSession(
    db,
    `INSERT INTO sessions (sid, vid, session_cookie_id, fingerprint_id, ref_tag, link_id, started_at, ip, ptr, user_agent,
                           accept_language, referrer, page, is_mobile, orientation, geo, ipinfo, device, bot_score, bot_reasons, is_bot,
                           cookieless, site_id, net_hash, staff, host, net_org, net_asn)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb, $18::jsonb, $19, $20,
             COALESCE((SELECT bot_override FROM visitors WHERE vid = $2), $21), $22, $23, $24, $25, $26, $27, $28::int)
     ON CONFLICT (sid) DO UPDATE SET
       updated_at = NOW(),
       host = COALESCE(sessions.host, EXCLUDED.host),
       net_org = COALESCE(sessions.net_org, EXCLUDED.net_org),
       net_asn = COALESCE(sessions.net_asn, EXCLUDED.net_asn),
       net_hash = COALESCE(sessions.net_hash, EXCLUDED.net_hash),
       staff = sessions.staff OR EXCLUDED.staff,
       ref_tag = COALESCE(sessions.ref_tag, EXCLUDED.ref_tag),
       link_id = COALESCE(sessions.link_id, EXCLUDED.link_id),
       session_cookie_id = COALESCE(sessions.session_cookie_id, EXCLUDED.session_cookie_id),
       fingerprint_id = COALESCE(sessions.fingerprint_id, EXCLUDED.fingerprint_id),
       is_mobile = COALESCE(EXCLUDED.is_mobile, sessions.is_mobile),
       orientation = COALESCE(EXCLUDED.orientation, sessions.orientation),
       bot_score = GREATEST(COALESCE(sessions.bot_score, 0), EXCLUDED.bot_score),
       bot_reasons = CASE WHEN EXCLUDED.bot_score > COALESCE(sessions.bot_score, 0) THEN EXCLUDED.bot_reasons ELSE sessions.bot_reasons END,
       is_bot = COALESCE((SELECT bot_override FROM visitors WHERE vid = sessions.vid), COALESCE(sessions.is_bot, false) OR EXCLUDED.is_bot)
     WHERE sessions.site_id = EXCLUDED.site_id AND (NOT $29::boolean OR sessions.vid = EXCLUDED.vid)
     RETURNING is_bot, event_count, link_id, staff`,
    [
      input.sid,
      input.vid,
      input.scid,
      input.fpid,
      input.refTag,
      linkId,
      startedAt.toISOString(),
      keptIp,
      ptr,
      userAgent,
      acceptLanguage,
      input.referrer,
      input.page,
      input.isMobile,
      input.orientation,
      geo ? JSON.stringify(geo) : null,
      details ? JSON.stringify(details) : null,
      JSON.stringify(device),
      bot.score,
      bot.reasons.join(', '),
      bot.isBot,
      cookieless,
      site.id,
      netHash,
      teamNetwork,
      pageHost,
      network?.org ?? null,
      relay && (network?.asn ?? 0) > 0x7fffffff ? null : network?.asn ?? null,
      Boolean(relay),
    ],
  );
  const session = sessionRows[0];
  if (!session) {
    if (relay) throw new HttpError(403, 'Conflicting relay identity');
    return 204;
  }

  // A person loading a team site marks their network as team for the day, on every site.
  if (!relay && site.settings.team === true && netHash && !session.is_bot) await markTeamNetwork(db, netHash, `site:${site.id}`);

  if (keptIp) {
    await db.query(
      `INSERT INTO session_ips (sid, ip, site_id) VALUES ($1, $2, $3)
       ON CONFLICT (sid, ip) DO UPDATE SET last_seen_at = NOW(), hit_count = session_ips.hit_count + 1`,
      [input.sid, keptIp, site.id],
    );
  }

  // Cookieless visitors stay out of the identity graph, so they can never be merged with anyone.
  if (!session.is_bot && !cookieless) {
    await upsertIdentityEdges(
      db,
      buildIdentityEdges({ vid: input.vid, scid: input.scid, fpid: input.fpid, ip: keptIp, userAgent, siteId: site.id }),
      site.id,
    );
  }

  await insertEvents(db, site.id, input, Number(session.event_count ?? 0), config.maxEventsPerSession, teamNetwork, netHash, Boolean(relay));

  // The first request of a session that carries a named link may be news for the operator.
  if (!relay && session.link_id && !session.is_bot && !existing?.link_id && config.notifyUrls.length) {
    await inBackground(
      notifyLinkVisit(db, config, {
        linkId: session.link_id,
        vid: input.vid,
        sid: input.sid,
        page: input.page,
        referrer: input.referrer,
        geo,
        userAgent,
        requestUrl: req.url,
        staff: session.staff === true,
        siteId: site.id,
      }),
      ctx?.waitUntil,
    );
  }

  if (input.summary) {
    await storePageSummary(db, site.id, input, input.summary);

    // Low-traffic sites rarely have cron, so retention piggybacks on occasional requests.
    if (!relay && Math.random() < 0.02) {
      void getSettings(db)
        .then((settings) => pruneExpired(db, settings, 200))
        .catch((err) => logError('retention', err));
    }
  }
  return null;
}

/**
 * Keep the latest summary per page load, then refresh the session's cached totals.
 * The cache is a convenience for direct SQL users; the dashboard always rolls up
 * `session_pages` itself, so a lost race here can never show wrong numbers.
 */
async function storePageSummary(db: Db, siteId: string, input: CollectInput, s: NonNullable<CollectInput['summary']>) {
  const pvid = s.pageviewId ?? LEGACY_PAGEVIEW;
  // Trackers before 0.2.1 send no seq; their session_seconds only grows within a page, so it orders them too.
  const seq = s.seq ?? s.sessionSeconds ?? 0;
  const startedAt = s.startedAt ?? input.events[0]?.ts ?? new Date();
  const summary: PageViewSummary = {
    active_seconds: s.activeSeconds,
    idle_seconds: s.idleSeconds,
    session_seconds: s.sessionSeconds,
    interactions: s.interactions,
    first_interaction_seconds: s.firstInteractionSeconds,
    sections: s.sections,
    overlays: s.overlays,
    pages: s.pages,
    max_scroll_pct: s.maxScrollPct,
  };
  await db.query(
    `INSERT INTO session_pages (sid, pvid, seq, started_at, page, summary, site_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (sid, pvid) DO UPDATE SET
       seq = EXCLUDED.seq, summary = EXCLUDED.summary, page = COALESCE(EXCLUDED.page, session_pages.page), updated_at = NOW()
     WHERE EXCLUDED.seq >= session_pages.seq`,
    [input.sid, pvid, seq, startedAt.toISOString(), input.page, JSON.stringify(summary), siteId],
  );

  const { rows } = await db.query<PageViewRow>(`SELECT pvid, started_at, page, summary FROM session_pages WHERE sid = $1`, [input.sid]);
  const total = rollupPageViews(rows);
  await db.query(
    `UPDATE sessions SET
       ended_at = NOW(), updated_at = NOW(),
       active_seconds = $2, idle_seconds = $3, session_seconds = $4, interactions = $5,
       first_interaction_seconds = $6, sections = $7::jsonb, pages = $8::jsonb, max_scroll_pct = $9,
       overlays = NULL -- folded into sections by the rollup
     WHERE sid = $1`,
    [
      input.sid,
      total.active_seconds,
      total.idle_seconds,
      total.session_seconds,
      total.interactions,
      total.first_interaction_seconds,
      JSON.stringify(total.sections),
      JSON.stringify(total.pages),
      total.max_scroll_pct,
    ],
  );
}

/**
 * Insert or update the session. The composite foreign key (site_id, vid) refuses a session on
 * one site for a visitor of another; that only happens when two sites race to create the same
 * vid, and the loser's request is dropped like any other cross-site id.
 */
async function insertSession(db: Db, sql: string, params: unknown[]) {
  try {
    return (await db.query<{ is_bot: boolean; event_count: number; link_id: string | null; staff: boolean }>(sql, params)).rows;
  } catch (err) {
    if ((err as { code?: unknown }).code === '23503') return [];
    throw err;
  }
}

async function insertEvents(
  db: Db,
  siteId: string,
  input: CollectInput,
  already: number,
  cap: number,
  staff: boolean,
  netHash: string | null,
  dedupe: boolean,
) {
  const room = Math.max(0, cap - already);
  if (!room || !input.events.length) return;
  const events = dedupe ? input.events : input.events.slice(0, room);
  const values: unknown[] = [];
  const rows: string[] = [];
  for (const [ordinal, e] of events.entries()) {
    const i = values.length;
    rows.push(`($${i + 1}, $${i + 2}, $${i + 3}, $${i + 4}, $${i + 5}, $${i + 6}::jsonb, $${i + 7}, $${i + 8}, $${i + 9}, $${i + 10}${dedupe ? `, ${ordinal}` : ''})`);
    values.push(input.sid, input.vid, e.ts.toISOString(), e.type, e.seq, e.data ? JSON.stringify(e.data) : null, siteId, staff, input.page, netHash);
  }
  const columns = 'sid, vid, ts, type, seq, data, site_id, staff, page, net_hash';
  if (!dedupe) {
    await db.query(`INSERT INTO events (${columns}) VALUES ${rows.join(', ')}`, values);
    await db.query(`UPDATE sessions SET event_count = event_count + $2 WHERE sid = $1`, [input.sid, events.length]);
    return;
  }
  // The session upsert holds its row lock until the relay transaction commits. A retried batch
  // can compare against the original events even when the first response was lost by a proxy.
  await db.query(
    `WITH incoming (${columns}, ord) AS (VALUES ${rows.join(', ')}), inserted AS (
       INSERT INTO events (${columns})
       SELECT i.sid, i.vid, i.ts::timestamptz, i.type, i.seq::int, i.data, i.site_id, i.staff::boolean, i.page, i.net_hash
       FROM incoming i WHERE NOT EXISTS (
         SELECT 1 FROM events e WHERE e.sid = i.sid AND e.ts = i.ts::timestamptz AND e.type = i.type
           AND e.seq IS NOT DISTINCT FROM i.seq::int AND e.data IS NOT DISTINCT FROM i.data AND e.page IS NOT DISTINCT FROM i.page
       ) ORDER BY i.ord LIMIT $${values.length + 1}::int RETURNING 1
     ) UPDATE sessions SET event_count = event_count + (SELECT COUNT(*)::int FROM inserted) WHERE sid = $1`,
    [...values, room],
  );
}

async function ingestReplay(db: Db, site: Site, body: unknown, config: DossierConfig, policy: ReturnType<typeof nativePolicy>): Promise<number> {
  if (policy === 'none') return 204;
  const parsed = parseReplay(body);
  if (!parsed.ok) throw new HttpError(400, parsed.error);
  const { vid, sid, chunkSeq, events } = parsed.value;
  if (policy === 'link' && !await linkedSession(db, site, sid, vid)) return 204;
  if (!events.length) return 204;
  if (hasPathRules(site.settings.paths)) {
    const pages = events.flatMap((event) => {
      const item = record(event);
      return item?.type === 4 ? [record(item.data)?.href] : [];
    });
    const page = record(body)?.page;
    if (page != null) pages.push(page);
    if (!pages.length || !pages.every((value) => typeof value === 'string' && value && pathAllowed(site.settings.paths, value))) {
      return rejectPath('replay');
    }
  }
  // Postgres jsonb cannot store NUL characters.
  const encoded = JSON.stringify(events).replace(/(?<!\\)\\u0000/g, '');
  const bytes = Buffer.byteLength(encoded);

  const { rows } = await db.query<{ replay_bytes: number; is_bot: boolean | null }>(
    `UPDATE sessions SET replay_bytes = replay_bytes + $3::int, updated_at = NOW()
      WHERE sid = $1 AND vid = $2 AND site_id = $5 AND replay_bytes::bigint + $3::int <= $4::bigint
      RETURNING replay_bytes, is_bot`,
    [sid, vid, bytes, Math.floor(config.replayMaxBytesPerSession), site.id],
  );
  // Unknown session or over the per-session budget: tell the tracker to stop recording.
  if (!rows.length) return 429;
  if (rows[0]!.is_bot) return 204;
  await db.query(
    `INSERT INTO replay_events (sid, vid, chunk_seq, events, bytes, site_id) VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [sid, vid, chunkSeq, encoded, bytes, site.id],
  );
  return 204;
}
