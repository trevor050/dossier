import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { deleteVisitors } from './retention.js';
import { cleanString } from './validate.js';

export type LinkRow = {
  id: string;
  slug: string;
  label: string;
  path: string;
  note: string | null;
  created_at: string;
  archived_at: string | null;
  test: boolean;
  site_id: string;
};

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o/1/l/i

/** Opaque 7-character code for links that should not reveal their label. */
export function makeCode(bytes: Buffer = randomBytes(7)): string {
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

/** "Colgate Admissions!" -> "colgate-admissions". */
export function slugify(label: string): string {
  return label
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

export type CreateLinkInput = { label?: unknown; slug?: unknown; path?: unknown; note?: unknown; test?: unknown };

const LINK_COLUMNS = 'id, slug, label, path, note, created_at, archived_at, test, site_id';

/** Links are per site: slugs are unique within a site, and a `?to=` tag only resolves on its own site. */
export async function createLink(db: Db, siteId: string, input: CreateLinkInput): Promise<LinkRow> {
  const label = cleanString(input.label, 80);
  if (!label) throw new Error('label is required');
  const slug = slugify(cleanString(input.slug, 60) ?? label);
  if (!SLUG_RE.test(slug)) throw new Error('slug must be letters, numbers and dashes');
  let path = cleanString(input.path, 300) ?? '/';
  if (!path.startsWith('/')) path = `/${path}`;
  const note = cleanString(input.note, 500);

  const clash = await db.query(`SELECT 1 FROM links WHERE (slug = $1 AND site_id = $2) OR id = $1`, [slug, siteId]);
  if (clash.rows.length) throw new Error(`a link named "${slug}" already exists`);

  let id = makeCode();
  for (let i = 0; i < 5; i++) {
    const taken = await db.query(`SELECT 1 FROM links WHERE id = $1 OR slug = $1`, [id]);
    if (!taken.rows.length) break;
    id = makeCode();
  }
  const { rows } = await db.query<LinkRow>(
    `INSERT INTO links (id, slug, label, path, note, site_id, test) VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${LINK_COLUMNS}`,
    [id, slug, label, path, note, siteId, input.test === true],
  );
  // Attach visits that already used this tag before the link was created.
  await db.query(`UPDATE sessions SET link_id = $1 WHERE site_id = $3 AND link_id IS NULL AND lower(ref_tag) IN ($2, $1)`, [
    id,
    slug,
    siteId,
  ]);
  return rows[0]!;
}

export async function updateLink(
  db: Db,
  siteId: string,
  id: string,
  patch: { label?: unknown; note?: unknown; archived?: unknown; test?: unknown },
): Promise<void> {
  const label = cleanString(patch.label, 80);
  const note = patch.note === undefined ? undefined : cleanString(patch.note, 500);
  await db.query(
    `UPDATE links SET
       label = COALESCE($2, label),
       note = CASE WHEN $3::boolean THEN $4 ELSE note END,
       archived_at = CASE WHEN $5::boolean IS NULL THEN archived_at WHEN $5 THEN COALESCE(archived_at, NOW()) ELSE NULL END,
       test = COALESCE($7::boolean, test)
     WHERE id = $1 AND site_id = $6`,
    [id, label, note !== undefined, note ?? null, typeof patch.archived === 'boolean' ? patch.archived : null, siteId,
      typeof patch.test === 'boolean' ? patch.test : null],
  );
}

/** Find one link of a site by id or slug. */
export async function findLink(db: Db, siteId: string, idOrSlug: string): Promise<LinkRow | null> {
  const { rows } = await db.query<LinkRow>(
    `SELECT ${LINK_COLUMNS} FROM links WHERE site_id = $2 AND (id = $1 OR slug = lower($1)) LIMIT 1`,
    [idOrSlug, siteId],
  );
  return rows[0] ?? null;
}

/**
 * Delete a link. Its visits stay (unlinked) unless `purge` is set, which also deletes every
 * session that arrived through it (events, page views and replays cascade) and any visitor
 * left with no other session, as for links made only to verify a setup.
 */
export async function deleteLink(
  db: Db,
  siteId: string,
  id: string,
  opts: { purge?: boolean } = {},
): Promise<{ deleted: boolean; sessions: number; visitors: number }> {
  let sessions = 0;
  let visitors = 0;
  if (opts.purge) {
    const { rows } = await db.query<{ sid: string; vid: string }>(
      `SELECT sid, vid FROM sessions WHERE link_id = $1 AND site_id = $2`,
      [id, siteId],
    );
    if (rows.length) {
      await db.query(`DELETE FROM sessions WHERE sid = ANY($1::text[])`, [rows.map((r) => r.sid)]);
      sessions = rows.length;
      const { rows: orphans } = await db.query<{ vid: string }>(
        `SELECT vid FROM visitors v WHERE vid = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.vid = v.vid)`,
        [[...new Set(rows.map((r) => r.vid))]],
      );
      if (orphans.length) {
        visitors = (await deleteVisitors(db, orphans.map((o) => o.vid))).visitors;
      }
    }
  }
  const { rows } = await db.query(`DELETE FROM links WHERE id = $1 AND site_id = $2 RETURNING id`, [id, siteId]);
  return { deleted: rows.length > 0, sessions, visitors };
}

/** Map a captured `?to=` tag to a link id of this site (matches the opaque code or the slug). */
export async function resolveLinkId(db: Db, siteId: string, tag: string | null): Promise<string | null> {
  if (!tag) return null;
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM links WHERE site_id = $2 AND (id = $1 OR slug = lower($1)) LIMIT 1`,
    [tag, siteId],
  );
  return rows[0]?.id ?? null;
}
