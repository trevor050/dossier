import type { DossierConfig } from './config.js';
import { scrubErrorData } from '../error-scrub.js';
import type { Db } from './db.js';
import { HttpError, json, logError, normalizeIp, readJson, text, type RequestContext } from './http.js';
import { joinSession, type JoinRule } from './join.js';
import { assertSchemaReady, SchemaNotReadyError } from './migrations.js';
import { isTeamNetwork, networkHashesBetween, networkHashOn } from './network.js';
import { lookupNetwork } from './asn.js';
import { countPathRejection, pathAllowed } from './paths.js';
import { hasNetworkAddress } from './relay-payload.js';
import { RateLimiter } from './security.js';
import { siteForServerKey, type Site } from './sites.js';
import { cleanString, type Result } from './validate.js';

/**
 * Server-side ingest: `POST <collector>?kind=server` with `Authorization: Bearer <server key>`.
 *
 *   { "events": [{ "name": "form_delivered", "ts"?: ISO, "sid"?: string, "vid"?: string,
 *                  "page"?: "/contact", "props"?: {...}, "ua"?: string, "ip"?: string, "staff"?: bool }] }
 *
 * The key decides the site. `ip` and `ua` are used in memory only: the IP for the
 * daily network hash (join + team detection), never stored. An event with a known `sid`
 * of the same site is attached to it; otherwise `joinSession` may attach it to one
 * session; otherwise it is stored with no session.
 */

export const SERVER_LIMITS = {
  bodyBytes: 256 * 1024,
  events: 100,
  propsBytes: 4096,
  /** Backends may send a little late; older events are refused. */
  maxAgeDays: 7,
} as const;

/** An event with an explicit sid may be dated this much before its session's start (backend vs browser clocks). */
export const SID_SKEW_MS = 30_000;

const NAME_RE = /^[A-Za-z][A-Za-z0-9_:.-]{0,63}$/;
const ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

export type ServerEventInput = {
  name: string;
  ts: Date;
  sid: string | null;
  vid: string | null;
  page: string | null;
  props: Record<string, unknown> | null;
  ip: string | null;
  staff: boolean;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseServerEvents(body: unknown, now = Date.now()): Result<ServerEventInput[]> {
  if (!isObject(body) || !Array.isArray(body.events)) return { ok: false, error: 'body must be {"events": [...]}' };
  if (body.events.length > SERVER_LIMITS.events) return { ok: false, error: `at most ${SERVER_LIMITS.events} events per request` };
  const out: ServerEventInput[] = [];
  for (const [i, e] of body.events.entries()) {
    const bad = (why: string): Result<ServerEventInput[]> => ({ ok: false, error: `events[${i}]: ${why}` });
    if (!isObject(e)) return bad('must be an object');
    if (typeof e.name !== 'string' || !NAME_RE.test(e.name)) return bad('name must match [A-Za-z][A-Za-z0-9_:.-]{0,63}');
    let ts = new Date(now);
    if (e.ts != null) {
      const t = typeof e.ts === 'string' || typeof e.ts === 'number' ? new Date(e.ts).getTime() : NaN;
      if (!Number.isFinite(t)) return bad('ts must be an ISO 8601 date');
      if (t < now - SERVER_LIMITS.maxAgeDays * 86_400_000 || t > now + 300_000) return bad(`ts must be within the last ${SERVER_LIMITS.maxAgeDays} days`);
      ts = new Date(t);
    }
    for (const k of ['sid', 'vid'] as const) {
      if (e[k] != null && !(typeof e[k] === 'string' && ID_RE.test(e[k]))) return bad(`${k} must match [A-Za-z0-9_-]{6,128}`);
    }
    let props: Record<string, unknown> | null = null;
    if (e.props != null) {
      if (!isObject(e.props)) return bad('props must be an object');
      const encoded = JSON.stringify(e.props);
      if (encoded.length > SERVER_LIMITS.propsBytes) return bad(`props must be at most ${SERVER_LIMITS.propsBytes} bytes of JSON`);
      props = JSON.parse(encoded.replace(/\\u0000/g, '')) as Record<string, unknown>;
      if (e.name === 'js_error') props = scrubErrorData(props);
    }
    let ip: string | null = null;
    if (e.ip != null) {
      ip = typeof e.ip === 'string' ? normalizeIp(e.ip) : null;
      if (!ip) return bad('ip must be an IPv4 or IPv6 address');
    }
    const rawPage = cleanString(e.page, 500);
    let page: string | null = null;
    if (rawPage) {
      if (rawPage.startsWith('/')) page = rawPage;
      else {
        try {
          const u = new URL(rawPage);
          page = (u.pathname + u.search).slice(0, 500);
        } catch {
          return bad('page must be a path or URL');
        }
      }
    }
    out.push({
      name: e.name,
      ts,
      sid: (e.sid as string | undefined) ?? null,
      vid: (e.vid as string | undefined) ?? null,
      page,
      props,
      ip,
      staff: e.staff === true,
    });
  }
  return { ok: true, value: out };
}

export type StoredServerEvent = { id: number; sid: string | null; joined: JoinRule | 'sid' | null; staff: boolean };

/** Store one site's validated server events. Exported for importers and tests. */
export async function storeServerEvents(db: Db, site: Site, events: ServerEventInput[]): Promise<StoredServerEvent[]> {
  const out: StoredServerEvent[] = [];
  for (const e of events) {
    let sid: string | null = null;
    let vid: string | null = null;
    let joined: StoredServerEvent['joined'] = null;
    let sessionStaff = false;

    // The event's own-day hash. With an IP whose day's salt is gone, no network can be compared,
    // and joining on page and time alone would ignore what the caller told us: leave it unattached.
    const ownHash = e.ip ? await networkHashOn(db, e.ip, e.ts) : null;
    const networkUnknown = Boolean(e.ip) && !ownHash;

    if (e.sid) {
      const { rows } = await db.query<{ sid: string; vid: string; staff: boolean; started_at: Date | string }>(
        `SELECT sid, vid, staff, started_at FROM sessions WHERE sid = $1 AND site_id = $2`,
        [e.sid, site.id],
      );
      const row = rows[0];
      // Never attach to a session that started after the event (beyond a small clock-skew allowance).
      if (row && e.ts.getTime() >= new Date(row.started_at).getTime() - SID_SKEW_MS) {
        [sid, vid, joined, sessionStaff] = [row.sid, row.vid, 'sid', row.staff];
      }
    }
    if (!sid && !networkUnknown) {
      const netHashes = e.ip ? await networkHashesBetween(db, e.ip, new Date(e.ts.getTime() - 30 * 60_000), e.ts) : [];
      const vidOk = e.vid
        ? (await db.query(`SELECT 1 FROM visitors WHERE vid = $1 AND site_id = $2`, [e.vid, site.id])).rows.length > 0
        : false;
      const match = await joinSession(db, { siteId: site.id, ts: e.ts, page: e.page, netHashes, vid: vidOk ? e.vid : null });
      if (match) {
        [sid, vid, joined] = [match.sid, match.vid, match.rule];
        sessionStaff = (await db.query<{ staff: boolean }>(`SELECT staff FROM sessions WHERE sid = $1`, [sid])).rows[0]?.staff === true;
      } else if (vidOk) vid = e.vid;
    }
    // Team status is the event's own: its flag, a team site, or its network being team on its day.
    // Without an IP, an attached event inherits its session's flag.
    const staff = e.staff || site.settings.team === true || (await isTeamNetwork(db, ownHash)) || (!e.ip && sessionStaff);

    // Network owner of the request the backend saw (local ASN table); the IP itself is never stored.
    const network = e.ip ? lookupNetwork(e.ip) : undefined;
    const { rows } = await db.query<{ id: string | number }>(
      `INSERT INTO events (sid, vid, ts, type, seq, data, site_id, staff, page, net_hash, source, joined_by, net_org, net_asn)
       VALUES ($1, $2, $3, $4, NULL, $5::jsonb, $6, $7, $8, $9, 'server', $10, $11, $12::int)
       RETURNING id`,
      [sid, vid, e.ts.toISOString(), e.name, e.props ? JSON.stringify(e.props) : null, site.id, staff, e.page, ownHash, joined, network?.org ?? null, network?.asn ?? null],
    );
    if (sid) await db.query(`UPDATE sessions SET event_count = event_count + 1 WHERE sid = $1`, [sid]);
    out.push({ id: Number(rows[0]!.id), sid, joined, staff });
  }
  return out;
}

const limiter = new RateLimiter(1200, 60_000);

export async function ingestServerEvents(req: Request, db: Db | null, _config: DossierConfig, _ctx?: RequestContext): Promise<Response> {
  if (req.method !== 'POST') return text('Method not allowed', 405, { allow: 'POST' });
  const auth = req.headers.get('authorization') ?? '';
  const key = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
  if (!key) return json({ error: 'missing server key' }, { status: 401 });
  if (!db) return json({ error: 'no_database' }, { status: 503 });
  try {
    await assertSchemaReady(db);
    const site = await siteForServerKey(db, key);
    if (!site) return json({ error: 'invalid server key' }, { status: 401 });
    const named = new URL(req.url, 'http://localhost').searchParams.get('site');
    if (named && named !== site.id) return json({ error: 'key does not belong to this site' }, { status: 403 });
    if (!limiter.take(site.id)) return json({ error: 'too many requests' }, { status: 429 });
    const parsed = parseServerEvents(await readJson(req, SERVER_LIMITS.bodyBytes));
    if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
    if (site.settings.ingest === 'relay' && parsed.value.some((event) => event.ip || hasNetworkAddress(JSON.stringify(event)))) {
      return json({ error: 'relay server events must omit IPs' }, { status: 403 });
    }
    const events = parsed.value.filter((event) => {
      if (!event.page || pathAllowed(site.settings.paths, event.page)) return true;
      countPathRejection('server');
      return false;
    });
    const stored = await storeServerEvents(db, site, events);
    const rejected = parsed.value.length - events.length;
    return json({ ok: true, site: site.id, events: stored, ...(rejected ? { rejected } : {}) });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
    if (err instanceof SchemaNotReadyError) return json({ error: 'schema', message: err.message }, { status: 503 });
    logError('collect:server', err);
    return json({ error: 'internal_error' }, { status: 500 });
  }
}

