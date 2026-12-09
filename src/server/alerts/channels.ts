import { detectFormat } from '../notify.js';
import type { Message } from './compose.js';
import { chunks, clean, md, mdLines, ntfyCap, slack } from './escape.js';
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
    const content = detail === 'full' ? msg.discord : `**${md(msg.title)}**\n${mdLines(text)}`;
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
    const content = detail === 'full' ? msg.discord : `**${md(msg.title)}**\n${mdLines(text)}`;
    return { type: 'webhook', detail, done: 0, bodies: chunks(content).map((c) => ({ content: c, allowed_mentions: { parse: [] } })) };
  }
  if (format === 'slack') return { type: 'webhook', detail, done: 0, bodies: [{ text: slack(`*${msg.title}*\n${text}`) }] };
  return {
    type: 'webhook', detail, done: 0,
    bodies: [{ title: clean(msg.title), text: clean(text), urgent: msg.urgent, kind: msg.kind, link: msg.link }],
  };
}

export type SendResult = { ok: true } | { ok: false; error: string; retryAfterMs?: number; permanent: boolean; done: number };

/**
 * Every secret-bearing piece of a channel's configuration: the whole URL, its origin-less forms,
 * each path segment (ntfy topic, Discord webhook id and token), query values, user info and the
 * bearer token. Short pieces (under 4 characters) cannot be told apart from ordinary text and are
 * left alone; they carry no secret on their own.
 */
export function secretParts(url: string | undefined, token: string | undefined): string[] {
  const parts = new Set<string>();
  const add = (v: string | null | undefined) => {
    if (v && v.length >= 4) {
      parts.add(v);
      try {
        const dec = decodeURIComponent(v);
        if (dec.length >= 4) parts.add(dec);
      } catch {
        /* not URI-encoded */
      }
    }
  };
  add(token);
  if (url) {
    add(url);
    try {
      const u = new URL(url);
      add(u.host + u.pathname);
      add(u.pathname);
      for (const seg of u.pathname.split('/')) add(seg);
      for (const v of u.searchParams.values()) add(v);
      add(u.username);
      add(u.password);
    } catch {
      /* not a URL: the whole string is already covered */
    }
  }
  // Longest first, so a whole URL is replaced before its pieces.
  return [...parts].sort((a, b) => b.length - a.length);
}

/** Replace every secret part (case-insensitive), then any remaining URL, BEFORE truncating. */
export function redact(text: string, secrets: readonly string[], max = 160): string {
  let out = text;
  for (const s of secrets) out = out.replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[redacted]');
  out = out.replace(/https?:\/\/\S+/gi, '[url]').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

/** Stored error: a fixed class plus a short, redacted snippet of what the server said. */
function errorText(kind: string, detail: string, secrets: readonly string[]): string {
  const snippet = redact(detail, secrets, 120);
  return snippet ? `${kind}: ${snippet}` : kind;
}

/** Deliver a payload's remaining bodies. Never throws. */
export async function sendPayload(action: ActionSpec, payload: Payload, env: Env, fetchFn: FetchFn): Promise<SendResult> {
  const url = env[action.url_env];
  const token = action.token_env ? env[action.token_env] : undefined;
  let done = payload.done;
  const secrets = secretParts(url, token);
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
        // Read a bounded amount; redaction happens on the full read text, truncation after it.
        const detail = (await res.text().catch(() => '')).slice(0, 4000);
        const retryAfter = Number(res.headers.get('retry-after'));
        const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        return {
          ok: false, error: errorText(`HTTP ${res.status}`, detail, secrets), permanent, done,
          ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: Math.min(retryAfter * 1000, 3_600_000) } : {}),
        };
      }
    }
    return { ok: true };
  } catch (err) {
    const kind = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network error';
    return { ok: false, error: errorText(kind, err instanceof Error ? err.message : String(err), secrets), permanent: false, done };
  }
}

/** Retry delay after `attempts` failures: 1, 2, 4 ... minutes, at most 30. */
export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
}
export const MAX_ATTEMPTS = 8;
