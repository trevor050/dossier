import { createHash } from 'node:crypto';
import { dailySalt, existingSalt, NETWORK_SALT_SCOPE, utcDay } from './cookieless.js';
import type { Db } from './db.js';

/**
 * Daily network hashes and team networks
 * --------------------------------------
 * A "network" is the client's public address: the full IPv4 address, or the /64 of
 * an IPv6 address (devices rotate privacy addresses inside their /64). Its daily hash
 * is `nh_` + sha256(instance salt of the UTC day, network), the salt being the
 * `_network` row of `dossier_site_salts`. Salts older than yesterday are deleted, after
 * which a stored hash can no longer be tied to an address, and the same network gets
 * a different hash every day.
 *
 * The hash is instance-wide (not per site) on purpose: it is what lets a network
 * seen on a team site, or on a dashboard request authenticated by Cloudflare Access,
 * be recognized on every other site of the instance for the rest of that UTC day.
 * It is never used to join visitors across sites.
 */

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
  return `nh_${createHash('sha256').update(`${salt}\u0000${network}`).digest('base64url').slice(0, 22)}`;
}

/** Today's (UTC) network hash for an IP, creating the day's salt when needed. */
export async function networkHash(db: Db, ip: string | null, now = new Date()): Promise<string | null> {
  const network = ip ? networkOf(ip) : null;
  if (!network) return null;
  return hashNetwork(await dailySalt(db, now, NETWORK_SALT_SCOPE), network);
}

/**
 * Network hashes of an IP for each UTC day touched by [from, to], using only salts
 * that still exist (never recreating a deleted one). Used to match a server event
 * against sessions that may have started the day before.
 */
export async function networkHashesBetween(db: Db, ip: string | null, from: Date, to: Date): Promise<string[]> {
  const network = ip ? networkOf(ip) : null;
  if (!network) return [];
  const days = new Set<string>();
  for (let t = from.getTime(); t <= to.getTime(); t += 86_400_000) days.add(utcDay(new Date(t)));
  days.add(utcDay(to));
  const out: string[] = [];
  const today = utcDay();
  for (const day of days) {
    const salt = day === today ? await dailySalt(db, new Date(), NETWORK_SALT_SCOPE) : await existingSalt(db, day, NETWORK_SALT_SCOPE);
    if (salt) out.push(hashNetwork(salt, network));
  }
  return out;
}

/** The IP's network hash for the UTC day of `at`, or null when that day's salt no longer exists (or the IP does not parse). */
export async function networkHashOn(db: Db, ip: string | null, at: Date): Promise<string | null> {
  const network = ip ? networkOf(ip) : null;
  if (!network) return null;
  const day = utcDay(at);
  const salt = day === utcDay() ? await dailySalt(db, new Date(), NETWORK_SALT_SCOPE) : await existingSalt(db, day, NETWORK_SALT_SCOPE);
  return salt ? hashNetwork(salt, network) : null;
}

const marked = new Map<string, number>();

/**
 * Record `netHash` as a team network for today and flag what it already sent today,
 * on every site. Returns true when the network was newly marked.
 */
export async function markTeamNetwork(db: Db, netHash: string, source: string, now = new Date()): Promise<boolean> {
  const day = utcDay(now);
  const memo = `${day}|${netHash}`;
  if (marked.has(memo)) return false;
  const { rows } = await db.query(
    `INSERT INTO team_networks (day, net_hash, source) VALUES ($1::date, $2, $3) ON CONFLICT (day, net_hash) DO NOTHING RETURNING net_hash`,
    [day, netHash, source.slice(0, 80)],
  );
  if (marked.size > 5000) marked.clear();
  marked.set(memo, now.getTime());
  if (!rows.length) return false;
  // A daily hash only ever occurs on its own day, so this touches exactly that day's traffic. Events
  // carry the hash of the request that sent them, so a session that started yesterday only has
  // today's events flagged; the session itself is flagged because it had team activity.
  await db.query(`UPDATE events SET staff = true WHERE net_hash = $1 AND staff = false`, [netHash]);
  await db.query(
    `UPDATE sessions SET staff = true
      WHERE staff = false AND (net_hash = $1 OR sid IN (SELECT sid FROM events WHERE net_hash = $1 AND sid IS NOT NULL))`,
    [netHash],
  );
  return true;
}

export async function isTeamNetwork(db: Db, netHash: string | null): Promise<boolean> {
  if (!netHash) return false;
  const { rows } = await db.query(`SELECT 1 FROM team_networks WHERE net_hash = $1 LIMIT 1`, [netHash]);
  return rows.length > 0;
}

/** Forget the in-memory "already marked" set (tests). */
export function clearTeamMemo(): void {
  marked.clear();
}
