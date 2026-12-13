import { randomBytes } from 'node:crypto';
import { networkOrg } from './asn.js';
import type { Db } from './db.js';
import { HttpError, hostFromUrl, json, logError, normalizeIp, readJson, type RequestContext } from './http.js';
import { joinSession, type JoinRule } from './join.js';
import { assertSchemaReady, SchemaNotReadyError } from './migrations.js';
import { isTeamNetwork, networkHashesBetween, networkHashOn } from './network.js';
import { inBackground } from './notify.js';
import { RateLimiter } from './security.js';
import { countPathRejection, pathAllowed } from './paths.js';
import { hasNetworkAddress } from './relay-payload.js';
import { SID_SKEW_MS } from './server-events.js';
import { moduleOn, requestServerKey, siteForServerKey, type Site } from './sites.js';
import { cleanString, type ChatInput, type Result } from './validate.js';

/**
 * Inbox messages
 * --------------
 * Every form submission and chat line a site receives, kept until deleted (event
 * retention never prunes them). Two ways in:
 *
 *   1. The site's backend: `POST <collector>?kind=message` with `Authorization: Bearer <server key>`.
 *      Forms are only ever stored this way, never from an unauthenticated browser call.
 *
 *        { "messages": [{ "kind": "form", "subject": "...", "name": "...", "email": "...", "body": "...",
 *                         "delivery": "sent", "page": "/contact", "ip": "...", "sid"?: "...", ... }] }
 *
 *      (a single message object without the `messages` wrapper is accepted too).
 *   2. The tracker's `chatCapture` option (`?kind=chat`), only on sites whose `chat_capture`
 *      setting is on, rate limited per network (see collect.ts).
 *
 * Each message is joined to at most one session: its `sid`, else an earlier message of the
 * same chat thread, else `joinSession` (form rule, then page rule). An IP is used in memory
 * for the daily network hash and the local network-organization lookup, never stored.
 *
 * Every stored message is announced to `onInboxMessage` listeners (in-process), which is
 * where alert rules hook in.
 */

export const MESSAGE_LIMITS = {
  bodyBytes: 256 * 1024,
  messages: 50,
  bodyChars: 20_000,
  subjectChars: 300,
  nameChars: 200,
  emailChars: 254,
  orgChars: 200,
  phoneChars: 40,
  topicChars: 60,
  topicLabelChars: 120,
  providerChars: 40,
  fieldKeys: 30,
  fieldKeyChars: 60,
  fieldValueChars: 1000,
  fieldsBytes: 16 * 1024,
  /** Backends may send a little late (retries); older messages are refused. Importers call `storeMessage` directly. */
  maxAgeDays: 7,
} as const;

export type MessageKind = 'form' | 'chat';
export type MessageSender = 'visitor' | 'operator' | 'bot' | 'form';
export type Delivery = 'sent' | 'send_failed' | 'not_sent';
export type FieldValue = string | number | boolean;

export type MessageInput = {
  /** The sender's own id for this message; a repeat with the same id is not stored twice. */
  externalId: string | null;
  kind: MessageKind;
  ts: Date;
  thread: string | null;
  from: MessageSender;
  topic: string | null;
  topicLabel: string | null;
  subject: string | null;
  name: string | null;
  email: string | null;
  org: string | null;
  phone: string | null;
  fields: Record<string, FieldValue> | null;
  body: string | null;
  page: string | null;
  delivery: Delivery | null;
  provider: string | null;
  staff: boolean;
  sid: string | null;
  vid: string | null;
  /** In memory only: network hash (join, team) and the local network-organization lookup. */
  ip: string | null;
  host: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
};

/** A stored message as the API, CLI and listeners see it. */
export type InboxMessage = {
  id: string;
  site_id: string;
  external_id: string | null;
  kind: MessageKind;
  thread: string | null;
  from: MessageSender | null;
  topic: string | null;
  topic_label: string | null;
  subject: string | null;
  name: string | null;
  email: string | null;
  org: string | null;
  phone: string | null;
  fields: Record<string, FieldValue> | null;
  body: string | null;
  page: string | null;
  delivery: Delivery | null;
  provider: string | null;
  staff: boolean;
  session_id: string | null;
  visitor_id: string | null;
  joined_by: JoinRule | 'sid' | 'thread' | null;
  network_org: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  host: string | null;
  source: 'server' | 'browser';
  created_at: string;
};

export const MESSAGE_COLUMNS = `id, site_id, external_id, kind, thread, sender, topic, topic_label, subject, name, email, org, phone, fields,
  body, page, delivery, provider, staff, session_id, visitor_id, joined_by, network_org, city, region, country, host, source, created_at`;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function toInboxMessage(r: Record<string, unknown>): InboxMessage {
  return {
    id: String(r.id),
    site_id: String(r.site_id),
    external_id: str(r.external_id),
    kind: r.kind === 'chat' ? 'chat' : 'form',
    thread: str(r.thread),
    from: (str(r.sender) as MessageSender | null) ?? null,
    topic: str(r.topic),
    topic_label: str(r.topic_label),
    subject: str(r.subject),
    name: str(r.name),
    email: str(r.email),
    org: str(r.org),
    phone: str(r.phone),
    fields: r.fields && typeof r.fields === 'object' && !Array.isArray(r.fields) ? (r.fields as Record<string, FieldValue>) : null,
    body: str(r.body),
    page: str(r.page),
    delivery: (str(r.delivery) as Delivery | null) ?? null,
    provider: str(r.provider),
    staff: r.staff === true,
    session_id: str(r.session_id),
    visitor_id: str(r.visitor_id),
    joined_by: (str(r.joined_by) as InboxMessage['joined_by']) ?? null,
    network_org: str(r.network_org),
    city: str(r.city),
    region: str(r.region),
    country: str(r.country),
    host: str(r.host),
    source: r.source === 'browser' ? 'browser' : 'server',
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

// ---- validation ---------------------------------------------------------------

const ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const EXTERNAL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SENDERS = new Set<MessageSender>(['visitor', 'operator', 'bot', 'form']);
const DELIVERIES: Record<string, Delivery> = {
  sent: 'sent',
  send_failed: 'send_failed',
  not_sent: 'not_sent',
  // Inbox-log name (beacon-log import) for "no provider configured, the visitor got a mailto draft".
  mailto_fallback: 'not_sent',
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Message text keeps line breaks and tabs; other control characters go. */
export function messageText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

/** Other form fields: bounded keys, primitive values (anything else is kept as bounded JSON text). */
export function messageFields(v: unknown): Record<string, FieldValue> | null {
  if (!isObject(v)) return null;
  const out: Record<string, FieldValue> = {};
  let bytes = 0;
  for (const [k, val] of Object.entries(v).slice(0, MESSAGE_LIMITS.fieldKeys)) {
    const key = cleanString(k, MESSAGE_LIMITS.fieldKeyChars);
    if (!key || key === '__proto__') continue;
    let value: FieldValue | null = null;
    if (typeof val === 'string') value = messageText(val, MESSAGE_LIMITS.fieldValueChars);
    else if (typeof val === 'number' && Number.isFinite(val)) value = val;
    else if (typeof val === 'boolean') value = val;
    else if (val != null) value = cleanString(JSON.stringify(val), MESSAGE_LIMITS.fieldValueChars);
    if (value == null || value === '') continue;
    bytes += key.length + String(value).length;
    if (bytes > MESSAGE_LIMITS.fieldsBytes) break;
    out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

function pageAndHost(raw: unknown): { page: string | null; host: string | null } | 'invalid' {
  const p = cleanString(raw, 500);
  if (!p) return { page: null, host: null };
  if (p.startsWith('/')) return { page: p, host: null };
  try {
    const u = new URL(p);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'invalid';
    return { page: (u.pathname + u.search).slice(0, 500), host: u.host.toLowerCase() };
  } catch {
    return 'invalid';
  }
}

const CONTACT_KEYS: Array<[keyof Pick<MessageInput, 'name' | 'email' | 'phone' | 'org'>, RegExp]> = [
  ['email', /e-?mail/i],
  ['phone', /phone|tel\b|mobile/i],
  ['org', /org|company|school|district|business|employer|town/i],
  ['name', /name/i],
];

/** Fill name/email/phone/org from same-meaning form fields (chat pre-chat forms send them that way). */
export function contactFromFields(fields: Record<string, FieldValue> | null): Partial<Record<'name' | 'email' | 'phone' | 'org', string>> {
  const out: Partial<Record<'name' | 'email' | 'phone' | 'org', string>> = {};
  if (!fields) return out;
  const used = new Set<string>();
  for (const [target, re] of CONTACT_KEYS) {
    const key = Object.keys(fields).find((k) => !used.has(k) && re.test(k) && typeof fields[k] === 'string');
    if (!key) continue;
    // "Organization name" is an organization, not a person's name.
    if (target === 'name' && /org|company|school|district|business/i.test(key)) continue;
    used.add(key);
    out[target] = String(fields[key]);
  }
  return out;
}

export function parseMessage(e: unknown, now = Date.now(), allowMetadataOnly = false): Result<MessageInput> {
  const bad = (why: string): Result<MessageInput> => ({ ok: false, error: why });
  if (!isObject(e)) return bad('must be an object');
  const kind = e.kind == null ? 'form' : e.kind;
  if (kind !== 'form' && kind !== 'chat') return bad('kind must be "form" or "chat"');

  let externalId: string | null = null;
  if (e.id != null) {
    if (typeof e.id !== 'string' || !EXTERNAL_ID_RE.test(e.id)) return bad('id must match [A-Za-z0-9_.:-]{1,128}');
    externalId = e.id;
  }
  let ts = new Date(now);
  if (e.ts != null) {
    const t = typeof e.ts === 'string' || typeof e.ts === 'number' ? new Date(e.ts).getTime() : NaN;
    if (!Number.isFinite(t)) return bad('ts must be an ISO 8601 date');
    if (t < now - MESSAGE_LIMITS.maxAgeDays * 86_400_000 || t > now + 300_000) return bad(`ts must be within the last ${MESSAGE_LIMITS.maxAgeDays} days`);
    ts = new Date(t);
  }
  for (const k of ['sid', 'vid'] as const) {
    if (e[k] != null && !(typeof e[k] === 'string' && ID_RE.test(e[k]))) return bad(`${k} must match [A-Za-z0-9_-]{6,128}`);
  }
  for (const k of ['subject', 'name', 'email', 'org', 'phone', 'topic', 'topic_label', 'body', 'thread', 'provider', 'host', 'city', 'region', 'country'] as const) {
    if (e[k] != null && typeof e[k] !== 'string') return bad(`${k} must be a string`);
  }
  if (e.fields != null && !isObject(e.fields)) return bad('fields must be an object');
  if (e.staff != null && typeof e.staff !== 'boolean') return bad('staff must be a boolean');

  let from: MessageSender = 'visitor';
  if (e.from != null) {
    if (typeof e.from !== 'string' || !SENDERS.has(e.from as MessageSender)) return bad('from must be visitor, operator, bot or form');
    from = e.from as MessageSender;
  }
  let delivery: Delivery | null = null;
  if (e.delivery != null) {
    const d = typeof e.delivery === 'string' && Object.hasOwn(DELIVERIES, e.delivery) ? DELIVERIES[e.delivery] : undefined;
    if (!d) return bad('delivery must be sent, send_failed or not_sent');
    delivery = d;
  }
  let ip: string | null = null;
  if (e.ip != null) {
    ip = typeof e.ip === 'string' ? normalizeIp(e.ip) : null;
    if (!ip) return bad('ip must be an IPv4 or IPv6 address');
  }
  const where = pageAndHost(e.page);
  if (where === 'invalid') return bad('page must be a path or an http(s) URL');

  const fields = messageFields(e.fields);
  const body = messageText(e.body ?? e.message, MESSAGE_LIMITS.bodyChars);
  const contact = contactFromFields(fields);
  const m: MessageInput = {
    externalId,
    kind,
    ts,
    // A chat line without a conversation id belongs to its browser session's conversation.
    thread: cleanString(e.thread, 128) ?? (kind === 'chat' ? ((e.sid as string | undefined) ?? null) : null),
    from,
    topic: cleanString(e.topic, MESSAGE_LIMITS.topicChars),
    topicLabel: cleanString(e.topic_label, MESSAGE_LIMITS.topicLabelChars),
    subject: cleanString(e.subject, MESSAGE_LIMITS.subjectChars),
    name: cleanString(e.name, MESSAGE_LIMITS.nameChars) ?? contact.name ?? null,
    email: cleanString(e.email, MESSAGE_LIMITS.emailChars) ?? contact.email ?? null,
    org: cleanString(e.org ?? e.organization, MESSAGE_LIMITS.orgChars) ?? contact.org ?? null,
    phone: cleanString(e.phone, MESSAGE_LIMITS.phoneChars) ?? contact.phone ?? null,
    fields,
    body,
    page: where.page,
    delivery: kind === 'chat' ? null : delivery,
    provider: cleanString(e.provider, MESSAGE_LIMITS.providerChars),
    staff: e.staff === true,
    sid: (e.sid as string | undefined) ?? null,
    vid: (e.vid as string | undefined) ?? null,
    ip,
    host: cleanString(e.host, 100)?.toLowerCase() ?? where.host,
    city: cleanString(e.city, 80),
    region: cleanString(e.region, 80),
    country: cleanString(e.country, 8),
  };
  if (!m.body && !m.fields && !m.subject && !m.name && !m.email && !(allowMetadataOnly && (m.topic || m.delivery))) {
    return bad('a message needs body, fields, subject, name or email');
  }
  if (m.kind === 'chat' && !m.thread && !m.sid) return bad('a chat message needs a thread (conversation id) or sid');
  return { ok: true, value: m };
}

/** `{ messages: [...] }` or one message object. */
export function parseMessages(body: unknown, now = Date.now(), allowMetadataOnly = false): Result<MessageInput[]> {
  if (!isObject(body)) return { ok: false, error: 'body must be {"messages": [...]} or one message object' };
  const list = Array.isArray(body.messages) ? body.messages : body.messages == null ? [body] : null;
  if (!list) return { ok: false, error: 'messages must be an array' };
  if (!list.length) return { ok: false, error: 'no messages' };
  if (list.length > MESSAGE_LIMITS.messages) return { ok: false, error: `at most ${MESSAGE_LIMITS.messages} messages per request` };
  const out: MessageInput[] = [];
  for (const [i, e] of list.entries()) {
    const r = parseMessage(e, now, allowMetadataOnly);
    if (!r.ok) return { ok: false, error: list.length > 1 || Array.isArray(body.messages) ? `messages[${i}]: ${r.error}` : r.error };
    out.push(r.value);
  }
  return { ok: true, value: out };
}

// ---- new-message hook -------------------------------------------------------------

export type InboxEvent = {
  site: Site;
  message: InboxMessage;
  /** First stored line of its chat thread (always true for forms). Rules batch chats per thread with it. */
  newThread: boolean;
  /**
   * Sent by the site's backend with its server key. False for chat lines captured in a browser
   * (`message.source === 'browser'`): anyone could have posted those, so an alert should not
   * present a browser "operator" line as your team's.
   */
  verified: boolean;
};
export type InboxListener = (event: InboxEvent) => void | Promise<void>;

const listeners = new Set<InboxListener>();

/**
 * Run `listener` for every message stored by this process (forms and chat lines, staff included:
 * check `message.staff`). Errors are logged and never affect storage. Returns an unsubscribe function.
 */
export function onInboxMessage(listener: InboxListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function announce(event: InboxEvent, ctx?: RequestContext): Promise<void> {
  if (!listeners.size) return;
  const job = Promise.all(
    [...listeners].map(async (l) => {
      try {
        await l(event);
      } catch (err) {
        logError('inbox:listener', err);
      }
    }),
  ).then(() => undefined);
  await inBackground(job, ctx?.waitUntil);
}

// ---- storage ---------------------------------------------------------------------

type SessionInfo = {
  sid: string;
  vid: string;
  staff: boolean;
  geo: Record<string, unknown> | null;
  ipinfo: Record<string, unknown> | null;
  net_hash: string | null;
  net_org: string | null;
  started_at: Date | string;
};

async function sessionInfo(db: Db, siteId: string, sid: string): Promise<SessionInfo | null> {
  const { rows } = await db.query<SessionInfo>(
    `SELECT sid, vid, staff, geo, ipinfo, net_hash, net_org, started_at FROM sessions WHERE sid = $1 AND site_id = $2`,
    [sid, siteId],
  );
  return rows[0] ?? null;
}

const newId = () => `msg_${randomBytes(12).toString('base64url')}`;

export type StoreResult = { message: InboxMessage; duplicate: boolean };

export type StoreOptions = {
  source?: 'server' | 'browser';
  ctx?: RequestContext;
  /** Skip the new-message hook (importers bringing in history). */
  quiet?: boolean;
};

/** Store one validated message for a site: join, staff marking, place and network, then the hook. */
export async function storeMessage(db: Db, site: Site, m: MessageInput, opts: StoreOptions = {}): Promise<StoreResult> {
  if (m.externalId) {
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE site_id = $1 AND external_id = $2`,
      [site.id, m.externalId],
    );
    if (rows[0]) return { message: toInboxMessage(rows[0]), duplicate: true };
  }

  // The message's own-day network hash. With an IP whose day's salt is gone, no network can be
  // compared, and joining on page and time alone would ignore what the caller told us: the join
  // rules are skipped and the message stays unattached (as server events do).
  const ownHash = m.ip ? await networkHashOn(db, m.ip, m.ts) : null;
  const networkUnknown = Boolean(m.ip) && !ownHash;

  let session: SessionInfo | null = null;
  let joined: InboxMessage['joined_by'] = null;
  if (m.sid) {
    const named = await sessionInfo(db, site.id, m.sid);
    // Never attach to a session that started after the message (beyond the clock-skew allowance).
    if (named && m.ts.getTime() >= new Date(named.started_at).getTime() - SID_SKEW_MS) [session, joined] = [named, 'sid'];
  }
  // A chat thread is one conversation: later lines follow the session its earlier lines joined.
  let newThread = true;
  if (m.thread) {
    const { rows } = await db.query<{ session_id: string | null }>(
      `SELECT session_id FROM messages WHERE site_id = $1 AND thread = $2 ORDER BY (session_id IS NULL), created_at, seq LIMIT 1`,
      [site.id, m.thread],
    );
    if (rows.length) newThread = false;
    if (!session && rows[0]?.session_id) {
      const earlier = await sessionInfo(db, site.id, rows[0].session_id);
      // Same rule as a named sid: never a session that started after this line.
      if (earlier && m.ts.getTime() >= new Date(earlier.started_at).getTime() - SID_SKEW_MS) [session, joined] = [earlier, 'thread'];
    }
  }
  if (!session && !networkUnknown) {
    const netHashes = m.ip ? await networkHashesBetween(db, m.ip, new Date(m.ts.getTime() - 30 * 60_000), m.ts) : [];
    const vidOk = m.vid ? (await db.query(`SELECT 1 FROM visitors WHERE vid = $1 AND site_id = $2`, [m.vid, site.id])).rows.length > 0 : false;
    const match = await joinSession(db, { siteId: site.id, ts: m.ts, page: m.page, netHashes, vid: vidOk ? m.vid : null });
    if (match) {
      session = await sessionInfo(db, site.id, match.sid);
      joined = match.rule;
    }
  }

  // A chat thread's owner record: a backend line claims it (browser lines claimed it before calling
  // here), and a join fills in a claim that had no session or visitor yet.
  if (m.kind === 'chat' && m.thread) {
    if ((opts.source ?? 'server') === 'server') await claimThread(db, site.id, m.thread, { sid: session?.sid ?? null, vid: session?.vid ?? null, source: 'server' });
    if (session) await upgradeThreadOwner(db, site.id, m.thread, session.sid, session.vid);
  }

  // Without an IP, the joined session's network stands in for the message's.
  const netHash = ownHash ?? (m.ip ? null : (session?.net_hash ?? null));
  const staff = m.staff || session?.staff === true || site.settings.team === true || (await isTeamNetwork(db, netHash));
  const geo = session?.geo ?? session?.ipinfo ?? null;
  const placeOf = (k: string) => (geo && typeof geo[k] === 'string' && geo[k] ? (geo[k] as string) : null);
  const hasOwnPlace = Boolean(m.city || m.region || m.country);
  const org =
    (m.ip ? networkOrg(m.ip) : undefined) ??
    (typeof session?.ipinfo?.org === 'string' ? session.ipinfo.org : null) ??
    (typeof session?.net_org === 'string' ? session.net_org : null);

  const { rows } = await db.query<Record<string, unknown>>(
    `INSERT INTO messages (id, site_id, external_id, kind, thread, sender, topic, topic_label, subject, name, email, org, phone, fields,
                           body, page, delivery, provider, staff, session_id, visitor_id, joined_by, net_hash, network_org,
                           city, region, country, host, source, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
             $25, $26, $27, $28, $29, $30)
     ON CONFLICT (site_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
     RETURNING ${MESSAGE_COLUMNS}`,
    [
      newId(),
      site.id,
      m.externalId,
      m.kind,
      m.thread,
      m.from,
      m.topic,
      m.topicLabel,
      m.subject,
      m.name,
      m.email,
      m.org,
      m.phone,
      m.fields ? JSON.stringify(m.fields) : null,
      m.body,
      m.page,
      m.delivery,
      m.provider,
      staff,
      session?.sid ?? null,
      session?.vid ?? null,
      joined,
      netHash,
      org ? org.slice(0, 120) : null,
      hasOwnPlace ? m.city : placeOf('city'),
      hasOwnPlace ? m.region : placeOf('region'),
      hasOwnPlace ? m.country : placeOf('country'),
      m.host,
      opts.source ?? 'server',
      m.ts.toISOString(),
    ],
  );
  if (!rows[0]) {
    // Lost a race with the same external id.
    const again = await db.query<Record<string, unknown>>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE site_id = $1 AND external_id = $2`, [
      site.id,
      m.externalId,
    ]);
    return { message: toInboxMessage(again.rows[0]!), duplicate: true };
  }
  const message = toInboxMessage(rows[0]);
  if (!opts.quiet) await announce({ site, message, newThread: m.kind === 'form' || newThread, verified: message.source === 'server' }, opts.ctx);
  return { message, duplicate: false };
}

/** Where the request came from, per the platform's location headers (Vercel, Cloudflare). Nothing else is derived from the IP. */
export function headerPlace(req: Request): { city: string | null; region: string | null; country: string | null } {
  const h = (name: string, max: number) => {
    const v = req.headers.get(name);
    if (!v) return null;
    let s = v;
    try {
      s = decodeURIComponent(v.replace(/\+/g, '%20'));
    } catch {
      /* keep raw */
    }
    return cleanString(s, max);
  };
  const country = h('x-vercel-ip-country', 8) ?? h('cf-ipcountry', 8);
  return {
    city: h('x-vercel-ip-city', 80) ?? h('cf-ipcity', 80),
    region: h('x-vercel-ip-country-region', 80) ?? h('cf-region', 80) ?? h('cf-region-code', 20),
    country: country === 'XX' || country === 'T1' ? null : country,
  };
}

type ThreadOwner = { owner_sid: string | null; owner_vid: string | null; source: 'server' | 'browser' };

/**
 * Claim `thread` for an owner, atomically: the first writer's row wins (concurrent first lines
 * cannot both claim it). Returns the owner row and whether this call created it. An existing claim
 * without a visitor is upgraded once its session is known.
 */
export async function claimThread(
  db: Db,
  siteId: string,
  thread: string,
  claim: { sid: string | null; vid: string | null; source: 'server' | 'browser' },
): Promise<{ owner: ThreadOwner; created: boolean }> {
  const { rows } = await db.query<ThreadOwner>(
    `INSERT INTO message_threads (site_id, thread, owner_sid, owner_vid, source) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (site_id, thread) DO NOTHING
     RETURNING owner_sid, owner_vid, source`,
    [siteId, thread, claim.sid, claim.vid, claim.source],
  );
  if (rows[0]) return { owner: rows[0], created: true };
  const { rows: existing } = await db.query<ThreadOwner>(
    `SELECT owner_sid, owner_vid, source FROM message_threads WHERE site_id = $1 AND thread = $2`,
    [siteId, thread],
  );
  return { owner: existing[0] ?? { owner_sid: null, owner_vid: null, source: claim.source }, created: false };
}

/** Fill in an owner's missing session or visitor (the session appeared, or a backend line joined one). */
async function upgradeThreadOwner(db: Db, siteId: string, thread: string, sid: string | null, vid: string | null): Promise<void> {
  if (!sid && !vid) return;
  await db.query(
    `UPDATE message_threads SET owner_sid = COALESCE(owner_sid, $3), owner_vid = COALESCE(owner_vid, $4)
      WHERE site_id = $1 AND thread = $2 AND (owner_sid IS NULL OR owner_vid IS NULL)
        AND (owner_sid IS NULL OR owner_sid = $3)`,
    [siteId, thread, sid, vid],
  );
}

/**
 * A chat line from the tracker (`?kind=chat` on a site with `chat_capture`). The thread is the
 * widget's conversation id when it gives one, else the visitor's session.
 *
 * Lines from a browser are unverified: anyone can post them, so they are stored with
 * `source: 'browser'` (operator and bot lines are shown as captured in the browser), and a browser
 * may only start or add to its own conversations, checked against the thread's owner record
 * (`message_threads`): its claimed session, or its visitor once that session exists. A thread owned
 * by someone else, or a widget thread id equal to another session's id, is refused (returns null).
 */
export async function storeChatCapture(
  db: Db,
  site: Site,
  req: Request,
  ip: string | null,
  chat: ChatInput,
  sid: string,
  ctx?: RequestContext,
): Promise<StoreResult | null> {
  const thread = chat.thread ?? sid;
  if (thread !== sid) {
    // Squatting another session's default thread (its sid) would lock that visitor out of their own chat.
    const { rows } = await db.query(`SELECT 1 FROM sessions WHERE site_id = $1 AND sid = $2`, [site.id, thread]);
    if (rows.length) return null;
  }
  const own = await sessionInfo(db, site.id, sid);
  const { owner, created } = await claimThread(db, site.id, thread, { sid, vid: own?.vid ?? null, source: 'browser' });
  if (!created) {
    const mine = thread === sid || owner.owner_sid === sid || (own != null && owner.owner_vid != null && owner.owner_vid === own.vid);
    if (!mine) return null;
    // The claim was made before the session was stored: bind it to the visitor now.
    if (owner.owner_sid === sid && !owner.owner_vid && own) await upgradeThreadOwner(db, site.id, thread, sid, own.vid);
  }
  const fields = chat.fields ? messageFields(chat.fields) : null;
  const contact = contactFromFields(fields);
  const place = headerPlace(req);
  return storeMessage(
    db,
    site,
    {
      externalId: null,
      kind: 'chat',
      ts: chat.ts,
      thread,
      from: chat.event === 'form' ? 'form' : (chat.from ?? 'visitor'),
      topic: null,
      topicLabel: null,
      subject: null,
      name: contact.name ?? null,
      email: contact.email ?? null,
      org: contact.org ?? null,
      phone: contact.phone ?? null,
      fields,
      body: chat.text,
      page: chat.page,
      delivery: null,
      provider: null,
      staff: false,
      sid,
      vid: null,
      ip,
      host: hostFromUrl(req.headers.get('origin')) ?? hostFromUrl(req.headers.get('referer')),
      ...place,
    },
    { source: 'browser', ctx },
  );
}

/** A team (operator or bot) line captured in a visitor's browser: shown, but not verified. */
export function isUnverifiedReply(m: Pick<InboxMessage, 'source' | 'from'>): boolean {
  return m.source === 'browser' && (m.from === 'operator' || m.from === 'bot');
}

const limiter = new RateLimiter(600, 60_000);

/** `POST <collector>?kind=message` with the site's server key. */
export async function ingestMessages(req: Request, db: Db | null, ctx?: RequestContext): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, { status: 405, headers: { allow: 'POST' } });
  const key = requestServerKey(req);
  if (!key) return json({ error: 'missing server key' }, { status: 401 });
  if (!db) return json({ error: 'no_database' }, { status: 503 });
  try {
    await assertSchemaReady(db);
    const site = await siteForServerKey(db, key);
    if (!site) return json({ error: 'invalid server key' }, { status: 401 });
    if (!moduleOn(site, 'inbox')) return json({ error: 'not_found', module: 'inbox' }, { status: 404 });
    const named = new URL(req.url, 'http://localhost').searchParams.get('site');
    if (named && named !== site.id) return json({ error: 'key does not belong to this site' }, { status: 403 });
    if (!limiter.take(site.id)) return json({ error: 'too many requests' }, { status: 429 });
    const relay = site.settings.ingest === 'relay';
    const parsed = parseMessages(await readJson(req, MESSAGE_LIMITS.bodyBytes), Date.now(), relay);
    if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
    if (relay && parsed.value.some((m) =>
      m.ip || hasNetworkAddress(JSON.stringify(m)) || (site.settings.relay_messages !== true && (m.name || m.email || m.org || m.phone || m.fields || m.subject || m.body)),
    )) return json({ error: 'personal message data is disabled for this relay site' }, { status: 403 });
    const stored: Array<{ id: string; session_id: string | null; joined_by: InboxMessage['joined_by']; staff: boolean; duplicate: boolean }> = [];
    let rejected = 0;
    for (const m of parsed.value) {
      if (m.page && !pathAllowed(site.settings.paths, m.page)) {
        countPathRejection('message');
        rejected++;
        continue;
      }
      const r = await storeMessage(db, site, m, { source: 'server', ctx });
      stored.push({ id: r.message.id, session_id: r.message.session_id, joined_by: r.message.joined_by, staff: r.message.staff, duplicate: r.duplicate });
    }
    return json({ ok: true, site: site.id, messages: stored, ...(rejected ? { rejected } : {}) });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
    if (err instanceof SchemaNotReadyError) return json({ error: 'schema', message: err.message }, { status: 503 });
    logError('collect:message', err);
    return json({ error: 'internal_error' }, { status: 500 });
  }
}
