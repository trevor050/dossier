import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

/**
 * Cloudflare Access
 * -----------------
 * When the dashboard sits behind a Cloudflare Access application, Cloudflare adds a
 * signed JWT to every request in the `Cf-Access-Jwt-Assertion` header. The header is
 * never trusted as is: the token must be RS256-signed by a key from the team's JWKS
 * (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`), issued by that team,
 * for this application's audience tag, and within its validity window.
 */

export const ACCESS_HEADER = 'cf-access-jwt-assertion';
/** Allowed clock difference with Cloudflare, in seconds. */
const LEEWAY_SECONDS = 60;
/** Keys are refetched after this long, or sooner when a token names an unknown key id. */
const JWKS_TTL_MS = 60 * 60_000;
/** An unknown key id refetches at most this often (a forged kid cannot hammer Cloudflare). */
const JWKS_MIN_REFRESH_MS = 30_000;

export type AccessConfig = {
  /** `myteam.cloudflareaccess.com` (with or without https://). */
  teamDomain: string;
  /** Application audience (AUD) tags; the token must carry one of them. */
  audiences: string[];
  /** Lowercased emails or `@domain` entries. Empty = any identity the Access policy let through. */
  allowedEmails: string[];
};

export type AccessIdentity = { email: string | null; sub: string | null; serviceToken: boolean };

export class AccessError extends Error {}

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export function teamOrigin(teamDomain: string): string {
  const raw = teamDomain.trim().toLowerCase();
  const host = raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  // Plain http only for a loopback issuer (local testing); a real Access team is always https.
  if (raw.startsWith('http://') && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return `http://${host}`;
  return `https://${host}`;
}

type CachedKeys = { keys: Map<string, KeyObject>; fetchedAt: number; lastAttempt: number };

/** JWKS cache per team. One instance per process is enough. */
export class JwksCache {
  private teams = new Map<string, CachedKeys>();
  private inflight = new Map<string, Promise<void>>();

  constructor(private readonly fetcher: Fetcher = (url) => fetch(url, { signal: AbortSignal.timeout(5000) })) {}

  async key(teamDomain: string, kid: string, now = Date.now()): Promise<KeyObject | null> {
    const origin = teamOrigin(teamDomain);
    let entry = this.teams.get(origin);
    const stale = !entry || now - entry.fetchedAt > JWKS_TTL_MS;
    const unknown = entry && !entry.keys.has(kid) && now - entry.lastAttempt > JWKS_MIN_REFRESH_MS;
    if (stale || unknown) {
      await this.refresh(origin, now).catch((err) => {
        // Keep serving cached keys when Cloudflare is briefly unreachable.
        if (!this.teams.get(origin)) throw err;
      });
      entry = this.teams.get(origin);
    }
    return entry?.keys.get(kid) ?? null;
  }

  private refresh(origin: string, now: number): Promise<void> {
    const running = this.inflight.get(origin);
    if (running) return running;
    const prev = this.teams.get(origin);
    if (prev) prev.lastAttempt = now;
    const job = (async () => {
      const res = await this.fetcher(`${origin}/cdn-cgi/access/certs`);
      if (!res.ok) throw new AccessError(`could not fetch Access keys: HTTP ${res.status}`);
      const body = (await res.json()) as { keys?: unknown };
      const keys = new Map<string, KeyObject>();
      for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
        const k = jwk as JsonWebKey & { kid?: string; kty?: string; alg?: string; use?: string };
        if (!k.kid || k.kty !== 'RSA' || (k.alg && k.alg !== 'RS256') || (k.use && k.use !== 'sig')) continue;
        try {
          keys.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
        } catch {
          // skip malformed keys
        }
      }
      if (!keys.size) throw new AccessError('Access key set has no RS256 keys');
      this.teams.set(origin, { keys, fetchedAt: now, lastAttempt: now });
    })().finally(() => this.inflight.delete(origin));
    this.inflight.set(origin, job);
    return job;
  }
}

function b64urlJson(part: string): Record<string, unknown> {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new AccessError('malformed token');
}

/** Verify an Access JWT. Throws AccessError with the reason when it is not acceptable. */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  jwks: JwksCache,
  now = Date.now(),
): Promise<AccessIdentity> {
  if (!config.teamDomain || !config.audiences.length) throw new AccessError('Cloudflare Access is not configured');
  if (token.length > 8192) throw new AccessError('token too long');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new AccessError('malformed token');
  const [h, p, sig] = parts as [string, string, string];
  const header = b64urlJson(h);
  if (header.alg !== 'RS256') throw new AccessError('unexpected algorithm');
  if (typeof header.kid !== 'string' || !header.kid) throw new AccessError('missing key id');

  const key = await jwks.key(config.teamDomain, header.kid, now);
  if (!key) throw new AccessError('unknown signing key');
  const ok = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'));
  if (!ok) throw new AccessError('bad signature');

  const claims = b64urlJson(p);
  const nowS = now / 1000;
  if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_SECONDS < nowS) throw new AccessError('token expired');
  if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_SECONDS > nowS) throw new AccessError('token not yet valid');
  if (typeof claims.iat === 'number' && claims.iat - LEEWAY_SECONDS > nowS) throw new AccessError('token issued in the future');
  if (claims.iss !== teamOrigin(config.teamDomain)) throw new AccessError('wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.some((a) => typeof a === 'string' && config.audiences.includes(a))) throw new AccessError('wrong audience');

  const email = typeof claims.email === 'string' && claims.email ? claims.email.toLowerCase() : null;
  const serviceToken = !email && typeof claims.common_name === 'string';
  if (config.allowedEmails.length) {
    if (!email) throw new AccessError('identity has no email');
    const domain = email.slice(email.lastIndexOf('@'));
    if (!config.allowedEmails.includes(email) && !config.allowedEmails.includes(domain)) throw new AccessError('email not allowed');
  }
  return { email, sub: typeof claims.sub === 'string' ? claims.sub : null, serviceToken };
}

/** The process-wide key cache used by the admin handler. */
export const defaultJwks = new JwksCache();
