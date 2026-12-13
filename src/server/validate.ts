import type { Dwell } from '../protocol.js';
import { scrubErrorData } from '../error-scrub.js';
import type { CollectInvalidDetail } from '../relay-errors.js';

/** Validated, normalized collector payload. Every field is bounded. */
export type CollectInput = {
  vid: string;
  sid: string;
  scid: string | null;
  fpid: string | null;
  refTag: string | null;
  page: string | null;
  referrer: string | null;
  isMobile: boolean | null;
  orientation: 'portrait' | 'landscape' | null;
  events: Array<{ type: string; ts: Date; seq: number | null; data: Record<string, unknown> | null }>;
  summary: {
    /** Page load id; null for trackers that predate per-page summaries. */
    pageviewId: string | null;
    seq: number | null;
    startedAt: Date | null;
    sessionSeconds: number | null;
    activeSeconds: number | null;
    idleSeconds: number | null;
    interactions: number | null;
    firstInteractionSeconds: number | null;
    sections: Dwell[] | null;
    overlays: Dwell[] | null;
    overlaysUnique: number | null;
    pages: string[] | null;
    maxScrollPct: number | null;
  } | null;
  client: { webdriver: boolean; screen: string | null; tz: string | null; lang: string | null };
  internal: boolean;
  /** The browser stores nothing; the collector derives the visitor and session ids. */
  cookieless: boolean;
  /** `persist: 'link'` with a tag not kept yet: cookieless unless the tag names a registered link. */
  linkPending: boolean;
};

export type ChatInput = {
  vid: string;
  sid: string;
  cookieless: boolean;
  linkPending: boolean;
  pageviewId: string | null;
  page: string | null;
  ts: Date;
  event: string;
  from: 'visitor' | 'operator' | 'bot' | null;
  thread: string | null;
  text: string | null;
  fields: Record<string, string | number | boolean> | null;
};

export type ReplayInput = { vid: string; sid: string; chunkSeq: number | null; events: unknown[] };

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
type CollectResult = { ok: true; value: CollectInput } | { ok: false; error: string; detail: CollectInvalidDetail };

export const LIMITS = {
  collectBodyBytes: 64 * 1024,
  replayBodyBytes: 1024 * 1024,
  chatBodyBytes: 16 * 1024,
  chatTextChars: 2000,
  chatFields: 20,
  eventsPerRequest: 200,
  replayEventsPerRequest: 2000,
  eventDataBytes: 2048,
  dwellEntries: 60,
  pages: 50,
  maxSeconds: 60 * 60 * 24,
} as const;

const ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const EVENT_TYPE_RE = /^[A-Za-z][A-Za-z0-9_:.-]{0,63}$/;
// Control characters are never legitimate in the strings we store.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function cleanId(v: unknown): string | null {
  return typeof v === 'string' && ID_RE.test(v) ? v : null;
}

export function cleanString(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(CONTROL_RE, '').trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function int(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function path(v: unknown): string | null {
  const s = cleanString(v, 500);
  if (!s) return null;
  if (s.startsWith('/')) return s;
  // Accept full URLs but keep only path + query.
  try {
    const u = new URL(s);
    return (u.pathname + u.search).slice(0, 500);
  } catch {
    return null;
  }
}

function httpUrl(v: unknown, max: number): string | null {
  const s = cleanString(v, max);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
}

function dwellList(v: unknown): Dwell[] | null {
  if (!Array.isArray(v)) return null;
  const out: Dwell[] = [];
  for (const item of v.slice(0, LIMITS.dwellEntries)) {
    if (!isObject(item)) continue;
    const key = cleanString(item.key, 80);
    const seconds = int(item.seconds, 0, LIMITS.maxSeconds);
    const label = cleanString(item.label, 80);
    if (key && seconds != null) out.push(label && label !== key ? { key, seconds, label } : { key, seconds });
  }
  return out;
}

/** Parse event `data`, dropping anything that is not a small plain object. */
function eventData(v: unknown): Record<string, unknown> | null {
  if (!isObject(v)) return null;
  let encoded: string;
  try {
    encoded = JSON.stringify(v);
  } catch {
    return null;
  }
  if (encoded.length > LIMITS.eventDataBytes) return { truncated: true };
  return JSON.parse(encoded.replace(/\\u0000/g, '')) as Record<string, unknown>;
}

function eventTs(v: unknown, now: number): Date {
  if (typeof v === 'string') {
    const t = Date.parse(v);
    // Accept client clocks within a day in the past / five minutes in the future.
    if (Number.isFinite(t) && t > now - 86_400_000 && t < now + 300_000) return new Date(t);
  }
  return new Date(now);
}

/**
 * The tracker reports every chat widget event as `chat` with `data.event`; it is stored as
 * `chat_<event>` (`chat_click`, `chat_ready`, `chat_open`, `chat_start`, `chat_fail`, ...), and a
 * message as `chat_message` (from the visitor) or `chat_reply` (from an operator or bot), which is
 * what the chat funnel reads. `data` is kept as sent.
 */
export function storedEventType(type: string, data: Record<string, unknown> | null): string {
  if (type !== 'chat' || !data || typeof data.event !== 'string' || !CHAT_EVENTS.has(data.event)) return type;
  if (data.event === 'message') return data.from === 'operator' || data.from === 'bot' ? 'chat_reply' : 'chat_message';
  return `chat_${data.event}`;
}

export function parseCollect(body: unknown, now = Date.now()): CollectResult {
  if (!isObject(body)) return { ok: false, error: 'body must be an object', detail: 'body_shape' };
  const vid = cleanId(body.vid);
  const sid = cleanId(body.sid);
  if (!vid || !sid) return { ok: false, error: 'vid and sid are required', detail: 'body_ids' };

  const rawEvents = Array.isArray(body.events) ? body.events : [];
  if (rawEvents.length > LIMITS.eventsPerRequest) return { ok: false, error: 'too many events', detail: 'events_limit' };
  const events: CollectInput['events'] = [];
  for (const e of rawEvents) {
    if (!isObject(e) || typeof e.type !== 'string' || !EVENT_TYPE_RE.test(e.type)) continue;
    let data = eventData(e.data);
    if (e.type === 'js_error' && data) data = scrubErrorData(data);
    events.push({
      type: storedEventType(e.type, data),
      ts: eventTs(e.ts, now),
      seq: int(e.seq, 0, 2_000_000_000),
      data,
    });
  }

  let summary: CollectInput['summary'] = null;
  if (isObject(body.summary)) {
    const s = body.summary;
    summary = {
      pageviewId: cleanId(s.pageview_id),
      seq: int(s.seq, 0, 2_000_000_000),
      startedAt: typeof s.started_at === 'string' ? eventTs(s.started_at, now) : null,
      sessionSeconds: int(s.session_seconds, 0, LIMITS.maxSeconds),
      activeSeconds: int(s.active_seconds, 0, LIMITS.maxSeconds),
      idleSeconds: int(s.idle_seconds, 0, LIMITS.maxSeconds),
      interactions: int(s.interactions, 0, 1_000_000),
      firstInteractionSeconds: int(s.first_interaction_seconds, 0, LIMITS.maxSeconds),
      sections: dwellList(s.sections),
      overlays: dwellList(s.overlays),
      overlaysUnique: int(s.overlays_unique, 0, 10_000),
      pages: Array.isArray(s.pages)
        ? s.pages.slice(0, LIMITS.pages).map(path).filter((p): p is string => p != null)
        : null,
      maxScrollPct: int(s.max_scroll_pct, 0, 100),
    };
  }

  const c = isObject(body.client) ? body.client : {};
  return {
    ok: true,
    value: {
      vid,
      sid,
      scid: cleanId(body.scid),
      fpid: cleanId(body.fpid),
      refTag: cleanString(body.ref_tag, 120),
      page: path(body.page),
      referrer: httpUrl(body.referrer, 1000),
      isMobile: typeof body.is_mobile === 'boolean' ? body.is_mobile : null,
      orientation: body.orientation === 'portrait' || body.orientation === 'landscape' ? body.orientation : null,
      events,
      summary,
      client: {
        webdriver: c.webdriver === true,
        screen: typeof c.screen === 'string' && /^\d{1,5}x\d{1,5}$/.test(c.screen) ? c.screen : null,
        tz: cleanString(c.tz, 64),
        lang: cleanString(c.lang, 35),
      },
      internal: body.internal === true,
      cookieless: body.cookieless === true,
      linkPending: body.link_pending === true && body.cookieless !== true,
    },
  };
}

const CHAT_EVENTS = new Set(['click', 'ready', 'fail', 'open', 'close', 'start', 'message', 'form']);

/** Chat text keeps its line breaks (control characters other than newline and tab are dropped). */
function chatText(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (!s) return null;
  return s.length > LIMITS.chatTextChars ? s.slice(0, LIMITS.chatTextChars) : s;
}

function chatFields(v: unknown): Record<string, string | number | boolean> | null {
  if (!isObject(v)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v).slice(0, LIMITS.chatFields)) {
    const key = cleanString(k, 60);
    if (!key) continue;
    if (typeof val === 'string') {
      const s = cleanString(val, 500);
      if (s) out[key] = s;
    } else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    else if (typeof val === 'boolean') out[key] = val;
  }
  return Object.keys(out).length ? out : null;
}

export function parseChat(body: unknown, now = Date.now()): Result<ChatInput> {
  if (!isObject(body)) return { ok: false, error: 'body must be an object' };
  const vid = cleanId(body.vid);
  const sid = cleanId(body.sid);
  if (!vid || !sid) return { ok: false, error: 'vid and sid are required' };
  if (typeof body.event !== 'string' || !CHAT_EVENTS.has(body.event)) return { ok: false, error: 'unknown chat event' };
  const from = body.from === 'visitor' || body.from === 'operator' || body.from === 'bot' ? body.from : null;
  const text = chatText(body.text);
  const fields = chatFields(body.fields);
  if (!text && !fields) return { ok: false, error: 'text or fields required' };
  return {
    ok: true,
    value: {
      vid,
      sid,
      cookieless: body.cookieless === true,
      linkPending: body.link_pending === true && body.cookieless !== true,
      pageviewId: cleanId(body.pageview_id),
      page: path(body.page),
      ts: eventTs(body.ts, now),
      event: body.event,
      from,
      thread: cleanString(body.thread, 128),
      text,
      fields,
    },
  };
}

export function parseReplay(body: unknown): Result<ReplayInput> {
  if (!isObject(body)) return { ok: false, error: 'body must be an object' };
  const vid = cleanId(body.vid);
  const sid = cleanId(body.sid);
  if (!vid || !sid) return { ok: false, error: 'vid and sid are required' };
  if (!Array.isArray(body.events)) return { ok: false, error: 'events must be an array' };
  if (body.events.length > LIMITS.replayEventsPerRequest) return { ok: false, error: 'too many replay events' };
  // rrweb events are objects with a numeric `type` and `timestamp`; drop anything else.
  const events = body.events.filter(
    (e) => isObject(e) && typeof e.type === 'number' && typeof e.timestamp === 'number',
  );
  return { ok: true, value: { vid, sid, chunkSeq: int(body.chunk_seq, 0, 1_000_000), events } };
}
