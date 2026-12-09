import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { normalizeIp, type Handler } from './http.js';

export type NodeListenerOptions = {
  /**
   * Where the client IP comes from.
   * - `false` (default): the socket's remote address.
   * - `true`: X-Real-IP, else X-Forwarded-For as below.
   * - a header name, e.g. `cf-connecting-ip`: that header, falling back to the socket address
   *   when a request arrives without it.
   * X-Forwarded-For is read from the right: proxies append the address they received from, so
   * with `trustedHops` proxies in front the client is the entry `trustedHops` from the end.
   * Entries to its left are whatever the client sent and are ignored.
   * Only trust a header your own proxy sets and overwrites, and only expose Dossier through that
   * proxy, or clients can pick their IP.
   */
  trustProxy?: boolean | string;
  /** Proxies that append to X-Forwarded-For in front of this server. Default 1. */
  trustedHops?: number;
  /** Receives background work (notifications) so a server can wait for it on shutdown. */
  waitUntil?: (promise: Promise<unknown>) => void;
};

/** Normalize a `--trust-proxy` / DOSSIER_TRUST_PROXY value. */
export function parseTrustProxy(value: string | boolean | undefined | null): boolean | string {
  if (value === true || value === false) return value;
  const v = String(value ?? '').trim().toLowerCase();
  if (!v || ['0', 'false', 'off', 'no'].includes(v)) return false;
  if (['1', 'true', 'on', 'yes'].includes(v)) return true;
  if (!/^[a-z0-9-]{1,64}$/.test(v)) throw new Error(`invalid trust-proxy header "${value}"`);
  return v;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw.join(',') : raw;
}

/** The client entry of an X-Forwarded-For list: `hops` from the right (1 = the last, added by the nearest proxy). */
export function forwardedFor(value: string | undefined, hops = 1): string | null {
  if (!value) return null;
  const list = value.split(',').map((v) => v.trim()).filter(Boolean);
  const entry = list[list.length - Math.max(1, Math.trunc(hops))];
  return entry ? normalizeIp(entry) : null;
}

export function nodeClientIp(req: IncomingMessage, trustProxy: boolean | string = false, trustedHops = 1): string | undefined {
  if (typeof trustProxy === 'string') {
    const ip =
      trustProxy === 'x-forwarded-for'
        ? forwardedFor(headerValue(req, trustProxy), trustedHops)
        : normalizeIp(headerValue(req, trustProxy)?.split(',')[0] ?? '');
    if (ip) return ip;
  } else if (trustProxy) {
    const ip = normalizeIp(headerValue(req, 'x-real-ip') ?? '') ?? forwardedFor(headerValue(req, 'x-forwarded-for'), trustedHops);
    if (ip) return ip;
  }
  return req.socket.remoteAddress ?? undefined;
}

/** Adapt a Web `Request -> Response` handler to Node's `http` server. */
export function toNodeListener(handler: Handler, opts: NodeListenerOptions = {}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const proto = (opts.trustProxy && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]) || 'http';
      const url = new URL(req.url ?? '/', `${proto}://${req.headers.host ?? 'localhost'}`);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value == null) continue;
        if (Array.isArray(value)) for (const v of value) headers.append(key, v);
        else headers.set(key, value);
      }
      const method = req.method ?? 'GET';
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const request = new Request(url, {
        method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>) : undefined,
        ...(hasBody ? { duplex: 'half' } : {}),
      } as RequestInit);

      const ip = nodeClientIp(req, opts.trustProxy ?? false, opts.trustedHops ?? 1);
      const response = await handler(request, { ...(ip ? { ip } : {}), ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}) });

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        if (key === 'set-cookie') return;
        res.setHeader(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      if (!response.body || method === 'HEAD') {
        res.end();
        return;
      }
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      console.error('[dossier] request failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  };
}
