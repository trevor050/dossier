import type { OutreachEvent } from '../../outreach/index.js';
import type { Db } from '../db.js';
import { splitAsn } from './score.js';

/**
 * Stored rows -> matcher events
 * -----------------------------
 * The matcher (`src/outreach`) consumes `OutreachEvent`s in the reference engine's field
 * format. This adapter reads one site's sessions, browser events and server events and
 * maps them, so the matcher runs unchanged on Dossier's data:
 *
 *   visit / pageview      -> k: 'view' (p: path; the first view of a session that came
 *                            through a link carries q: 'o=<link code>', the outreach token)
 *   not_found             -> k: 'nf'
 *   form_start/submit     -> k: 'form', e: 'start' | 'submit'
 *   chat                  -> k: 'chat', e: click/ready/open/start/vmsg (visitor message)/omsg
 *   click_link/_target    -> k: 'click', e: 'tel' | 'mail' | 'optout' (phone and email links, and
 *                            "no thanks" / "opt out" / "unsubscribe" buttons; other clicks are dropped)
 *   scan (browser)        -> k: 'scan', d: domain
 *   lookup (server)       -> k: 'lookup', d: scanned domain, org: scanned organization,
 *                            norg: visitor network organization (props.norg)
 *   conversion events     -> k: 'contact' (site setting `conversion_events`)
 *
 * Bots and team traffic never reach the matcher: bot and staff sessions and staff events
 * are left out here, so the matcher's own staff-network logic is not needed.
 */

/** Labels of opt-out buttons (`data-track` targets), e.g. on a sender check page. */
export const OPTOUT_RE = /no.?thanks|opt.?out|unsubscribe|remove me|not interested/i;
export const LOOKUP_EVENTS = ['lookup', 'scanner_lookup', 'domain_lookup', 'scan_lookup'];
export const DEFAULT_CONVERSION_EVENTS = ['contact', 'form_delivered', 'contact_submitted'];
const BROWSER_TYPES = ['visit', 'pageview', 'not_found', 'form_start', 'form_submit', 'chat', 'click_link', 'click_target', 'scan'];

export type SessionInfo = {
  sid: string;
  vid: string;
  /** The browser keeps no ids (cookieless): its visitor id is a daily hash, not a remembered browser. */
  cookieless: boolean;
  started: number;
  net: string | null;
  linkId: string | null;
  org: string | null;
  asn: number | null;
  city: string | null;
  region: string | null;
  country: string | null;
  engaged: number;
  device: string | null;
  landing: string | null;
  referrer: string | null;
};

export type AdapterOptions = {
  since: Date;
  conversionEvents?: readonly string[];
  /** Link parameter names to drop from landing queries (the token is re-added from the session's link). */
  linkParams?: readonly string[];
};

/** Extra fields the dashboard reads; the matcher ignores them. */
export type DossierEvent = OutreachEvent & { _t: number; l?: string | null };

type EventRow = {
  sid: string | null;
  ts: Date | string;
  type: string;
  source: string;
  page: string | null;
  net_hash: string | null;
  path: string | null;
  ev: string | null;
  frm: string | null;
  host: string | null;
  domain: string | null;
  norg: string | null;
  torg: string | null;
  label: string | null;
  outcome: string | null;
};

const ms = (t: Date | string) => (t instanceof Date ? t.getTime() : Date.parse(t));
const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');

function splitPath(raw: string | null | undefined, drop: ReadonlySet<string>): { p: string | null; q: string | null } {
  if (!raw) return { p: null, q: null };
  const i = raw.indexOf('?');
  const path = (i < 0 ? raw : raw.slice(0, i)).split('#')[0]!;
  if (i < 0) return { p: path || '/', q: null };
  const params = new URLSearchParams(raw.slice(i + 1).split('#')[0]);
  for (const k of [...params.keys()]) if (drop.has(k.toLowerCase())) params.delete(k);
  const q = params.toString();
  return { p: path || '/', q: q || null };
}

export async function loadSessions(db: Db, siteId: string, since: Date): Promise<Map<string, SessionInfo>> {
  const { rows } = await db.query<{
    sid: string; vid: string; cookieless: boolean; started_at: Date | string; net_hash: string | null; link_id: string | null; org: string | null; asn: string | null;
    city: string | null; region: string | null; country: string | null; active_seconds: number | null; device: string | null;
    page: string | null; referrer: string | null;
  }>(
    `SELECT s.sid, s.vid, s.cookieless, s.started_at, s.net_hash, s.link_id,
            COALESCE(s.net_org, s.ipinfo->>'org', s.geo->>'org') AS org,
            COALESCE(s.net_asn::text, s.ipinfo->>'asn', s.geo->>'asn') AS asn,
            s.geo->>'city' AS city, s.geo->>'region' AS region, s.geo->>'country' AS country,
            s.active_seconds, s.device->>'type' AS device, s.page, s.referrer
       FROM sessions s
      WHERE s.site_id = $1 AND s.started_at > $2::timestamptz AND COALESCE(s.is_bot, false) = false AND s.staff = false`,
    [siteId, since.toISOString()],
  );
  const out = new Map<string, SessionInfo>();
  for (const r of rows) {
    const { org, asn } = splitAsn(r.org, r.asn);
    out.set(r.sid, {
      sid: r.sid, vid: r.vid, cookieless: r.cookieless === true, started: ms(r.started_at), net: r.net_hash, linkId: r.link_id, org, asn, city: r.city, region: r.region,
      country: r.country, engaged: Number(r.active_seconds ?? 0), device: r.device, landing: r.page, referrer: r.referrer,
    });
  }
  return out;
}

/** Load a site's outreach-relevant events since `since`, oldest first, in the matcher's format. */
export async function loadOutreachEvents(
  db: Db,
  siteId: string,
  sessions: ReadonlyMap<string, SessionInfo>,
  opts: AdapterOptions,
): Promise<DossierEvent[]> {
  const conversions = new Set((opts.conversionEvents ?? DEFAULT_CONVERSION_EVENTS).map((n) => n.toLowerCase()));
  const lookups = new Set(LOOKUP_EVENTS);
  const drop = new Set(['o', 'to', ...(opts.linkParams ?? []).map((p) => p.toLowerCase())]);
  const types = [...new Set([...BROWSER_TYPES, ...conversions])];
  const { rows } = await db.query<EventRow>(
    `SELECT e.sid, e.ts, e.type, e.source, e.page, e.net_hash,
            e.data->>'path' AS path, e.data->>'event' AS ev, e.data->>'from' AS frm, e.data->>'host' AS host,
            COALESCE(e.data->>'domain', e.data->>'d') AS domain, COALESCE(e.data->>'norg', e.data->>'network_org') AS norg,
            e.data->>'org' AS torg, COALESCE(e.data->>'target', e.data->>'label') AS label, e.data->>'outcome' AS outcome
       FROM events e
      WHERE e.site_id = $1 AND e.ts > $2::timestamptz AND e.staff = false
        AND (e.source = 'server' OR e.type = ANY($3::text[]))
      ORDER BY e.ts, e.id`,
    [siteId, opts.since.toISOString(), types],
  );

  const out: DossierEvent[] = [];
  const tokenSent = new Set<string>();
  const viewed = new Set<string>();
  const base = (r: EventRow, s: SessionInfo | undefined): DossierEvent => {
    const t = ms(r.ts);
    return {
      // The request's own network hash when the collector stored one, else the session's.
      _t: t, ts: iso(t), s: s?.sid ?? null, n: r.net_hash ?? s?.net ?? null, org: s?.org ?? null, asn: s?.asn ?? null,
      city: s?.city ?? null, rg: s?.region ?? null, c: s?.country ?? null, bot: false,
    };
  };

  for (const r of rows) {
    let s: SessionInfo | undefined;
    if (r.sid) {
      s = sessions.get(r.sid);
      if (!s) continue; // bot or team session, or one that started before the window
    }
    const e = base(r, s);
    const type = r.type.toLowerCase();
    if (r.source === 'server') {
      if (lookups.has(type)) {
        Object.assign(e, { k: 'lookup', d: r.domain?.toLowerCase() ?? null, org: r.torg, norg: s?.org ?? r.norg, e: r.outcome, p: r.page });
      } else if (conversions.has(type)) {
        Object.assign(e, { k: 'contact', e: r.type, p: splitPath(r.page, drop).p });
      } else continue;
      out.push(e);
      continue;
    }
    if (!s) continue;
    switch (type) {
      case 'visit':
      case 'pageview': {
        const { p, q } = splitPath(r.path ?? r.page ?? s.landing, drop);
        e.k = 'view';
        e.p = p;
        let query = q;
        if (s.linkId && !tokenSent.has(s.sid)) {
          tokenSent.add(s.sid);
          query = query ? `o=${s.linkId}&${query}` : `o=${s.linkId}`;
        }
        e.q = query;
        viewed.add(s.sid);
        break;
      }
      case 'not_found':
        e.k = 'nf';
        e.p = splitPath(r.path ?? r.page, drop).p;
        break;
      case 'form_start':
      case 'form_submit':
        e.k = 'form';
        e.e = type === 'form_start' ? 'start' : 'submit';
        e.p = splitPath(r.page ?? r.path, drop).p;
        break;
      case 'chat': {
        const ev = r.ev ?? '';
        e.k = 'chat';
        e.e = ev === 'message' ? (r.frm === 'visitor' || !r.frm ? 'vmsg' : 'omsg') : ev;
        e.p = splitPath(r.page, drop).p;
        break;
      }
      case 'click_link':
      case 'click_target': {
        const host = (r.host ?? '').toLowerCase();
        const optout = OPTOUT_RE.test(r.label ?? '');
        if (host !== 'tel' && host !== 'mailto' && !optout) continue;
        e.k = 'click';
        e.e = host === 'tel' ? 'tel' : host === 'mailto' ? 'mail' : 'optout';
        e.l = r.label;
        e.p = splitPath(r.page, drop).p;
        break;
      }
      case 'scan':
        e.k = 'scan';
        e.e = r.ev ?? 'domain_searched';
        e.d = r.domain?.toLowerCase() ?? null;
        e.p = splitPath(r.page, drop).p;
        break;
      default:
        if (!conversions.has(type)) continue;
        e.k = 'contact';
        e.e = r.type;
        e.p = splitPath(r.page ?? r.path, drop).p;
    }
    out.push(e);
  }

  // A session whose page views were not recorded as events (older trackers) still has its landing page.
  for (const s of sessions.values()) {
    if (viewed.has(s.sid)) continue;
    const { p, q } = splitPath(s.landing, drop);
    if (!p) continue;
    const e: DossierEvent = {
      _t: s.started, ts: iso(s.started), k: 'view', p, q: s.linkId ? (q ? `o=${s.linkId}&${q}` : `o=${s.linkId}`) : q, s: s.sid,
      n: s.net, org: s.org, asn: s.asn, city: s.city, rg: s.region, c: s.country, bot: false,
    };
    out.push(e);
  }
  out.sort((a, b) => a._t - b._t);
  return out;
}
