import { invalidateDashboard } from '../dashboard/cache.js';
import type { Db } from '../db.js';
import { MESSAGE_COLUMNS, toInboxMessage, type Delivery, type FieldValue, type InboxMessage, type MessageKind } from '../messages.js';
import { rollupPageViews, type PageViewRow } from '../rollup.js';

/**
 * Inbox reads for the dashboard and the CLI. One inbox item is a form submission, or a whole
 * chat thread (every line of one conversation). Items are keyed for deep links:
 * `m:<message id>` and `t:<thread id>`; a chat line's message key resolves to its thread.
 */

export const INBOX_PAGE = 60;
/** Largest page the list returns (`all` and `limit` are capped here; page on with `cursor`). */
export const INBOX_MAX_PAGE = 1000;
const NEW_MS = 86_400_000;

export type InboxItem = {
  key: string;
  kind: MessageKind;
  /** Form: the message id. Chat: the thread id. */
  id: string;
  thread: string | null;
  at: string;
  first_at: string;
  topic: string | null;
  topic_label: string | null;
  subject: string | null;
  name: string | null;
  email: string | null;
  org: string | null;
  phone: string | null;
  preview: string;
  delivery: Delivery | null;
  staff: boolean;
  page: string | null;
  host: string | null;
  network_org: string | null;
  place: string | null;
  /** Lines in a chat thread (1 for a form). */
  messages: number;
  visitor_messages: number;
  joined: boolean;
  new: boolean;
};

export type InboxFilter = {
  includeStaff?: boolean;
  q?: string | null;
  kind?: MessageKind | null;
  /** `failed` = send_failed or not_sent. */
  delivery?: 'sent' | 'failed' | null;
  topic?: string | null;
  /** Always include this item (a deep link), whatever the filters and the page. */
  focus?: string | null;
  /** Items per page (default INBOX_PAGE, at most INBOX_MAX_PAGE). `all` asks for the largest page. */
  limit?: number;
  all?: boolean;
  /** `next` of the previous page. */
  cursor?: string | null;
  now?: number;
};

export type InboxList = {
  items: InboxItem[];
  /** Items matching the filters, across every page. */
  matching: number;
  /** Cursor for the next page, null on the last one. */
  next: string | null;
  stats: { total: number; new_24h: number; not_emailed: number; staff: number; chats: number; forms: number };
  topics: Array<{ topic: string; label: string; count: number }>;
  focus: string | null;
};

type ListRow = Omit<InboxMessage, 'body'> & { body: string | null };


function firstLine(s: string | null | undefined): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > 160 ? `${t.slice(0, 157)}…` : t;
}

export function placeOf(m: { city: string | null; region: string | null; country: string | null }): string | null {
  return [m.city, m.region, m.country].filter(Boolean).join(', ') || null;
}

/** Group newest-first rows into items: one per form, one per chat thread. */
export function groupItems(rows: ListRow[], now = Date.now()): InboxItem[] {
  const items: InboxItem[] = [];
  const threads = new Map<string, { item: InboxItem; lines: ListRow[] }>();
  for (const m of rows) {
    if (m.kind === 'chat' && m.thread) {
      const hit = threads.get(m.thread);
      if (hit) {
        hit.lines.push(m);
        continue;
      }
      const item = baseItem(m, `t:${m.thread}`, m.thread, now);
      threads.set(m.thread, { item, lines: [m] });
      items.push(item);
    } else {
      const item = baseItem(m, `m:${m.id}`, m.id, now);
      item.preview = firstLine(m.body) || firstLine(fieldsText(m.fields));
      items.push(item);
    }
  }
  for (const { item, lines } of threads.values()) {
    const oldestFirst = [...lines].reverse();
    item.first_at = oldestFirst[0]!.created_at;
    item.messages = lines.length;
    item.visitor_messages = lines.filter((l) => l.from === 'visitor').length;
    item.staff = lines.some((l) => l.staff);
    item.joined = lines.some((l) => l.session_id);
    for (const l of oldestFirst) {
      for (const k of ['name', 'email', 'org', 'phone', 'page', 'host', 'network_org', 'topic', 'topic_label', 'subject'] as const) {
        if (!item[k] && l[k]) item[k] = l[k];
      }
      if (!item.place) item.place = placeOf(l);
    }
    const firstVisitor = oldestFirst.find((l) => l.from === 'visitor' && l.body);
    item.preview = firstLine(firstVisitor?.body ?? oldestFirst.find((l) => l.body)?.body ?? fieldsText(oldestFirst.find((l) => l.fields)?.fields ?? null));
  }
  return items;
}

function fieldsText(f: Record<string, FieldValue> | null): string {
  return f ? Object.entries(f).map(([k, v]) => `${k}: ${v}`).join(' · ') : '';
}

function baseItem(m: ListRow, key: string, id: string, now: number): InboxItem {
  return {
    key,
    kind: m.kind,
    id,
    thread: m.thread,
    at: m.created_at,
    first_at: m.created_at,
    topic: m.topic,
    topic_label: m.topic_label,
    subject: m.subject,
    name: m.name,
    email: m.email,
    org: m.org,
    phone: m.phone,
    preview: '',
    delivery: m.kind === 'chat' ? null : m.delivery,
    staff: m.staff,
    page: m.page,
    host: m.host,
    network_org: m.network_org,
    place: placeOf(m),
    messages: 1,
    visitor_messages: m.from === 'visitor' ? 1 : 0,
    joined: Boolean(m.session_id),
    new: now - Date.parse(m.created_at) <= NEW_MS,
  };
}

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const ITEM_KEY_SQL = `CASE WHEN kind = 'chat' AND thread IS NOT NULL THEN 't:' || thread ELSE 'm:' || id END`;

/** Resolve a deep-link key: a chat line's message key becomes its thread's key. */
export async function resolveItemKey(db: Db, siteId: string, key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  if (key.startsWith('t:')) return key;
  const id = key.startsWith('m:') ? key.slice(2) : key;
  const { rows } = await db.query<{ k: string }>(`SELECT ${ITEM_KEY_SQL} AS k FROM messages WHERE site_id = $1 AND id = $2`, [siteId, id]);
  return rows[0]?.k ?? (key.startsWith('m:') ? key : null);
}

/** Item-level rows: one per form and per chat thread, with what filtering, ordering and stats need. */
const ITEMS_CTE = `
  items AS (
    SELECT ${ITEM_KEY_SQL} AS k,
           MAX(created_at) AS at,
           -- Keyset position: newest activity first, arrival order breaking ties (microseconds, exact).
           (EXTRACT(EPOCH FROM MAX(created_at)) * 1000000)::bigint AS at_us,
           MAX(seq) AS s,
           bool_or(staff) AS staff,
           MAX(delivery) FILTER (WHERE NOT (kind = 'chat' AND thread IS NOT NULL)) AS delivery,
           (array_agg(topic ORDER BY created_at, seq) FILTER (WHERE topic IS NOT NULL))[1] AS topic,
           (array_agg(topic_label ORDER BY created_at, seq) FILTER (WHERE topic_label IS NOT NULL))[1] AS topic_label,
           bool_or($2::text IS NOT NULL AND concat_ws(' ', subject, name, email, org, phone, body, topic, topic_label, page,
                   network_org, city, fields::text) ILIKE $2::text) AS hit
      FROM messages WHERE site_id = $1
     GROUP BY 1
  ),
  visible AS (SELECT * FROM items WHERE $3::boolean OR NOT staff OR k = $4::text)`;

/** Filters over `visible` ($5 kind, $6 delivery, $7 has topic filter, $8 topic, $2 search). */
const MATCH_SQL = `
  ($5::text IS NULL OR ($5::text = 'chat') = (k LIKE 't:%'))
  AND ($6::text IS NULL OR ($6::text = 'sent' AND delivery = 'sent') OR ($6::text = 'failed' AND delivery IN ('send_failed', 'not_sent')))
  AND (NOT $7::boolean OR COALESCE(topic, '') = COALESCE($8::text, ''))
  AND ($2::text IS NULL OR hit)`;

const LIST_COLUMNS = `id, site_id, external_id, kind, thread, sender, topic, topic_label, subject, name, email, org, phone, fields,
  left(body, 400) AS body, page, delivery, provider, staff, session_id, visitor_id, joined_by, network_org,
  city, region, country, host, source, created_at`;

/** Lines of the given items, grouped into items, in the order of `keys`. */
async function loadItems(db: Db, siteId: string, keys: string[], now: number): Promise<InboxItem[]> {
  if (!keys.length) return [];
  const ids = keys.filter((k) => k.startsWith('m:')).map((k) => k.slice(2));
  const threads = keys.filter((k) => k.startsWith('t:')).map((k) => k.slice(2));
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${LIST_COLUMNS} FROM messages
      WHERE site_id = $1 AND (id = ANY($2::text[]) OR (kind = 'chat' AND thread = ANY($3::text[])))
      ORDER BY created_at DESC, seq DESC`,
    [siteId, ids, threads],
  );
  const byKey = new Map(groupItems(rows.map(toInboxMessage), now).map((i) => [i.key, i]));
  return keys.map((k) => byKey.get(k)).filter((i): i is InboxItem => !!i);
}

/** `<microseconds>.<seq>` of an item's newest line: where the next page starts. */
export function encodeCursor(atUs: string | number, seq: string | number): string {
  return `${atUs}.${seq}`;
}
function decodeCursor(c: string | null | undefined): [string, string] | null {
  const m = c ? /^(\d{1,20})\.(\d{1,20})$/.exec(c) : null;
  return m ? [m[1]!, m[2]!] : null;
}

/**
 * One page of the inbox, filtered and ordered in SQL (keyset on the newest line of each item),
 * plus totals for the whole inbox. A deep-linked item is fetched on its own and always shown.
 */
export async function inboxList(db: Db, siteId: string, f: InboxFilter = {}): Promise<InboxList> {
  const now = f.now ?? Date.now();
  const focus = await resolveItemKey(db, siteId, f.focus);
  const q = f.q?.trim() ? likePattern(f.q.trim().slice(0, 200)) : null;
  const params = [siteId, q, f.includeStaff === true, focus, f.kind ?? null, f.delivery ?? null, f.topic != null, f.topic ?? null];
  const limit = Math.max(1, Math.min(f.all ? INBOX_MAX_PAGE : (f.limit ?? INBOX_PAGE), INBOX_MAX_PAGE));
  const cursor = decodeCursor(f.cursor);

  const { rows: page } = await db.query<{ k: string; cursor_us: string; cursor_s: string }>(
    `WITH ${ITEMS_CTE}
     SELECT k, visible.at_us::text AS cursor_us, visible.s::text AS cursor_s FROM visible
      WHERE ${MATCH_SQL}
        AND ($9::bigint IS NULL OR (visible.at_us, visible.s) < ($9::bigint, $10::bigint))
      -- Numeric columns, qualified: the text aliases above must never decide the order.
      ORDER BY visible.at_us DESC, visible.s DESC
      LIMIT $11::int`,
    [...params, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
  );
  const more = page.length > limit;
  const pageKeys = page.slice(0, limit).map((r) => r.k);
  const last = page[Math.min(page.length, limit) - 1];

  const { rows: summary } = await db.query<Record<string, string | number>>(
    `WITH ${ITEMS_CTE}
     SELECT (SELECT COUNT(*) FROM visible WHERE ${MATCH_SQL})::int AS matching,
            (SELECT COUNT(*) FROM items WHERE staff)::int AS staff,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE at > $9::timestamptz)::int AS new_24h,
            COUNT(*) FILTER (WHERE delivery IN ('send_failed', 'not_sent'))::int AS not_emailed,
            COUNT(*) FILTER (WHERE k LIKE 't:%')::int AS chats
       FROM visible`,
    [...params, new Date(now - NEW_MS).toISOString()],
  );
  const { rows: topicRows } = await db.query<{ topic: string | null; label: string | null; count: number }>(
    `WITH ${ITEMS_CTE}
     SELECT topic, MAX(topic_label) AS label, COUNT(*)::int AS count FROM visible
      WHERE NOT (k LIKE 't:%' AND topic IS NULL)
      GROUP BY topic`,
    params.slice(0, 4),
  );

  const keys = focus && !pageKeys.includes(focus) ? [focus, ...pageKeys] : pageKeys;
  const items = await loadItems(db, siteId, keys, now);
  const sm = summary[0] ?? {};
  const total = Number(sm.total ?? 0);
  const chats = Number(sm.chats ?? 0);
  return {
    items,
    matching: Number(sm.matching ?? 0),
    next: more && last ? encodeCursor(last.cursor_us, last.cursor_s) : null,
    stats: {
      total,
      new_24h: Number(sm.new_24h ?? 0),
      not_emailed: Number(sm.not_emailed ?? 0),
      staff: Number(sm.staff ?? 0),
      chats,
      forms: total - chats,
    },
    topics: topicRows
      .map((t) => ({ topic: t.topic ?? '', label: t.label ?? t.topic ?? '(no topic)', count: Number(t.count) }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    focus,
  };
}

/** Tab badge: new items in the last 24 hours and the total, team tests left out. */
export async function inboxBadge(db: Db, siteId: string, now = Date.now()): Promise<{ new_24h: number; total: number }> {
  const { rows } = await db.query<{ n: number; total: number }>(
    `SELECT COUNT(DISTINCT ${ITEM_KEY_SQL}) FILTER (WHERE created_at > $2::timestamptz)::int AS n,
            COUNT(DISTINCT ${ITEM_KEY_SQL})::int AS total
       FROM messages WHERE site_id = $1 AND staff = false`,
    [siteId, new Date(now - NEW_MS).toISOString()],
  );
  return { new_24h: Number(rows[0]?.n ?? 0), total: Number(rows[0]?.total ?? 0) };
}

// ---- one item ------------------------------------------------------------------

export type VisitContext = {
  sid: string;
  vid: string;
  person_name: string | null;
  started_at: string;
  landing: string | null;
  source: string;
  /** Pages viewed up to the message, in order. */
  pages: string[];
  views: number;
  engaged_seconds: number | null;
  device: string | null;
  place: string | null;
  is_bot: boolean;
  staff: boolean;
};

export type InboxDetail = {
  item: InboxItem;
  /** Every line, oldest first (one for a form). Full text. */
  messages: InboxMessage[];
  /** Chat: the pre-chat form fields merged over the thread. Form: its fields. */
  fields: Record<string, FieldValue>;
  visit: VisitContext | null;
  /** Why there is no visit: never joined, or the session was since deleted (retention). */
  visit_missing: 'not_joined' | 'expired' | null;
  /** Other items from the same visitor or email address. */
  related: Array<Pick<InboxItem, 'key' | 'kind' | 'at' | 'subject' | 'topic_label' | 'delivery' | 'preview'>>;
};

export async function inboxItem(db: Db, siteId: string, rawKey: string, now = Date.now()): Promise<InboxDetail | null> {
  const key = await resolveItemKey(db, siteId, rawKey);
  if (!key) return null;
  const { rows } = key.startsWith('t:')
    ? await db.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE site_id = $1 AND kind = 'chat' AND thread = $2 ORDER BY created_at, seq`,
        [siteId, key.slice(2)],
      )
    : await db.query<Record<string, unknown>>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE site_id = $1 AND id = $2`, [siteId, key.slice(2)]);
  if (!rows.length) return null;
  const messages = rows.map(toInboxMessage);
  const item = groupItems([...messages].reverse(), now)[0]!;

  const fields: Record<string, FieldValue> = {};
  for (const m of messages) Object.assign(fields, m.fields ?? {});

  const anchor = messages.find((m) => m.session_id);
  let visit: VisitContext | null = null;
  let missing: InboxDetail['visit_missing'] = anchor ? null : 'not_joined';
  if (anchor) {
    // The visit up to the moment the visitor wrote (a minute of slack for clocks).
    visit = await visitBefore(db, siteId, anchor.session_id!, new Date(Date.parse(messages.find((m) => m.from !== 'operator' && m.from !== 'bot')?.created_at ?? anchor.created_at) + 60_000));
    if (!visit) missing = 'expired';
  }

  const vids = [...new Set(messages.map((m) => m.visitor_id).filter((v): v is string => !!v))];
  const emails = [...new Set(messages.map((m) => m.email?.toLowerCase()).filter((v): v is string => !!v))];
  const related: InboxDetail['related'] = [];
  if (vids.length || emails.length) {
    const { rows: other } = await db.query<Record<string, unknown>>(
      `SELECT id, site_id, external_id, kind, thread, sender, topic, topic_label, subject, name, email, org, phone, fields,
              left(body, 400) AS body, page, delivery, provider, staff, session_id, visitor_id, joined_by, network_org,
              city, region, country, host, source, created_at
         FROM messages
        WHERE site_id = $1 AND (visitor_id = ANY($2::text[]) OR lower(email) = ANY($3::text[]))
        ORDER BY created_at DESC, seq DESC LIMIT 200`,
      [siteId, vids, emails],
    );
    for (const i of groupItems(other.map(toInboxMessage), now)) {
      if (i.key === item.key) continue;
      related.push({ key: i.key, kind: i.kind, at: i.at, subject: i.subject, topic_label: i.topic_label ?? i.topic, delivery: i.delivery, preview: i.preview });
      if (related.length >= 10) break;
    }
  }
  return { item, messages, fields, visit, visit_missing: missing, related };
}

const SEARCH_HOSTS = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|baidu|yandex|brave|startpage|kagi)\./;
const SOCIAL_HOSTS = /(^|\.)(facebook|fb|instagram|linkedin|lnkd|t|x|twitter|reddit|youtube|tiktok|pinterest|threads|bsky|mastodon)\./;

/** Where a visit came from, in words: link, campaign, search, social, referral or direct. */
export function visitSource(s: { link_label: string | null; ref_tag: string | null; referrer: string | null; landing: string | null }): string {
  if (s.link_label) return `Link · ${s.link_label}`;
  let utm: URLSearchParams | null = null;
  try {
    utm = s.landing ? new URL(s.landing, 'http://x').searchParams : null;
  } catch {
    utm = null;
  }
  const src = utm?.get('utm_source');
  if (src) {
    const medium = utm?.get('utm_medium');
    const campaign = utm?.get('utm_campaign');
    return ['Campaign', [src, medium].filter(Boolean).join(' / '), campaign].filter(Boolean).join(' · ');
  }
  let host: string | null = null;
  try {
    host = s.referrer ? new URL(s.referrer).host.toLowerCase().replace(/^www\./, '') : null;
  } catch {
    host = null;
  }
  if (host) {
    if (SEARCH_HOSTS.test(`.${host}`)) return `Search · ${host}`;
    if (SOCIAL_HOSTS.test(`.${host}`)) return `Social · ${host}`;
    return `Referral · ${host}`;
  }
  if (s.ref_tag) return `Tag · ${s.ref_tag}`;
  return 'Direct';
}

async function visitBefore(db: Db, siteId: string, sid: string, until: Date): Promise<VisitContext | null> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT s.sid, s.vid, s.started_at, s.page, s.pages, s.active_seconds, s.referrer, s.ref_tag, s.device, s.geo, s.ipinfo,
            COALESCE(s.is_bot, false) AS is_bot, s.staff,
            l.label AS link_label, v.label, v.display_name
       FROM sessions s LEFT JOIN links l ON l.id = s.link_id LEFT JOIN visitors v ON v.vid = s.vid
      WHERE s.sid = $1 AND s.site_id = $2`,
    [sid, siteId],
  );
  const s = rows[0];
  if (!s) return null;
  const { rows: views } = await db.query<{ page: string | null }>(
    `SELECT COALESCE(page, data->>'path') AS page FROM events
      WHERE sid = $1 AND type = 'visit' AND ts <= $2::timestamptz ORDER BY ts, seq NULLS FIRST, id`,
    [sid, until.toISOString()],
  );
  const { rows: pv } = await db.query<PageViewRow>(
    `SELECT pvid, started_at, page, summary FROM session_pages WHERE sid = $1 AND started_at <= $2::timestamptz`,
    [sid, until.toISOString()],
  );
  const rolled = pv.length ? rollupPageViews(pv) : null;
  const pages: string[] = [];
  for (const p of views.map((v) => v.page).filter((p): p is string => !!p)) if (pages[pages.length - 1] !== p) pages.push(p);
  // Sessions without per-page rows (trackers before 0.2.1, imports) fall back to the session's cached totals.
  const cachedPages = Array.isArray(s.pages) ? (s.pages as unknown[]).filter((p): p is string => typeof p === 'string') : [];
  const list = pages.length ? pages : rolled?.pages.length ? rolled.pages : cachedPages;
  const landing = list[0] ?? (typeof s.page === 'string' ? s.page : null);
  const device = (s.device ?? {}) as Record<string, unknown>;
  const geo = ((s.geo ?? s.ipinfo) ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    sid: String(s.sid),
    vid: String(s.vid),
    person_name: text(s.label) ?? text(s.link_label) ?? text(s.display_name),
    started_at: s.started_at instanceof Date ? s.started_at.toISOString() : String(s.started_at),
    landing,
    source: visitSource({ link_label: text(s.link_label), ref_tag: text(s.ref_tag), referrer: text(s.referrer), landing }),
    pages: list.slice(0, 50),
    views: Math.max(views.length, pv.length, list.length),
    engaged_seconds: rolled ? rolled.active_seconds : Number(s.active_seconds) > 0 ? Number(s.active_seconds) : null,
    device: [text(device.browser), text(device.os) && `on ${text(device.os)}`, text(device.type) && `(${text(device.type)})`].filter(Boolean).join(' ') || null,
    place: [text(geo.city), text(geo.region), text(geo.country)].filter(Boolean).join(', ') || null,
    is_bot: s.is_bot === true,
    staff: s.staff === true,
  };
}

// ---- deletion ------------------------------------------------------------------

export type DeleteTarget = { key?: string | null; visitor?: string | null; email?: string | null };
export type DeleteResult = { messages: number; forms: number; chats: number };

/**
 * Delete one item (a form, or a whole chat thread), or everything from a visitor or an email
 * address. Matching lines pull in their whole conversation (an operator's replies carry no email),
 * in one statement, so a deletion request never leaves half a transcript behind.
 * Emails match the `email` column and any form field equal to the address, case-insensitively.
 */
export async function deleteMessages(db: Db, siteId: string, t: DeleteTarget): Promise<DeleteResult> {
  invalidateDashboard(db);
  let match: string;
  let arg: string;
  if (t.key) {
    const key = await resolveItemKey(db, siteId, t.key);
    if (!key) return { messages: 0, forms: 0, chats: 0 };
    [match, arg] = key.startsWith('t:') ? [`kind = 'chat' AND thread = $2`, key.slice(2)] : [`id = $2`, key.slice(2)];
  } else if (t.visitor) {
    [match, arg] = [`visitor_id = $2`, t.visitor];
  } else if (t.email?.trim()) {
    [match, arg] = [EMAIL_MATCH_SQL, t.email.trim().toLowerCase()];
  } else return { messages: 0, forms: 0, chats: 0 };
  const { rows } = await db.query<DeleteResult>(deleteSql(match), [siteId, arg]);
  return { messages: Number(rows[0]?.messages ?? 0), forms: Number(rows[0]?.forms ?? 0), chats: Number(rows[0]?.chats ?? 0) };
}

export const EMAIL_MATCH_SQL = `(lower(email) = $2
  OR (jsonb_typeof(fields) = 'object' AND EXISTS (SELECT 1 FROM jsonb_each_text(fields) f WHERE lower(trim(f.value)) = $2)))`;

/** Delete the lines matching `match` ($1 site, $2 argument) and every line of their chat threads. */
export function deleteSql(match: string): string {
  return `WITH hit AS (SELECT id, kind, thread FROM messages WHERE site_id = $1 AND ${match}),
          d AS (DELETE FROM messages m
                 WHERE m.site_id = $1
                   AND (m.id IN (SELECT id FROM hit)
                        OR (m.kind = 'chat' AND m.thread IN (SELECT thread FROM hit WHERE kind = 'chat' AND thread IS NOT NULL)))
                RETURNING m.kind, m.thread),
          -- A conversation's owner record goes with it (every line of a matched thread is deleted above).
          owners AS (DELETE FROM message_threads t
                      WHERE t.site_id = $1 AND t.thread IN (SELECT thread FROM d WHERE kind = 'chat' AND thread IS NOT NULL))
     SELECT COUNT(*)::int AS messages,
            COUNT(*) FILTER (WHERE NOT (kind = 'chat' AND thread IS NOT NULL))::int AS forms,
            COUNT(DISTINCT thread) FILTER (WHERE kind = 'chat')::int AS chats
       FROM d`;
}
