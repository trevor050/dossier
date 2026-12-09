import { createHash, randomBytes } from 'node:crypto';
import type { Db } from './db.js';

/**
 * Cookieless identity
 * -------------------
 * A browser that stores nothing (`persist: 'none'`, or an untagged `persist: 'link'`
 * visit) cannot carry ids between page loads, so the collector derives them:
 *
 *   visitor id = hash(salt of the day + site host + IP + user agent)
 *   session id = the visitor's session active in the last 30 minutes, else a new one
 *
 * The salt is random, kept only in the database and in memory, and replaced every
 * UTC day. Salts older than yesterday are deleted, so after that nobody (including
 * the operator) can recompute which IP and browser produced a stored hash, and the
 * same person gets a new visitor id every day.
 */

export const COOKIELESS_SESSION_GAP_MINUTES = 30;
const SALT_KEEP_DAYS = 1;

const cache = new Map<string, string>();

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Today's salt, created on first use. Older salts are deleted lazily, when a new day's salt is made. */
export async function dailySalt(db: Db, now = new Date()): Promise<string> {
  const day = utcDay(now);
  const hit = cache.get(day);
  if (hit) return hit;
  const { rows: created } = await db.query<{ salt: string }>(
    `INSERT INTO dossier_salts (day, salt) VALUES ($1::date, $2) ON CONFLICT (day) DO NOTHING RETURNING salt`,
    [day, randomBytes(32).toString('base64url')],
  );
  if (created.length) {
    await db.query(`DELETE FROM dossier_salts WHERE day < $1::date - $2::int`, [day, SALT_KEEP_DAYS]);
  }
  const salt =
    created[0]?.salt ?? (await db.query<{ salt: string }>(`SELECT salt FROM dossier_salts WHERE day = $1::date`, [day])).rows[0]?.salt;
  if (!salt) throw new Error('could not create the daily salt');
  cache.clear(); // only ever hold one day in memory
  cache.set(day, salt);
  return salt;
}

/** Forget in-memory salts (tests, and after the table is wiped). */
export function clearSaltCache(): void {
  cache.clear();
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('base64url');
}

/** Visitor id for a cookieless visit. Prefixed so it can never collide with a browser-made id. */
export function cookielessVid(salt: string, host: string, ip: string, userAgent: string): string {
  return `cl_${digest(salt, host.toLowerCase(), ip, userAgent).slice(0, 24)}`;
}

/**
 * The session for a cookieless visitor: the one it was active in within the gap, or a
 * new id. A new id is a function of the visitor and the half-hour bucket, so two
 * requests racing to open the same session agree on it.
 */
export async function cookielessSid(db: Db, vid: string, now = new Date()): Promise<string> {
  const { rows } = await db.query<{ sid: string }>(
    `SELECT sid FROM sessions
      WHERE vid = $1 AND updated_at > NOW() - ($2::int * INTERVAL '1 minute')
      ORDER BY updated_at DESC LIMIT 1`,
    [vid, COOKIELESS_SESSION_GAP_MINUTES],
  );
  if (rows[0]) return rows[0].sid;
  const bucket = Math.floor(now.getTime() / (COOKIELESS_SESSION_GAP_MINUTES * 60_000));
  return `cs_${digest(vid, String(bucket)).slice(0, 24)}`;
}
