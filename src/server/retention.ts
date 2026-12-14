import { invalidateDashboard } from './dashboard/cache.js';
import type { Db } from './db.js';
import { nodeFp, nodeIpUa, nodeScid, nodeVid } from './identity.js';
import type { ModuleName } from '../presets.js';
import { loadSites, moduleOn } from './sites.js';
import { METRIC_LIMITS } from './metrics/ingest.js';

export type Settings = {
  retention_human_days: number;
  retention_bot_days: number;
  retention_replay_days: number;
};

export const DEFAULT_SETTINGS: Settings = {
  retention_human_days: 365,
  retention_bot_days: 30,
  retention_replay_days: 30,
};

/** Allowed range per retention setting (days). The CLI and the dashboard both validate with it. */
export const RETENTION_BOUNDS: Record<keyof Settings, readonly [number, number]> = {
  retention_human_days: [1, 3650],
  retention_bot_days: [1, 365],
  retention_replay_days: [1, 365],
};

function bounded(key: keyof Settings, value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const [min, max] = RETENTION_BOUNDS[key];
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export async function getSettings(db: Db): Promise<Settings> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT retention_human_days, retention_bot_days, retention_replay_days FROM tracker_settings WHERE id = 1`,
  );
  const row = rows[0] ?? {};
  return {
    retention_human_days: bounded('retention_human_days', row.retention_human_days, DEFAULT_SETTINGS.retention_human_days),
    retention_bot_days: bounded('retention_bot_days', row.retention_bot_days, DEFAULT_SETTINGS.retention_bot_days),
    retention_replay_days: bounded('retention_replay_days', row.retention_replay_days, DEFAULT_SETTINGS.retention_replay_days),
  };
}

export async function updateSettings(db: Db, patch: Partial<Record<keyof Settings, unknown>>): Promise<Settings> {
  const current = await getSettings(db);
  const next: Settings = {
    retention_human_days: bounded('retention_human_days', patch.retention_human_days, current.retention_human_days),
    retention_bot_days: bounded('retention_bot_days', patch.retention_bot_days, current.retention_bot_days),
    retention_replay_days: bounded('retention_replay_days', patch.retention_replay_days, current.retention_replay_days),
  };
  await db.query(
    `INSERT INTO tracker_settings (id, retention_human_days, retention_bot_days, retention_replay_days, updated_at)
     VALUES (1, $1, $2, $3, NOW())
     ON CONFLICT (id) DO UPDATE SET
       retention_human_days = EXCLUDED.retention_human_days,
       retention_bot_days = EXCLUDED.retention_bot_days,
       retention_replay_days = EXCLUDED.retention_replay_days,
       updated_at = NOW()`,
    [next.retention_human_days, next.retention_bot_days, next.retention_replay_days],
  );
  return next;
}

export type PruneResult = {
  sessions: number;
  /** Server events that never joined a session (attached ones go with their session). */
  server_events: number;
  replay_chunks: number;
  visitors: number;
  identity_edges: number;
  cache_rows: number;
};

async function count(db: Db, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`WITH d AS (${sql} RETURNING 1) SELECT COUNT(*)::int AS n FROM d`, params);
  return Number(rows[0]?.n ?? 0);
}

export type PruneOptions = {
  /**
   * Also clean the tables of modules that are off for every site (rows left from when they were
   * on). Background passes leave those tables untouched; explicit prunes (`dossier prune`, the
   * admin prune action) set this.
   */
  offModules?: boolean;
};

/** Whether any site of the instance has `module` on (cached site list). Unknown sites = assume on. */
async function moduleUsed(db: Db): Promise<(m: ModuleName) => boolean> {
  try {
    const sites = await loadSites(db);
    return (m) => sites.some((s) => moduleOn(s, m));
  } catch {
    return () => true;
  }
}

/**
 * Delete everything older than the configured retention windows. `batch` bounds
 * the work so it can run opportunistically inside a request. A module's tables are only
 * touched when some site has the module on, unless `offModules` is set.
 */
export async function pruneExpired(db: Db, settings: Settings, batch = 1000, opts: PruneOptions = {}): Promise<PruneResult> {
  const used = opts.offModules ? () => true : await moduleUsed(db);
  // Today's tasks exist only with outreach or the inbox.
  if (used('outreach') || used('inbox')) {
    await db.query(`DELETE FROM task_state WHERE (site_id,task_id) IN (SELECT site_id,task_id FROM task_state WHERE last_seen_at<NOW()-INTERVAL '30 days' LIMIT $1)`,[batch]);
  }
  const sessions =
    (await count(
      db,
      `DELETE FROM sessions WHERE sid IN (
         SELECT sid FROM sessions
          WHERE COALESCE(is_bot, false) = false AND started_at < NOW() - ($1::int * INTERVAL '1 day')
          ORDER BY started_at LIMIT $2)`,
      [settings.retention_human_days, batch],
    )) +
    (await count(
      db,
      `DELETE FROM sessions WHERE sid IN (
         SELECT sid FROM sessions
          WHERE COALESCE(is_bot, false) = true AND started_at < NOW() - ($1::int * INTERVAL '1 day')
          ORDER BY started_at LIMIT $2)`,
      [settings.retention_bot_days, batch],
    ));

  const server_events = await count(
    db,
    `DELETE FROM events WHERE id IN (
       SELECT id FROM events WHERE sid IS NULL AND ts < NOW() - ($1::int * INTERVAL '1 day') ORDER BY ts LIMIT $2)`,
    [settings.retention_human_days, batch],
  );

  const replay_chunks = !used('replay') ? 0 : await count(
    db,
    `DELETE FROM replay_events WHERE id IN (
       SELECT id FROM replay_events WHERE ts < NOW() - ($1::int * INTERVAL '1 day') ORDER BY id LIMIT $2)`,
    [settings.retention_replay_days, batch * 5],
  );

  const visitors = await count(
    db,
    `DELETE FROM visitors v WHERE v.vid IN (
       SELECT vid FROM visitors x
        WHERE x.last_seen_at < NOW() - INTERVAL '1 day'
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.vid = x.vid)
        LIMIT $1)`,
    [batch],
  );

  const identity_edges = await count(
    db,
    `DELETE FROM identity_edges
      WHERE last_seen_at < NOW() - ($1::int * INTERVAL '1 day')
         OR weight * EXP(-decay_lambda * EXTRACT(EPOCH FROM (NOW() - last_seen_at))) < 0.001`,
    [settings.retention_human_days],
  );

  let cache_rows = 0;
  for (const table of ['ipinfo_cache', 'ptr_cache', 'freeip_cache']) {
    cache_rows += await count(
      db,
      `DELETE FROM ${table} WHERE COALESCE(fetched_at, error_at, NOW()) < NOW() - INTERVAL '30 days'`,
      [],
    );
  }

  // Metrics: points, signals, their transition log and alert state are kept until deleted
  // (`dossier metrics delete`, `dossier signals delete`); only expired idempotency keys of `add`
  // batches go here, and only when some site uses the module.
  if (used('metrics')) {
    await db.query(
      `DELETE FROM metric_batches WHERE (site_id, idem_key) IN (
         SELECT site_id, idem_key FROM metric_batches WHERE created_at < NOW() - make_interval(days => $1::int) LIMIT $2)`,
      [METRIC_LIMITS.idempotencyDays, batch],
    );
  }

  // Cookieless salts are normally removed when the next day's is made; this covers quiet sites.
  await db.query(`DELETE FROM dossier_salts WHERE day < CURRENT_DATE - 1`);
  await db.query(`DELETE FROM dossier_site_salts WHERE day < CURRENT_DATE - 1`);
  // Team networks only matter on their own day (their hashes never recur); keep a week for inspection.
  await db.query(`DELETE FROM team_networks WHERE day < CURRENT_DATE - 7`);

  return { sessions, server_events, replay_chunks, visitors, identity_edges, cache_rows };
}

/**
 * Permanently delete visitors and everything derived from them: sessions,
 * events, replays, IP history, identity edges, inbox messages joined to them
 * and cached IP lookups that no remaining session uses.
 */
export async function deleteVisitors(db: Db, vids: string[]): Promise<{ visitors: number; sessions: number; messages: number }> {
  invalidateDashboard(db);
  if (!vids.length) return { visitors: 0, sessions: 0, messages: 0 };
  const { rows: sessions } = await db.query<{
    sid: string;
    site_id: string;
    ip: string | null;
    user_agent: string | null;
    session_cookie_id: string | null;
    fingerprint_id: string | null;
  }>(`SELECT sid, site_id, ip, user_agent, session_cookie_id, fingerprint_id FROM sessions WHERE vid = ANY($1::text[])`, [vids]);
  const { rows: siteRows } = await db.query<{ site_id: string }>(`SELECT DISTINCT site_id FROM visitors WHERE vid = ANY($1::text[])`, [vids]);
  const siteIds = siteRows.map((r) => r.site_id);
  const { rows: ipRows } = await db.query<{ ip: string }>(
    `SELECT DISTINCT si.ip FROM session_ips si JOIN sessions s ON s.sid = si.sid WHERE s.vid = ANY($1::text[])`,
    [vids],
  );

  const nodes = new Set<string>(vids.map(nodeVid));
  for (const s of sessions) {
    if (s.session_cookie_id) nodes.add(nodeScid(s.session_cookie_id, s.site_id));
    if (s.fingerprint_id) nodes.add(nodeFp(s.fingerprint_id, s.site_id));
    if (s.ip && s.user_agent) nodes.add(nodeIpUa(s.ip, s.user_agent, s.site_id));
  }
  const ips = new Set<string>(ipRows.map((r) => r.ip));
  for (const s of sessions) if (s.ip) ips.add(s.ip);

  // Only the visitors' own sites: the same network node on another site is someone else's evidence.
  await db.query(`DELETE FROM identity_edges WHERE site_id = ANY($2::text[]) AND (a = ANY($1::text[]) OR b = ANY($1::text[]))`, [
    [...nodes],
    siteIds,
  ]);
  // Inbox messages joined to these visitors go too (subject requests), with the rest of their chat
  // conversations. Messages never joined to a visitor are deleted by id or email (`dossier inbox rm`).
  // Owner records of their conversations first (the threads are found through the messages).
  await db.query(
    `DELETE FROM message_threads t
      WHERE t.owner_vid = ANY($1::text[])
         OR (t.site_id, t.thread) IN (SELECT site_id, thread FROM messages WHERE visitor_id = ANY($1::text[]) AND kind = 'chat' AND thread IS NOT NULL)`,
    [vids],
  );
  const messages = await count(
    db,
    `WITH hit AS (SELECT site_id, thread FROM messages WHERE visitor_id = ANY($1::text[]) AND kind = 'chat' AND thread IS NOT NULL)
     DELETE FROM messages m
      WHERE m.visitor_id = ANY($1::text[])
         OR (m.kind = 'chat' AND (m.site_id, m.thread) IN (SELECT site_id, thread FROM hit))`,
    [vids],
  );
  const removed = await count(db, `DELETE FROM visitors WHERE vid = ANY($1::text[])`, [vids]);

  if (ips.size) {
    const list = [...ips];
    for (const table of ['ipinfo_cache', 'ptr_cache', 'freeip_cache']) {
      await db.query(
        `DELETE FROM ${table} c WHERE c.ip = ANY($1::text[])
           AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.ip = c.ip)
           AND NOT EXISTS (SELECT 1 FROM session_ips si WHERE si.ip = c.ip)`,
        [list],
      );
    }
  }
  return { visitors: removed, sessions: sessions.length, messages };
}
