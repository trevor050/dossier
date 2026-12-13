import { createHash } from 'node:crypto';

export const COOKIELESS_SESSION_GAP_MINUTES = 30;

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function previousUtcDay(now: Date): string {
  return utcDay(new Date(now.getTime() - 86_400_000));
}

/** The default site keys by host for compatibility with the first collector. */
export function cookielessSiteKey(site: string, host: string): string {
  return site === 'default' ? host : `site:${site}`;
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('base64url');
}

/** Visitor id for a cookieless visit. Prefixed so it can never collide with a browser-made id. */
export function cookielessVid(salt: string, host: string, ip: string, userAgent: string): string {
  return `cl_${digest(salt, host.toLowerCase(), ip, userAgent).slice(0, 24)}`;
}

/** A new cookieless session is deterministic within its half-hour bucket. */
export function cookielessBucketSid(vid: string, now: Date): string {
  const bucket = Math.floor(now.getTime() / (COOKIELESS_SESSION_GAP_MINUTES * 60_000));
  return `cs_${digest(vid, String(bucket)).slice(0, 24)}`;
}

export function isCookielessVid(value: unknown): value is string {
  return typeof value === 'string' && /^cl_[\w-]{24}$/.test(value);
}

/** Derive both days' candidate IDs. Only the collector can check for an active session. */
export function cookielessCandidates(salt: string, previousSalt: string | null, key: string, ip: string, ua: string, now: Date) {
  const vid = cookielessVid(salt, key, ip, ua);
  const previousVid = previousSalt === null ? null : cookielessVid(previousSalt, key, ip, ua);
  return { vid, sid: cookielessBucketSid(vid, now), previousVid: previousVid === vid ? null : previousVid };
}

/** Preserve the page-view nonce's role in rollups without keeping the browser's original ID. */
export function relayPageviewId(scope: string, pageview: string): string {
  return `pv_${digest('dossier-relay-pageview', scope, pageview).slice(0, 24)}`;
}

export function normalizeIp(raw: string): string | null {
  let ip = raw.trim();
  if (!ip) return null;
  if (ip.startsWith('::ffff:') && ip.includes('.')) ip = ip.slice(7);
  if (ip.length > 64) return null;
  if (!/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  return ip.toLowerCase();
}

/** The part of an address that identifies a network. Null when it does not parse. */
export function networkOf(ip: string): string | null {
  const v = ip.trim().toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v.split('.').every((n) => Number(n) <= 255) ? v : null;
  if (!v.includes(':')) return null;
  const groups = expandV6(v);
  return groups ? `${groups.slice(0, 4).join(':')}::/64` : null;
}

function expandV6(ip: string): string[] | null {
  let v = ip;
  const zone = v.indexOf('%');
  if (zone >= 0) v = v.slice(0, zone);
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    v = `${v.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = v.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16).toString(16));
}

export function hashNetwork(salt: string, network: string): string {
  return `nh_${digest(salt, network).slice(0, 22)}`;
}
