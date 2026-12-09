import type { Db } from '../db.js';
import { MESSAGE_COLUMNS, toInboxMessage, type Delivery, type FieldValue, type InboxMessage, type MessageKind } from '../messages.js';
import { rollupPageViews, type PageViewRow } from '../rollup.js';

/**
 * Inbox reads for the dashboard and the CLI. One inbox item is a form submission, or a whole
 * chat thread (every line of one conversation). Items are keyed for deep links:
 * `m:<message id>` and `t:<thread id>`; a chat line's message key resolves to its thread.
 */

/** Rows the list reads at most (newest first). Inboxes are small; this bounds a runaway one. */
export const INBOX_SCAN_LIMIT = 10_000;
export const INBOX_PAGE = 60;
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
  /** Always include this item (a deep link), whatever the filters and the page size. */
  focus?: string | null;
  all?: boolean;
  now?: number;
};

export type InboxList = {
  items: InboxItem[];
  /** Items matching the filters (the list may show fewer: `all` lifts the page size). */
  matching: number;
  stats: { total: number; new_24h: number; not_emailed: number; staff: number; chats: number; forms: number };
  topics: Array<{ topic: string; label: string; count: number }>;
  focus: string | null;
};

type ListRow = Omit<InboxMessage, 'body'> & { body: string | null };

const isFailed = (d: Delivery | null) => d === 'send_failed' || d === 'not_sent';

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

export async function inboxList(db: Db, siteId: string, f: InboxFilter = {}): Promise<InboxList> {
  const now = f.now ?? Date.now();
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT id, site_id, external_id, kind, thread, sender, topic, topic_label, subject, name, email, org, phone, fields,
            left(body, 400) AS body, page, delivery, provider, staff, session_id, visitor_id, joined_by, network_org,
            city, region, country, host, source, created_at
       FROM messages WHERE site_id = $1 ORDER BY created_at DESC, seq DESC LIMIT $2`,
    [siteId, INBOX_SCAN_LIMIT],
  );
  const all = groupItems(rows.map(toInboxMessage), now);
  const focus = await resolveItemKey(db, siteId, f.focus);

  const staffCount = all.filter((i) => i.staff).length;
  const visible = f.includeStaff ? all : all.filter((i) => !i.staff || i.key === focus);

  let searchKeys: Set<string> | null = null;
  const q = f.q?.trim();
  if (q) {
    const { rows: hits } = await db.query<{ k: string }>(
      `SELECT DISTINCT ${ITEM_KEY_SQL} AS k FROM messages
        WHERE site_id = $1
          AND concat_ws(' ', subject, name, email, org, phone, body, topic, topic_label, page, network_org, city, fields::text) ILIKE $2`,
      [siteId, likePattern(q.slice(0, 200))],
    );
    searchKeys = new Set(hits.map((h) => h.k));
  }
  const matches = visible.filter((i) => {
    if (f.kind && i.kind !== f.kind) return false;
    if (f.delivery === 'failed' && !isFailed(i.delivery)) return false;
    if (f.delivery === 'sent' && i.delivery !== 'sent') return false;
    if (f.topic && (i.topic ?? '') !== f.topic) return false;
    if (searchKeys && !searchKeys.has(i.key)) return false;
    return true;
  });
  let limit = f.all ? matches.length : INBOX_PAGE;
  const at = focus ? matches.findIndex((i) => i.key === focus) : -1;
  if (at >= limit) limit = at + 1;
  const items = matches.slice(0, limit);
  // A deep-linked item shows even when the filters would hide it.
  if (focus && at < 0) {
    const linked = all.find((i) => i.key === focus);
    if (linked) items.unshift(linked);
  }

  const topics = new Map<string, { label: string; count: number }>();
  for (const i of visible) {
    if (i.kind === 'chat' && !i.topic) continue;
    const k = i.topic ?? '';
    const t = topics.get(k) ?? { label: i.topic_label ?? i.topic ?? '(no topic)', count: 0 };
    t.count += 1;
    topics.set(k, t);
  }
  return {
    items,
    matching: matches.length,
    stats: {
      total: visible.length,
      new_24h: visible.filter((i) => i.new).length,
      not_emailed: visible.filter((i) => isFailed(i.delivery)).length,
      staff: staffCount,
      chats: visible.filter((i) => i.kind === 'chat').length,
      forms: visible.filter((i) => i.kind === 'form').length,
    },
    topics: [...topics.entries()].map(([topic, t]) => ({ topic, ...t })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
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

/** Delete one item (a form, or a whole chat thread), or everything from a visitor or an email address. */
export async function deleteMessages(db: Db, siteId: string, t: DeleteTarget): Promise<number> {
  let sql: string;
  let params: unknown[];
  if (t.key) {
    const key = await resolveItemKey(db, siteId, t.key);
    if (!key) return 0;
    [sql, params] = key.startsWith('t:')
      ? [`DELETE FROM messages WHERE site_id = $1 AND kind = 'chat' AND thread = $2`, [siteId, key.slice(2)]]
      : [`DELETE FROM messages WHERE site_id = $1 AND id = $2`, [siteId, key.slice(2)]];
  } else if (t.visitor) {
    [sql, params] = [`DELETE FROM messages WHERE site_id = $1 AND visitor_id = $2`, [siteId, t.visitor]];
  } else if (t.email) {
    [sql, params] = [`DELETE FROM messages WHERE site_id = $1 AND lower(email) = lower($2)`, [siteId, t.email.trim()]];
  } else return 0;
  const { rows } = await db.query<{ n: number }>(`WITH d AS (${sql} RETURNING 1) SELECT COUNT(*)::int AS n FROM d`, params);
  return Number(rows[0]?.n ?? 0);
}
