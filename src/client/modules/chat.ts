/**
 * Chat widget events (`chat()`): counted as `chat` events, and with `chatCapture` the message
 * text and pre-chat form fields are posted to the collector's inbox (`?kind=chat`).
 *
 * Lazy tracker module: loaded at start with `chatCapture: true`, otherwise on the first `chat()`
 * call. The core snapshots everything time- or state-dependent when `chat()` is called.
 */
import type { ChatEvent } from '../core.js';
import { trimLong, withQuery } from '../util.js';
import type { Track } from './types.js';

/** One `chat()` call as the core saw it. */
export type ChatCall = {
  e: ChatEvent;
  /** When `chat()` was called. */
  at: number;
  /** The visitor's active ms at that moment. */
  active: number;
  page: string;
  pageviewId: string;
  /** The tracker's persistence state then: `{}`, `{ link_pending: true }` or `{ cookieless: true }`. */
  ids: Record<string, boolean>;
};

export type ChatContext = {
  track: Track;
  /** Text and fields may be sent: `chatCapture: true` and no host transport. */
  capture: boolean;
  endpoint: string;
  vid: string;
  sid: string;
  post(url: string, body: string): void;
  /** The core's opt-out check (it owns the opt-out cookie setting). */
  optedOut(): boolean;
};

const CHAT_EVENTS: readonly string[] = ['click', 'ready', 'fail', 'open', 'close', 'start', 'message', 'form'];
const CHAT_FROM: readonly string[] = ['visitor', 'operator', 'bot'];

function chatFields(v: unknown): Record<string, string | number | boolean> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
    const key = k.slice(0, 60);
    if (typeof val === 'string') out[key] = val.slice(0, 500);
    else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    else if (typeof val === 'boolean') out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

export function chat(ctx: ChatContext): (call: ChatCall) => void {
  let clickAt: number | null = null;
  const url = withQuery(ctx.endpoint, { kind: 'chat' });
  return ({ e, at, active, page, pageviewId, ids }) => {
    if (!CHAT_EVENTS.includes(e.event)) return;
    const from = e.from && CHAT_FROM.includes(e.from) ? e.from : undefined;
    const data: Record<string, unknown> = { event: e.event };
    if (from) data.from = from;
    if (e.event === 'click') {
      clickAt = at;
      data.engaged_ms = Math.round(active);
    } else if ((e.event === 'ready' || e.event === 'fail') && clickAt != null) {
      data.ms = at - clickAt;
    }
    if (e.reason) data.reason = trimLong(String(e.reason), 80);
    ctx.track('chat', data, at);

    // Text and form fields go to the inbox only when the site asked for it, as their own request.
    const text = typeof e.text === 'string' ? e.text.slice(0, 2000) : undefined;
    const fields = chatFields(e.fields);
    if (!ctx.capture || (!text && !fields) || ctx.optedOut()) return;
    const body = {
      vid: ctx.vid,
      sid: ctx.sid,
      ...ids,
      pageview_id: pageviewId,
      page,
      ts: new Date(at).toISOString(),
      event: e.event,
      ...(from ? { from } : {}),
      ...(typeof e.thread === 'string' && e.thread ? { thread: e.thread.slice(0, 128) } : {}),
      ...(text ? { text } : {}),
      ...(fields ? { fields } : {}),
    };
    ctx.post(url, JSON.stringify(body));
  };
}
