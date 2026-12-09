import type { Db } from '../server/db.js';
import { makeDisplayName } from '../server/names.js';
import { parseUserAgent } from '../server/ua.js';

/**
 * Writes synthetic visits straight into the tables the collector fills, for the demo seed
 * and the analytics tests. Shapes match what the collector stores: one `session_pages` row
 * per page load (summary JSON), `pageview` events for in-app navigations, and events with
 * the request page.
 */

export type SyntheticPage = {
  path: string;
  /** Seconds after the visit started. */
  at: number;
  active?: number;
  scroll?: number;
  sections?: Array<[key: string, seconds: number, label?: string]>;
  /** In-app navigation (a `pageview` event inside the previous page load) instead of a new load. */
  spa?: boolean;
};

export type SyntheticVisit = {
  sid: string;
  vid: string;
  start: Date;
  host?: string | null;
  /** Landing URL path with query, e.g. `/pricing?utm_source=newsletter`. Defaults to the first page. */
  landing?: string;
  referrer?: string | null;
  ua?: string;
  screen?: string;
  geo?: { city?: string | null; region?: string | null; country?: string | null; lat?: number | null; lon?: number | null } | null;
  org?: string | null;
  asn?: number | null;
  isBot?: boolean;
  botReasons?: string;
  staff?: boolean;
  cookieless?: boolean;
  linkId?: string | null;
  pages: SyntheticPage[];
  events?: Array<{ at: number; type: string; data?: Record<string, unknown>; page?: string; server?: boolean }>;
  /**
   * Trackers since 0.4 start a page view per in-app navigation: every `spa` page gets its own
   * summary row and its `pageview` event names it. Off = the 0.3 shape (one summary per load).
   */
  spaViews?: boolean;
};

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function writeVisit(db: Db, siteId: string, v: SyntheticVisit): Promise<void> {
  const t = (sec: number) => new Date(v.start.getTime() + sec * 1000).toISOString();
  const ua = v.ua ?? DEFAULT_UA;
  const device = { ...parseUserAgent(ua), screen: v.screen ?? (/(iphone|android)/i.test(ua) ? '390x844' : '1512x982'), tz: 'America/New_York', lang: 'en-US' };
  const first = v.pages[0];
  const landing = v.landing ?? first?.path ?? '/';
  const lastAt = Math.max(0, ...v.pages.map((p) => p.at + (p.active ?? 0)), ...(v.events ?? []).map((e) => e.at));

  await db.query(
    `INSERT INTO visitors (vid, display_name, first_user_agent, last_user_agent, first_referrer, last_referrer, cookieless, site_id, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $3, $4, $4, $5, $6, $7, $8)
     ON CONFLICT (vid) DO UPDATE SET last_seen_at = GREATEST(visitors.last_seen_at, EXCLUDED.last_seen_at)`,
    [v.vid, makeDisplayName(v.vid), ua, v.referrer ?? null, v.cookieless === true, siteId, t(0), t(lastAt)],
  );
  await db.query(
    `INSERT INTO sessions (sid, vid, started_at, updated_at, user_agent, referrer, page, is_mobile, geo, device, bot_score, bot_reasons, is_bot,
                           cookieless, site_id, staff, host, net_org, net_asn, link_id, active_seconds, pages, event_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19::int, $20, $21, $22::jsonb, $23)`,
    [
      v.sid,
      v.vid,
      t(0),
      t(lastAt),
      ua,
      v.referrer ?? null,
      landing,
      device.type !== 'desktop',
      v.geo ? JSON.stringify(v.geo) : null,
      JSON.stringify(device),
      v.isBot ? 90 : 0,
      v.isBot ? (v.botReasons ?? 'bot user agent') : '',
      v.isBot === true,
      v.cookieless === true,
      siteId,
      v.staff === true,
      v.host ?? null,
      v.org ?? null,
      v.asn ?? null,
      v.linkId ?? null,
      v.pages.reduce((n, p) => n + (p.active ?? 0), 0),
      JSON.stringify([...new Set(v.pages.map((p) => p.path))]),
      (v.events ?? []).length,
    ],
  );

  // A page load owns itself and the in-app navigations after it; its summary covers them all.
  for (let i = 0; i < v.pages.length; i++) {
    const p = v.pages[i]!;
    if (i > 0 && p.spa && !v.spaViews) continue;
    const owned = [p];
    if (!v.spaViews) for (let j = i + 1; j < v.pages.length && v.pages[j]!.spa; j++) owned.push(v.pages[j]!);
    const summary: Record<string, unknown> = {
      session_seconds: Math.round(owned.reduce((n, x) => n + (x.active ?? 0), 0) * 1.3),
      pages: owned.map((x) => x.path),
    };
    if (owned.some((x) => x.active != null)) summary.active_seconds = owned.reduce((n, x) => n + (x.active ?? 0), 0);
    if (owned.length === 1 && p.scroll != null) summary.max_scroll_pct = p.scroll;
    else if (owned.some((x) => x.scroll != null)) summary.max_scroll_pct = Math.max(...owned.map((x) => x.scroll ?? 0));
    const sections = owned.flatMap((x) => x.sections ?? []);
    if (sections.length) summary.sections = sections.map(([key, seconds, label]) => (label ? { key, seconds, label } : { key, seconds }));
    await db.query(
      `INSERT INTO session_pages (sid, pvid, seq, started_at, page, summary, site_id) VALUES ($1, $2, 1, $3, $4, $5::jsonb, $6)`,
      [v.sid, `pv${i}-${v.sid}`.slice(0, 64), t(p.at), i === 0 ? landing : p.path, JSON.stringify(summary), siteId],
    );
  }

  const events: Array<{ at: number; type: string; data: Record<string, unknown> | null; page: string; server: boolean }> = [];
  v.pages.forEach((p, i) => {
    if (i > 0 && p.spa) events.push({ at: p.at, type: 'pageview', data: v.spaViews ? { path: p.path, pvid: `pv${i}-${v.sid}`.slice(0, 64) } : { path: p.path }, page: p.path, server: false });
  });
  for (const e of v.events ?? []) {
    const onPage = [...v.pages].reverse().find((p) => p.at <= e.at)?.path ?? landing;
    events.push({ at: e.at, type: e.type, data: e.data ?? null, page: e.page ?? onPage, server: e.server === true });
  }
  for (const e of events) {
    await db.query(
      `INSERT INTO events (sid, vid, ts, type, data, site_id, staff, page, source) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
      [v.sid, v.vid, t(e.at), e.type, e.data ? JSON.stringify(e.data) : null, siteId, v.staff === true, e.page, e.server ? 'server' : 'browser'],
    );
  }
}
