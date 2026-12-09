import type { Db } from '../../src/server/db.js';

/**
 * Every write the 0.3.1 collector makes, verbatim (git f7b723e: collect.ts, cookieless.ts,
 * identity.ts, notify.ts), with fixed parameters. A database migrated to the current schema
 * must accept all of them, because "migrate, then deploy" leaves the old collector running
 * against the new schema for a while.
 */
export async function run03CollectorWrites(db: Db, tag: string): Promise<void> {
  const vid = `v03-${tag}-visitor`;
  const sid = `v03-${tag}-session`;
  const now = new Date().toISOString();

  // cookieless.ts dailySalt
  await db.query(`INSERT INTO dossier_salts (day, salt) VALUES ($1::date, $2) ON CONFLICT (day) DO NOTHING RETURNING salt`, [
    now.slice(0, 10),
    `salt-${tag}`,
  ]);

  // collect.ts visitors upsert
  await db.query(
    `INSERT INTO visitors (vid, display_name, first_ip, last_ip, first_user_agent, last_user_agent,
                           first_referrer, last_referrer, first_ref_tag, last_ref_tag, first_fingerprint_id, last_fingerprint_id, ptr, cookieless)
     VALUES ($1, $2, $3, $3, $4, $4, $5, $5, $6, $6, $7, $7, $8, $9)
     ON CONFLICT (vid) DO UPDATE SET
       last_seen_at = NOW(),
       last_ip = COALESCE(EXCLUDED.last_ip, visitors.last_ip),
       last_user_agent = COALESCE(EXCLUDED.last_user_agent, visitors.last_user_agent),
       last_referrer = COALESCE(EXCLUDED.last_referrer, visitors.last_referrer),
       last_ref_tag = COALESCE(EXCLUDED.last_ref_tag, visitors.last_ref_tag),
       last_fingerprint_id = COALESCE(EXCLUDED.last_fingerprint_id, visitors.last_fingerprint_id),
       ptr = COALESCE(EXCLUDED.ptr, visitors.ptr)`,
    [vid, 'Old Collector', '203.0.113.5', 'UA', null, null, null, null, false],
  );

  // collect.ts sessions upsert (twice: insert, then the conflict path)
  for (let i = 0; i < 2; i++) {
    await db.query(
      `INSERT INTO sessions (sid, vid, session_cookie_id, fingerprint_id, ref_tag, link_id, started_at, ip, ptr, user_agent,
                             accept_language, referrer, page, is_mobile, orientation, geo, ipinfo, device, bot_score, bot_reasons, is_bot,
                             cookieless)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb, $18::jsonb, $19, $20,
               COALESCE((SELECT bot_override FROM visitors WHERE vid = $2), $21), $22)
       ON CONFLICT (sid) DO UPDATE SET
         updated_at = NOW(),
         ref_tag = COALESCE(sessions.ref_tag, EXCLUDED.ref_tag),
         link_id = COALESCE(sessions.link_id, EXCLUDED.link_id),
         session_cookie_id = COALESCE(sessions.session_cookie_id, EXCLUDED.session_cookie_id),
         fingerprint_id = COALESCE(sessions.fingerprint_id, EXCLUDED.fingerprint_id),
         is_mobile = COALESCE(EXCLUDED.is_mobile, sessions.is_mobile),
         orientation = COALESCE(EXCLUDED.orientation, sessions.orientation),
         bot_score = GREATEST(COALESCE(sessions.bot_score, 0), EXCLUDED.bot_score),
         bot_reasons = CASE WHEN EXCLUDED.bot_score > COALESCE(sessions.bot_score, 0) THEN EXCLUDED.bot_reasons ELSE sessions.bot_reasons END,
         is_bot = COALESCE((SELECT bot_override FROM visitors WHERE vid = sessions.vid), COALESCE(sessions.is_bot, false) OR EXCLUDED.is_bot)
       RETURNING is_bot, event_count, link_id`,
      [sid, vid, `scid-${tag}`, null, null, null, now, '203.0.113.5', null, 'UA', 'en', null, '/', false, null, null, null, '{}', 0, '', false, false],
    );
  }

  // collect.ts session_ips upsert
  for (let i = 0; i < 2; i++) {
    await db.query(
      `INSERT INTO session_ips (sid, ip) VALUES ($1, $2)
       ON CONFLICT (sid, ip) DO UPDATE SET last_seen_at = NOW(), hit_count = session_ips.hit_count + 1`,
      [sid, '203.0.113.5'],
    );
  }

  // identity.ts upsertIdentityEdges (twice: insert, then the conflict path)
  for (let i = 0; i < 2; i++) {
    await db.query(
      `INSERT INTO identity_edges (a, b, kind, weight, decay_lambda, first_seen_at, last_seen_at, hits)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), 1)
       ON CONFLICT (a, b, kind) DO UPDATE SET
         last_seen_at = NOW(),
         hits = identity_edges.hits + 1,
         weight = GREATEST(identity_edges.weight, EXCLUDED.weight),
         decay_lambda = LEAST(identity_edges.decay_lambda, EXCLUDED.decay_lambda)`,
      [`scid:scid-${tag}`, `vid:${vid}`, 'vid_scid', 0.95, 0],
    );
  }

  // collect.ts insertEvents + event_count
  await db.query(`INSERT INTO events (sid, vid, ts, type, seq, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`, [sid, vid, now, 'visit', 0, null]);
  await db.query(`UPDATE sessions SET event_count = event_count + $2 WHERE sid = $1`, [sid, 1]);

  // collect.ts storePageSummary
  for (let i = 0; i < 2; i++) {
    await db.query(
      `INSERT INTO session_pages (sid, pvid, seq, started_at, page, summary)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (sid, pvid) DO UPDATE SET
         seq = EXCLUDED.seq, summary = EXCLUDED.summary, page = COALESCE(EXCLUDED.page, session_pages.page), updated_at = NOW()
       WHERE EXCLUDED.seq >= session_pages.seq`,
      [sid, 'pageview-1', i, now, '/', '{"active_seconds": 5}'],
    );
  }

  // collect.ts ingestReplay
  await db.query(
    `UPDATE sessions SET replay_bytes = replay_bytes + $3::int, updated_at = NOW()
      WHERE sid = $1 AND vid = $2 AND replay_bytes::bigint + $3::int <= $4::bigint
      RETURNING replay_bytes, is_bot`,
    [sid, vid, 10, 1_000_000],
  );
  await db.query(`INSERT INTO replay_events (sid, vid, chunk_seq, events, bytes) VALUES ($1, $2, $3, $4::jsonb, $5)`, [sid, vid, 0, '[]', 2]);

  // links.ts createLink + notify.ts claimNotice
  await db.query(`INSERT INTO links (id, slug, label, path, note) VALUES ($1, $2, $3, $4, $5)`, [`l03${tag}`.slice(0, 20), `old-${tag}`, 'Old link', '/', null]);
  await db.query(`INSERT INTO link_notices (link_id, sid, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING kind`, [
    `l03${tag}`.slice(0, 20),
    sid,
    'first',
  ]);
}
