import { hashNetwork, networkOf } from './cookieless-ids.js';
import { dailySalt, existingSalt, NETWORK_SALT_SCOPE, utcDay } from './cookieless.js';
import type { Db } from './db.js';

export { hashNetwork, networkOf } from './cookieless-ids.js';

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
