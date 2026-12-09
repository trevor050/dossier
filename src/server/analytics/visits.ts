import type { Goal } from '../config.js';
import type { Db } from '../db.js';
import type { Dwell } from '../../protocol.js';
import { sessionScope } from '../scope.js';
import { attribute, normPath, ownHostMatcher, stripHost, type Attribution } from './channel.js';
import { dayKey, dayStart } from './range.js';
import { howSegment, whoSegment, type HowSegment, type WhoSegment } from './segments.js';

/**
 * Visit facts
 * -----------
 * The site-wide views are computed from one compact record per visit (session): where it
 * came from, its page sequence with per-page engaged time and scroll, its conversions and,
 * on request, other events placed on the page they happened on. Three indexed queries
 * build them (sessions by site and start, their page loads, their events); everything
 * else is arithmetic in `report.ts`.
 *
 * Page views: one per page load (session_pages) plus one per in-app navigation
 * (`pageview` events). Engaged time and scroll belong to a page load, so they are
 * attributed to a page view only when the load showed a single page.
 */

export type PageView = {
  path: string;
  ts: number;
  /** Engaged seconds for this page view (null when the load showed several pages or never reported). */
  active: number | null;
  scroll: number | null;
  sections: Dwell[] | null;
};

/** `view` is the index of the page view the event happened on. */
export type VisitEvent = { ts: number; type: string; page: string; view: number; data: Record<string, unknown> | null; server: boolean };

export type Click = { ts: number; page: string; label: string; target: string; type: 'phone' | 'email' | 'outbound' | 'link' | 'button' };

export type Visit = {
  sid: string;
  vid: string;
  start: number;
  last: number;
  host: string | null;
  landing: string;
  landingRaw: string | null;
  referrer: string | null;
  attribution: Attribution;
  device: { type: string; browser: string; os: string; width: number | null };
  geo: { country: string | null; region: string | null; city: string | null };
  org: string | null;
  asn: number | null;
  isBot: boolean;
  staff: boolean;
  views: PageView[];
  /** Engaged seconds over the whole visit; null when no page load reported timing. */
  engaged: number | null;
  /** Conversion type -> first time and page. Types: goal names, `tel`, `mailto`. */
  conversions: Map<string, { ts: number; page: string }>;
  events: VisitEvent[];
  clicks: Click[];
  name: string | null;
  linkLabel: string | null;
  who: WhoSegment;
  how: HowSegment;
  /** The visitor (or, for cookieless visits, a named organization's network) was seen on an earlier day. */
  returning: boolean;
  /** Pointer or key interactions reported by the tracker, plus clicks and form events. */
  interactions: number;
  tier: Tier;
  /** Why the visit got its tier, in words. */
  tierReason: string;
};

/**
 * Quality tiers, first match wins. "Likely humans" (the default everywhere) are the last
 * four: a visit only drops out for positive evidence it is automated or empty.
 */
export type Tier = 'bot' | 'datacenter' | 'foreign' | 'no-signal' | 'bounced' | 'light' | 'engaged' | 'converted';
export const HUMAN_TIERS: ReadonlySet<Tier> = new Set(['bounced', 'light', 'engaged', 'converted']);
export const TIER_LABELS: Record<Tier, string> = {
  bot: 'Bot',
  datacenter: 'Hosting network, no interaction',
  foreign: 'Outside home countries, no interaction',
  'no-signal': 'No signal',
  bounced: 'Bounced in under 3 s',
  light: 'Light',
  engaged: 'Engaged',
  converted: 'Converted',
};

export function tierOf(v: Pick<Visit, 'isBot' | 'conversions' | 'who' | 'interactions' | 'geo' | 'engaged' | 'views'>, homeCountries: string[]): [Tier, string] {
  const interacted = v.interactions > 0;
  if (v.isBot) return ['bot', 'flagged as automated (user agent, headless browser or behavior)'];
  if (v.conversions.size) return ['converted', 'reached a goal or clicked a phone or email link'];
  if (v.who === 'hosting' && !interacted) return ['datacenter', 'came from a hosting or VPN network and never clicked or typed'];
  if (homeCountries.length && v.geo.country && !homeCountries.includes(v.geo.country.toUpperCase()) && !interacted) {
    return ['foreign', `came from ${v.geo.country}, outside the site's home countries, and never clicked or typed`];
  }
  if (v.engaged == null && !interacted && v.views.length <= 1) return ['no-signal', 'reported no time on page and no interaction'];
  if (v.views.length <= 1 && (v.engaged ?? 0) < 3) return ['bounced', 'one page, under 3 seconds'];
  if ((v.engaged ?? 0) >= 10 || v.views.length >= 2) return ['engaged', (v.engaged ?? 0) >= 10 ? '10 seconds or more of engaged time' : 'two or more pages'];
  return ['light', 'one page, 3 to 10 seconds'];
}

export type VisitQuery = {
  siteId: string;
  from: Date;
  to: Date;
  includeBots: boolean;
  includeStaff: boolean;
  host: string | null;
  goals: Goal[];
  ownHosts: string[];
  /** Extra event types to attach to each visit (with their page). */
  eventTypes?: string[];
  clicks?: boolean;
  /** Time zone for "seen on an earlier day". Default UTC. */
  tz?: string;
  /** ISO country codes for the "outside home countries" tier (empty = no such tier). */
  homeCountries?: string[];
  /** Session cap (tests); default MAX_SESSIONS. */
  maxSessions?: number;
};

export const CONTACT_CONVERSIONS = { tel: 'Phone clicks', mailto: 'Email clicks' } as const;

/** Sessions per request. Beyond it the response says `truncated` and the dashboard shows it. */
const MAX_SESSIONS = 100_000;

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

function screenWidth(screen: unknown): number | null {
  const m = typeof screen === 'string' ? /^(\d{2,5})x\d{2,5}$/.exec(screen) : null;
  return m ? Number(m[1]) : null;
}

export function clickOf(data: Record<string, unknown> | null, isOwn: (h: string) => boolean): Omit<Click, 'ts' | 'page'> {
  const host = str(data?.host);
  const path = str(data?.path) ?? '';
  const named = str(data?.target);
  let type: Click['type'];
  let target: string;
  if (host === 'tel') {
    type = 'phone';
    target = `tel:${path.replace(/[^\d+]/g, '')}`;
  } else if (host === 'mailto') {
    type = 'email';
    target = `mailto:${safeDecode(path).toLowerCase()}`;
  } else if (host) {
    type = isOwn(host) ? 'link' : 'outbound';
    target = type === 'link' ? normPath(path) : `${stripHost(host)}${path === '/' ? '' : path}`.slice(0, 120);
  } else {
    type = 'button';
    target = '(button)';
  }
  // data-track name first, then the visible label the tracker reads (since 0.4), then the destination.
  const text = str(data?.label);
  return { type, target, label: (named ?? text ?? (type === 'link' ? target : type === 'button' ? '(unnamed)' : target)).slice(0, 80) };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Index of the page view showing at `ts` (the last one that started at or before it). */
/**
 * The page view an event happened on. Browser events carry the page they were sent from
 * (since 0.4 the tracker sends the outgoing page's events with that page when the visitor
 * navigates in-app), so the latest view of that page at or before the event wins. Without
 * a page, the view that started at or before the event (no tolerance: a click that causes
 * a navigation belongs to the page it was on).
 */
export function viewAt(views: PageView[], ts: number, page?: string | null): number {
  if (page) {
    let match = -1;
    for (let j = 0; j < views.length; j++) if (views[j]!.path === page && (views[j]!.ts <= ts || match < 0)) match = j;
    if (match >= 0) return match;
  }
  let i = 0;
  for (let j = 0; j < views.length; j++) if (views[j]!.ts <= ts) i = j;
  return i;
}

export async function loadVisits(db: Db, q: VisitQuery): Promise<{ visits: Visit[]; truncated: boolean }> {
  const scope = sessionScope({ siteId: q.siteId, from: q.from, to: q.to, includeBots: q.includeBots, includeStaff: q.includeStaff }, 's');
  const hostParam = scope.params.length + 1;
  const where = `${scope.where} AND ($${hostParam}::text IS NULL OR s.host = $${hostParam}::text)`;
  const params = [...scope.params, q.host];
  const isOwn = ownHostMatcher(q.ownHosts);

  const { rows: sessions } = await db.query<Record<string, unknown>>(
    `SELECT s.sid, s.vid, s.started_at, s.updated_at, s.page, s.referrer, s.device, s.geo, s.ipinfo, s.net_org, s.net_asn,
            s.host, COALESCE(s.is_bot, false) AS is_bot, s.staff, l.label AS link_label,
            CASE WHEN v.cookieless THEN v.label ELSE COALESCE(v.label, v.display_name) END AS name
       FROM sessions s
       LEFT JOIN links l ON l.id = s.link_id
       LEFT JOIN visitors v ON v.vid = s.vid
      WHERE ${where}
      ORDER BY s.started_at
      LIMIT ${(q.maxSessions ?? MAX_SESSIONS) + 1}`,
    params,
  );
  const cap = q.maxSessions ?? MAX_SESSIONS;
  const truncated = sessions.length > cap;
  if (truncated) sessions.length = cap;
  if (!sessions.length) return { visits: [], truncated };

  // Child facts are read for the selected sessions only, in batches, and bounded by the
  // window's end: a comparison period ending at noon must not see clicks made at 12:02.
  // Page-load summaries are cumulative, so a load that started before the end keeps the
  // timing it eventually reported (documented for the prior-period comparison).
  const sids = sessions.map((r) => String(r.sid));
  const goalNames = q.goals.map((g) => g.name);
  const extra = [...new Set([...(q.eventTypes ?? []), ...(q.clicks ? ['click_target', 'click_link'] : [])])];
  const types = ['pageview', ...goalNames, ...extra];
  const loads: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  const BATCH = 2000;
  for (let i = 0; i < sids.length; i += BATCH) {
    const batch = sids.slice(i, i + BATCH);
    const l = await db.query<Record<string, unknown>>(
      `SELECT sp.sid, sp.pvid, sp.started_at, sp.page,
              sp.summary->'active_seconds' AS active, sp.summary->'max_scroll_pct' AS scroll, sp.summary->'sections' AS sections,
              sp.summary->'interactions' AS interactions
         FROM session_pages sp
        WHERE sp.sid = ANY($1::text[]) AND sp.started_at <= $2::timestamptz
        ORDER BY sp.sid, sp.started_at`,
      [batch, q.to.toISOString()],
    );
    loads.push(...l.rows);
    // Clicks and form starts are always read: they are evidence of a person for the quality tier.
    const e = await db.query<Record<string, unknown>>(
      `SELECT e.sid, e.ts, e.type, e.data, e.page, e.source
         FROM events e
        WHERE e.sid = ANY($1::text[]) AND e.ts <= $2::timestamptz
          AND ($3::boolean OR e.staff = false)
          AND (e.type = ANY($4::text[]) OR e.type IN ('click_link', 'click_target', 'form_start', 'form_submit'))
        ORDER BY e.ts`,
      [batch, q.to.toISOString(), q.includeStaff, types],
    );
    events.push(...e.rows);
  }

  const loadsBySid = new Map<string, Record<string, unknown>[]>();
  for (const r of loads) {
    const list = loadsBySid.get(String(r.sid));
    if (list) list.push(r);
    else loadsBySid.set(String(r.sid), [r]);
  }
  const eventsBySid = new Map<string, Record<string, unknown>[]>();
  for (const r of events) {
    const list = eventsBySid.get(String(r.sid));
    if (list) list.push(r);
    else eventsBySid.set(String(r.sid), [r]);
  }

  const visits: Visit[] = [];
  const goalSet = new Set(goalNames);
  const extraSet = new Set(extra);
  for (const s of sessions) {
    const sid = String(s.sid);
    const start = ms(s.started_at);
    const device = (s.device ?? {}) as Record<string, unknown>;
    const geo = (s.geo ?? {}) as Record<string, unknown>;
    const ipinfo = (s.ipinfo ?? {}) as Record<string, unknown>;
    const sLoads = loadsBySid.get(sid) ?? [];
    const sEvents = eventsBySid.get(sid) ?? [];

    // Page timeline: page loads plus in-app navigations, in time order.
    type Entry = { ts: number; path: string; load: Record<string, unknown> | null };
    const entries: Entry[] = sLoads.map((l) => ({ ts: ms(l.started_at), path: normPath(str(l.page) ?? str(s.page)), load: l }));
    const loadIds = new Set(sLoads.map((l) => String(l.pvid)));
    for (const e of sEvents) {
      if (e.type !== 'pageview') continue;
      const d = (e.data ?? {}) as Record<string, unknown>;
      // Since 0.4 an in-app navigation starts its own page view; its summary row stands for it.
      if (typeof d.pvid === 'string' && loadIds.has(d.pvid)) continue;
      entries.push({ ts: ms(e.ts), path: normPath(str(d.path) ?? str(e.page)), load: null });
    }
    if (!entries.length) entries.push({ ts: start, path: normPath(str(s.page)), load: null });
    entries.sort((a, b) => a.ts - b.ts || (a.load ? -1 : 1));
    // How many pages each load showed decides whether its timing belongs to one page.
    const pagesPerLoad = new Map<Record<string, unknown>, number>();
    let current: Record<string, unknown> | null = null;
    const views: PageView[] = [];
    const owners: Array<Record<string, unknown> | null> = [];
    for (const e of entries) {
      if (e.load) current = e.load;
      const prev = views[views.length - 1];
      if (prev && prev.path === e.path && (!e.load || owners[owners.length - 1] === e.load || !owners[owners.length - 1])) {
        // The same page again (a stripped query string, a duplicate report): one view.
        if (e.load && !owners[owners.length - 1]) {
          owners[owners.length - 1] = e.load;
          pagesPerLoad.set(e.load, (pagesPerLoad.get(e.load) ?? 0) + 1);
        }
        continue;
      }
      views.push({ path: e.path, ts: e.ts, active: null, scroll: null, sections: null });
      owners.push(e.load ?? current);
      if (current) pagesPerLoad.set(current, (pagesPerLoad.get(current) ?? 0) + 1);
    }
    let engaged: number | null = null;
    let interactions = 0;
    for (const l of sLoads) {
      const a = num(l.active);
      if (a != null) engaged = (engaged ?? 0) + a;
      interactions += num(l.interactions) ?? 0;
    }
    interactions += sEvents.filter((e) => e.type === 'click_target' || e.type === 'click_link' || String(e.type).startsWith('form_')).length;
    views.forEach((v, i) => {
      const l = owners[i];
      if (!l || pagesPerLoad.get(l) !== 1) return;
      v.active = num(l.active);
      v.scroll = num(l.scroll);
      v.sections = Array.isArray(l.sections) ? (l.sections as Dwell[]) : null;
    });

    const viewOf = (e: Record<string, unknown>): number => viewAt(views, ms(e.ts), str(e.page) ? normPath(str(e.page)) : null);
    const pageOf = (e: Record<string, unknown>): string => {
      if (e.source === 'server' && str(e.page)) return normPath(str(e.page));
      return views[viewOf(e)]?.path ?? normPath(str(s.page));
    };
    const conversions = new Map<string, { ts: number; page: string }>();
    const visitEvents: VisitEvent[] = [];
    const clicks: Click[] = [];
    for (const e of sEvents) {
      const type = String(e.type);
      if (type === 'pageview') continue;
      const ts = ms(e.ts);
      const data = (e.data ?? null) as Record<string, unknown> | null;
      if (goalSet.has(type) && !conversions.has(type)) conversions.set(type, { ts, page: pageOf(e) });
      if (type === 'click_link' || type === 'click_target') {
        const host = str(data?.host);
        if ((host === 'tel' || host === 'mailto') && !conversions.has(host)) conversions.set(host, { ts, page: pageOf(e) });
        if (q.clicks || extraSet.has(type)) clicks.push({ ts, page: pageOf(e), ...clickOf(data, isOwn) });
        continue;
      }
      if (extraSet.has(type)) visitEvents.push({ ts, type, page: pageOf(e), view: viewOf(e), data, server: e.source === 'server' });
    }

    visits.push({
      sid,
      vid: String(s.vid),
      start,
      last: ms(s.updated_at),
      host: str(s.host),
      landing: views[0]?.path ?? normPath(str(s.page)),
      landingRaw: str(s.page),
      referrer: str(s.referrer),
      attribution: attribute({ page: str(s.page), referrer: str(s.referrer), linkLabel: str(s.link_label), isOwnHost: isOwn }),
      device: {
        type: str(device.type) ?? 'unknown',
        browser: str(device.browser) ?? 'Other',
        os: str(device.os) ?? 'Other',
        width: screenWidth(device.screen),
      },
      geo: { country: str(geo.country), region: str(geo.region), city: str(geo.city) },
      org: str(s.net_org) ?? str(ipinfo.org),
      asn: num(s.net_asn),
      isBot: s.is_bot === true,
      staff: s.staff === true,
      views,
      engaged,
      conversions,
      events: visitEvents,
      clicks,
      name: str(s.name),
      linkLabel: str(s.link_label),
      who: whoSegment(str(s.net_org) ?? str(ipinfo.org)),
      how: 'direct',
      returning: false,
      interactions,
      tier: 'light',
      tierReason: '',
    });
  }
  const home = (q.homeCountries ?? []).map((c) => c.toUpperCase());
  for (const v of visits) {
    v.how = howSegment(v.attribution.channel);
    [v.tier, v.tierReason] = tierOf(v, home);
  }
  await markReturning(db, q.siteId, visits, q.tz ?? 'UTC', q.includeStaff);
  return { visits, truncated };
}

const NAMED_ORG: ReadonlySet<WhoSegment> = new Set(['k12', 'gov', 'higher-ed', 'business']);

/**
 * Returning = seen on an earlier day in eligible human history: bots never establish a
 * prior visit, and team traffic only does when team traffic is included.
 */
async function markReturning(db: Db, siteId: string, visits: Visit[], tz: string, includeStaff: boolean): Promise<void> {
  if (!visits.length) return;
  const vids = [...new Set(visits.map((v) => v.vid))];
  const orgs = [...new Set(visits.filter((v) => v.org && NAMED_ORG.has(v.who)).map((v) => v.org!))];
  const firstVid = new Map<string, number>();
  const firstOrg = new Map<string, number>();
  for (let i = 0; i < vids.length; i += 5000) {
    const { rows } = await db.query<{ vid: string; first: Date | string }>(
      `SELECT vid, MIN(started_at) AS first FROM sessions
        WHERE site_id = $1 AND vid = ANY($2::text[]) AND NOT COALESCE(is_bot, false) AND ($3::boolean OR staff = false)
        GROUP BY vid`,
      [siteId, vids.slice(i, i + 5000), includeStaff],
    );
    for (const r of rows) firstVid.set(r.vid, ms(r.first));
  }
  if (orgs.length) {
    const { rows } = await db.query<{ net_org: string; first: Date | string }>(
      `SELECT net_org, MIN(started_at) AS first FROM sessions
        WHERE site_id = $1 AND net_org = ANY($2::text[]) AND NOT COALESCE(is_bot, false) AND ($3::boolean OR staff = false)
        GROUP BY net_org`,
      [siteId, orgs, includeStaff],
    );
    for (const r of rows) firstOrg.set(r.net_org, ms(r.first));
  }
  const dayStarts = new Map<string, number>();
  for (const v of visits) {
    const key = dayKey(v.start, tz);
    let start = dayStarts.get(key);
    if (start === undefined) {
      start = dayStart(key, tz).getTime();
      dayStarts.set(key, start);
    }
    const fv = firstVid.get(v.vid);
    const fo = v.org && NAMED_ORG.has(v.who) ? firstOrg.get(v.org) : undefined;
    v.returning = (fv !== undefined && fv < start) || (fo !== undefined && fo < start);
  }
}

/** Server events with a goal name that matched no visit (e.g. a contact form the backend accepted). */
export async function unattachedGoals(db: Db, q: Pick<VisitQuery, 'siteId' | 'from' | 'to' | 'includeStaff' | 'goals'>) {
  if (!q.goals.length) return new Map<string, number>();
  const { rows } = await db.query<{ type: string; n: number }>(
    `SELECT type, COUNT(*)::int AS n FROM events
      WHERE site_id = $1 AND sid IS NULL AND ts > $2::timestamptz AND ts <= $3::timestamptz
        AND ($4::boolean OR staff = false) AND type = ANY($5::text[])
      GROUP BY type`,
    [q.siteId, q.from.toISOString(), q.to.toISOString(), q.includeStaff, q.goals.map((g) => g.name)],
  );
  return new Map(rows.map((r) => [r.type, Number(r.n)]));
}

/** When the site's data starts (first session), for "all" ranges and comparison gating. */
export async function firstSessionAt(db: Db, siteId: string): Promise<Date | null> {
  const { rows } = await db.query<{ first: Date | string | null }>(`SELECT MIN(started_at) AS first FROM sessions WHERE site_id = $1`, [siteId]);
  const v = rows[0]?.first;
  return v ? new Date(v instanceof Date ? v : String(v)) : null;
}

/** When each event type was first recorded on the site ("tracking since"). */
export async function trackingSince(db: Db, siteId: string, types: string[]): Promise<Record<string, string | null>> {
  if (!types.length) return {};
  const out: Record<string, string | null> = Object.fromEntries(types.map((t) => [t, null]));
  for (const t of types) {
    const { rows } = await db.query<{ first: Date | string | null }>(`SELECT MIN(ts) AS first FROM events WHERE site_id = $1 AND type = $2`, [siteId, t]);
    const v = rows[0]?.first;
    out[t] = v ? new Date(v instanceof Date ? v : String(v)).toISOString() : null;
  }
  return out;
}

