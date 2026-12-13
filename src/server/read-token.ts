import { createHash, randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { safeEqual } from './security.js';

export const READ_TOKEN_PREFIX = 'dsr_';
export function hashReadToken(token: string): string {
  return createHash('sha256').update(`dossier-read-token\0${token}`).digest('hex');
}

/** A site has one token. Issuance without rotate is atomic and never replaces one. */
export async function issueReadToken(db: Db, siteId: string, label: string, rotate = false): Promise<string> {
  label = label.trim();
  if (!label || label.length > 100 || /[\x00-\x1f\x7f]/.test(label)) throw new Error('label must be 1–100 printable characters');
  const token = READ_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const { rows } = await db.query(`INSERT INTO site_read_tokens (site_id, token_hash, label)
    SELECT id, $2, $3 FROM sites WHERE id=$1
    ON CONFLICT (site_id) DO ${rotate ? 'UPDATE SET token_hash=EXCLUDED.token_hash, label=EXCLUDED.label, created_at=NOW()' : 'NOTHING'} RETURNING site_id`,
    [siteId, hashReadToken(token), label]);
  if (!rows.length) throw new Error('site does not exist or already has a read token; use --rotate to replace it');
  return token;
}

export async function revokeReadToken(db: Db, siteId: string): Promise<boolean> {
  const { rows } = await db.query('DELETE FROM site_read_tokens WHERE site_id=$1 RETURNING site_id', [siteId]);
  return rows.length > 0;
}

export async function lookupReadToken(db: Db, token: string): Promise<{ siteId: string; label: string } | null> {
  if (!/^dsr_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const hash = hashReadToken(token);
  const { rows } = await db.query<{ site_id: string; label: string; token_hash: string }>(
    'SELECT site_id,label,token_hash FROM site_read_tokens WHERE token_hash=$1', [hash]);
  const row = rows[0];
  return row && safeEqual(row.token_hash, hash) ? { siteId: row.site_id, label: row.label } : null;
}
