import { detectFormat } from '../notify.js';
import type { Message } from './compose.js';
import { chunks, clean, ntfyCap, slack } from './escape.js';
import type { ActionSpec, ActionType } from './spec.js';

/**
 * Channels
 * --------
 * A message becomes one stored payload per action (the request bodies, WITHOUT the URL,
 * topic or token, which are read from the environment only when sending). The payload is
 * what the delivery log shows, what shadow mode records, and what a retry re-sends, so a
 * retry never recomposes (and never duplicates the Discord pieces already delivered:
 * `done` counts them).
 */

export type Env = Record<string, string | undefined>;
export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export type Payload = {
  type: ActionType;
  detail: 'full' | 'minimal';
  /** Request bodies in order. */
  bodies: Array<Record<string, unknown>>;
  /** Bodies already delivered (a retry continues after them). */
  done: number;
};

export const SEND_TIMEOUT_MS = 10_000;
const USER_AGENT = 'dossier-alerts/1.0';

/** auto detail: minimal on the public ntfy.sh server (anyone who guesses the topic reads it), full elsewhere. */
export function detailFor(action: ActionSpec, msg: Message, env: Env): 'full' | 'minimal' {
  if (action.detail === 'full' || action.detail === 'minimal') return action.detail;
  const forced = msg.detail?.[action.type];
  if (action.type === 'ntfy') {
    const host = hostOf(env[action.url_env]);
    if (host === 'ntfy.sh' || host === 'www.ntfy.sh') return 'minimal';
  }
  return forced ?? 'full';
}

function hostOf(url: string | undefined): string | null {
  try {
    return url ? new URL(url).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function buildPayload(action: ActionSpec, msg: Message, env: Env): Payload {
  const detail = detailFor(action, msg, env);
  const text = detail === 'full' ? msg.full : msg.minimal;
  if (action.type === 'discord') {
    const content = detail === 'full' ? msg.discord : `**${clean(msg.title)}**\n${clean(text)}`;
    return { type: 'discord', detail, done: 0, bodies: chunks(content).map((c) => ({ content: c, allowed_mentions: { parse: [] } })) };
  }
  if (action.type === 'ntfy') {
    return {
      type: 'ntfy', detail, done: 0,
      bodies: [{
        title: clean(msg.title), message: ntfyCap(clean(text)), priority: msg.priority ?? (msg.urgent ? 5 : 4),
        tags: msg.tags ?? ['fire'], ...(msg.link.startsWith('http') ? { click: msg.link } : {}),
      }],
    };
  }
  // Generic webhook: Discord and Slack URLs get their own shapes, anything else JSON.
  const format = detectFormat(env[action.url_env] ?? '');
  if (format === 'discord') {
    const content = detail === 'full' ? msg.discord : `**${clean(msg.title)}**\n${clean(text)}`;
    return { type: 'webhook', detail, done: 0, bodies: chunks(content).map((c) => ({ content: c, allowed_mentions: { parse: [] } })) };
  }
  if (format === 'slack') return { type: 'webhook', detail, done: 0, bodies: [{ text: slack(`*${msg.title}*\n${text}`) }] };
  return {
    type: 'webhook', detail, done: 0,
    bodies: [{ title: clean(msg.title), text: clean(text), urgent: msg.urgent, kind: msg.kind, link: msg.link }],
  };
}

export type SendResult = { ok: true } | { ok: false; error: string; retryAfterMs?: number; permanent: boolean; done: number };

/** Scrub anything secret (URL, topic, token) out of an error before it is stored or logged. */
function redact(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  return out.replace(/https?:\/\/\S+/g, '[url]').slice(0, 300);
}

/** Deliver a payload's remaining bodies. Never throws. */
export async function sendPayload(action: ActionSpec, payload: Payload, env: Env, fetchFn: FetchFn): Promise<SendResult> {
  const url = env[action.url_env];
  const token = action.token_env ? env[action.token_env] : undefined;
  let done = payload.done;
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, error: `${action.url_env} is not set to an http(s) URL`, permanent: false, done };
  let target = url;
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': USER_AGENT };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    for (; done < payload.bodies.length; done++) {
      let body = payload.bodies[done]!;
      if (payload.type === 'ntfy') {
        // JSON publishing: POST to the server root with the topic in the body.
        const u = new URL(url);
        const parts = u.pathname.replace(/\/+$/, '').split('/');
        const topic = parts.pop() ?? '';
        target = `${u.origin}${parts.join('/')}/`;
        body = { topic, ...body };
      }
      const res = await fetchFn(target, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        const retryAfter = Number(res.headers.get('retry-after'));
        const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        return {
          ok: false, error: redact(`HTTP ${res.status}${detail ? ` ${detail}` : ''}`, [url, token]), permanent, done,
          ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: Math.min(retryAfter * 1000, 3_600_000) } : {}),
        };
      }
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { ok: false, error: redact(msg, [url, token]), permanent: false, done };
  }
}

/** Retry delay after `attempts` failures: 1, 2, 4 ... minutes, at most 30. */
export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
}
export const MAX_ATTEMPTS = 8;
