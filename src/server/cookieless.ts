import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { COOKIELESS_SESSION_GAP_MINUTES, cookielessBucketSid, previousUtcDay, utcDay } from './cookieless-ids.js';

export { cookielessVid, utcDay } from './cookieless-ids.js';

/**
 * Cookieless identity
 * -------------------
 * A browser that stores nothing (`persist: 'none'`, or an untagged `persist: 'link'`
 * visit) cannot carry ids between page loads, so the collector derives them:
 *
 *   visitor id = hash(salt of the site and day + site key + IP + user agent)
 *
 * The site key is the request's host for the `default` site (as in 0.3) and the
 * site id for every other site, so a site with several hosts keeps one id per visitor.
 * Salts are per site, so ids can never match across sites: the `default` site keeps the
 * 0.3 table `dossier_salts` (one row per day, so a 0.3 collector can still upsert it), every
 * other site and the `_network` scope use `dossier_site_salts` (site_id, day).
 *   session id = the visitor's session active in the last 30 minutes, else a new one
 *
 * The salt is random, kept only in the database and in memory, and replaced every
 * UTC day. Salts older than yesterday are deleted, so after that nobody (including
 * the operator) can recompute which IP and browser produced a stored hash. While
 * yesterday's salt is retained, requests can continue an existing visitor of that day.
 */

export { COOKIELESS_SESSION_GAP_MINUTES } from './cookieless-ids.js';
const SALT_KEEP_DAYS = 1;

const cache = new Map<string, string>();

/** Salt scope for instance-wide network hashes (team networks, server event joins). Not a valid site id. */
export const NETWORK_SALT_SCOPE = '_network';

/**
 * Today's salt for a site (or NETWORK_SALT_SCOPE), created on first use. Older salts are
 * deleted lazily, when a new day's salt is made.
 */
export async function dailySalt(db: Db, now = new Date(), scope = 'default'): Promise<string> {
  const day = utcDay(now);
  const key = `${scope}|${day}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const fresh = randomBytes(32).toString('base64url');
  const { rows: created } =
    scope === 'default'
      ? await db.query<{ salt: string }>(
          `INSERT INTO dossier_salts (day, salt) VALUES ($1::date, $2) ON CONFLICT (day) DO NOTHING RETURNING salt`,
          [day, fresh],
        )
      : await db.query<{ salt: string }>(
          `INSERT INTO dossier_site_salts (site_id, day, salt) VALUES ($1, $2::date, $3) ON CONFLICT (site_id, day) DO NOTHING RETURNING salt`,
          [scope, day, fresh],
        );
  if (created.length) await deleteOldSalts(db, day);
  const salt = created[0]?.salt ?? (await readSalt(db, day, scope));
  if (!salt) throw new Error('could not create the daily salt');
  // Hold at most the last two days in memory (server events may be hashed for yesterday).
  const yesterday = previousUtcDay(now);
  for (const k of cache.keys()) if (!k.endsWith(day) && !k.endsWith(yesterday)) cache.delete(k);
  cache.set(key, salt);
  return salt;
}

async function readSalt(db: Db, day: string, scope: string): Promise<string | null> {
  const { rows } =
    scope === 'default'
      ? await db.query<{ salt: string }>(`SELECT salt FROM dossier_salts WHERE day = $1::date`, [day])
      : await db.query<{ salt: string }>(`SELECT salt FROM dossier_site_salts WHERE site_id = $1 AND day = $2::date`, [scope, day]);
  return rows[0]?.salt ?? null;
}

/** Delete salts older than yesterday, in both tables. */
export async function deleteOldSalts(db: Db, day = utcDay()): Promise<void> {
  await db.query(`DELETE FROM dossier_salts WHERE day < $1::date - $2::int`, [day, SALT_KEEP_DAYS]);
  await db.query(`DELETE FROM dossier_site_salts WHERE day < $1::date - $2::int`, [day, SALT_KEEP_DAYS]);
}

/** Yesterday's (or any kept day's) salt if it still exists. Never creates one: a deleted salt stays deleted. */
export async function existingSalt(db: Db, day: string, scope: string): Promise<string | null> {
  const key = `${scope}|${day}`;
  const hit = cache.get(key);
  if (hit) return hit;
  return readSalt(db, day, scope);
}

/** Forget in-memory salts (tests, and after the table is wiped). */
export function clearSaltCache(): void {
  cache.clear();
}

/** Reuse yesterday's visitor on this site, keeping its active session when there is one. */
export async function previousCookielessIds(db: Db, siteId: string, vid: string | null, now: Date): Promise<{ vid: string; sid: string } | null> {
  if (!vid) return null;
  const activeAfter = new Date(now.getTime() - COOKIELESS_SESSION_GAP_MINUTES * 60_000);
  const { rows } = await db.query<{ sid: string | null }>(
    `SELECT (SELECT s.sid FROM sessions s
              WHERE s.vid = v.vid AND s.site_id = v.site_id AND s.cookieless AND s.updated_at > $3::timestamptz
              ORDER BY s.updated_at DESC, s.sid LIMIT 1) AS sid
     FROM visitors v WHERE v.vid = $1 AND v.site_id = $2 AND v.cookieless`,
    [vid, siteId, activeAfter.toISOString()],
  );
  return rows[0] ? { vid, sid: rows[0].sid ?? cookielessBucketSid(vid, now) } : null;
}

/**
 * The session for a cookieless visitor: the one it was active in within the gap, or a
 * new id. A new id is a function of the visitor and the half-hour bucket, so two
 * requests racing to open the same session agree on it.
 */
export async function cookielessSid(db: Db, vid: string, now = new Date()): Promise<string> {
  // Cookieless vids are per site (salted per site), so this lookup cannot cross sites.
  const { rows } = await db.query<{ sid: string }>(
    `SELECT sid FROM sessions
      WHERE vid = $1 AND updated_at > NOW() - ($2::int * INTERVAL '1 minute')
      ORDER BY updated_at DESC LIMIT 1`,
    [vid, COOKIELESS_SESSION_GAP_MINUTES],
  );
  if (rows[0]) return rows[0].sid;
  return cookielessBucketSid(vid, now);
}
