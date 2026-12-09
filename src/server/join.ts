import type { Db } from './db.js';

/**
 * Session join
 * ------------
 * A backend event (a delivered form, a payment, a lookup) usually has no browser
 * session id. `joinSession` attaches it to at most one session of the same site,
 * or to none. Rules, in order:
 *
 *   1. `form`: a session that sent a form submit event (FORM_SUBMIT_EVENTS) within
 *      FORM_WINDOW_SECONDS before the event, the submit itself on the event's page when
 *      one is given (a session that visited /contact earlier and submitted on /newsletter
 *      does not match a /contact delivery).
 *   2. `page`: a session that was on the event's page within PAGE_WINDOW_MINUTES before it.
 *
 * Always: same site; the session started at or before the event (never one that
 * starts after it); not a bot; and, when the event carries an IP, the same daily
 * network hash (on the session, or on any of its requests: networks change mid-visit and
 * a visit can cross UTC midnight). With a network or a visitor id, the most recent match wins. With
 * neither, a rule only matches when exactly one session qualifies, because page and
 * time alone cannot tell two simultaneous visitors apart.
 */

/** Browser event types that mean "a form was submitted". The tracker's `forms` option sends `form_submit`. */
export const FORM_SUBMIT_EVENTS = ['form_submit'] as const;
export const FORM_WINDOW_SECONDS = 120;
export const PAGE_WINDOW_MINUTES = 30;
/** Allowance for browser clocks running ahead of the backend's. */
const CLOCK_SKEW_SECONDS = 10;

export type JoinQuery = {
  siteId: string;
  ts: Date;
  /** Path of the page the event happened on (query string ignored). */
  page: string | null;
  /** Daily network hashes of the event's IP (one per UTC day the window touches). Empty when no IP is known. */
  netHashes: string[];
  /** Restrict to one visitor's sessions. */
  vid?: string | null;
};

export type JoinRule = 'form' | 'page';
export type JoinResult = { sid: string; vid: string; rule: JoinRule };

/** `/contact?x=1#y` -> `/contact`. */
export function pagePath(page: string | null | undefined): string | null {
  if (!page) return null;
  const p = page.split(/[?#]/)[0]!.replace(/\/+$/, '');
  return p || '/';
}

export async function joinSession(db: Db, q: JoinQuery): Promise<JoinResult | null> {
  const page = pagePath(q.page);
  const narrowed = q.netHashes.length > 0 || Boolean(q.vid);
  if (!narrowed && !page) return null;

  // $1 site, $2 ts, $3 net hashes (or null), $4 vid (or null), $5 page (or null)
  const params: unknown[] = [q.siteId, q.ts.toISOString(), q.netHashes.length ? q.netHashes : null, q.vid ?? null, page];
  const base = `
    s.site_id = $1
    AND s.started_at <= $2::timestamptz
    AND COALESCE(s.is_bot, false) = false
    AND ($3::text[] IS NULL OR s.net_hash = ANY($3::text[])
         OR EXISTS (SELECT 1 FROM events ne
                     WHERE ne.sid = s.sid AND ne.net_hash = ANY($3::text[])
                       -- Only what the network did up to the event, within the page window; never later.
                       AND ne.ts <= $2::timestamptz AND ne.ts >= $2::timestamptz - INTERVAL '${PAGE_WINDOW_MINUTES} minutes'))
    AND ($4::text IS NULL OR s.vid = $4::text)`;
  const onPage = (alias: string) =>
    `rtrim(split_part(split_part(${alias}, '?', 1), '#', 1), '/') = rtrim($5::text, '/')`;
  // The submit's own page: the request page stored with it, else one the tracker put in its data.
  const submittedHere = `($5::text IS NULL OR ${onPage(`COALESCE(e.page, e.data->>'page', e.data->>'path')`)})`;

  const form = await db.query<{ sid: string; vid: string; at: Date | string }>(
    `SELECT s.sid, s.vid, MAX(e.ts) AS at
       FROM sessions s JOIN events e ON e.sid = s.sid
      WHERE ${base}
        AND e.type = ANY($6::text[])
        AND e.ts BETWEEN $2::timestamptz - ($7::int * INTERVAL '1 second') AND $2::timestamptz + ($8::int * INTERVAL '1 second')
        AND ${submittedHere}
      GROUP BY s.sid, s.vid
      ORDER BY MAX(e.ts) DESC
      LIMIT 2`,
    [...params, [...FORM_SUBMIT_EVENTS], FORM_WINDOW_SECONDS, CLOCK_SKEW_SECONDS],
  );
  const pickedForm = pick(form.rows, narrowed);
  if (pickedForm) return { ...pickedForm, rule: 'form' };
  if (!page) return null;

  const pageRows = await db.query<{ sid: string; vid: string; at: Date | string }>(
    `SELECT s.sid, s.vid, GREATEST(
              (SELECT MAX(e.ts) FROM events e
                WHERE e.sid = s.sid AND ${onPage(`COALESCE(e.page, e.data->>'path')`)}
                  AND e.ts BETWEEN $2::timestamptz - ($6::int * INTERVAL '1 minute') AND $2::timestamptz + ($7::int * INTERVAL '1 second')),
              (SELECT MAX(GREATEST(sp.started_at, LEAST(sp.updated_at, $2::timestamptz))) FROM session_pages sp
                WHERE sp.sid = s.sid AND ${onPage('sp.page')} AND sp.started_at <= $2::timestamptz
                  AND GREATEST(sp.started_at, sp.updated_at) >= $2::timestamptz - ($6::int * INTERVAL '1 minute'))
            ) AS at
       FROM sessions s
      WHERE ${base}
        AND s.started_at >= $2::timestamptz - INTERVAL '1 day'
      ORDER BY 3 DESC NULLS LAST
      LIMIT 50`,
    [...params, PAGE_WINDOW_MINUTES, CLOCK_SKEW_SECONDS],
  );
  const pickedPage = pick(
    pageRows.rows.filter((r) => r.at != null),
    narrowed,
  );
  return pickedPage ? { ...pickedPage, rule: 'page' } : null;
}

function pick(rows: Array<{ sid: string; vid: string }>, narrowed: boolean): { sid: string; vid: string } | null {
  if (!rows.length) return null;
  if (!narrowed && rows.length > 1) return null; // ambiguous without a network or visitor
  return { sid: rows[0]!.sid, vid: rows[0]!.vid };
}
