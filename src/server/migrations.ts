import type { Db } from './db.js';

export type Migration = {
  id: number;
  name: string;
  sql: string;
  /**
   * Statements run after `sql`: index builds (`{{CONCURRENTLY}}` placeholder) and constraint
   * validation. Inside the migration's transaction by default; with `concurrently`, after it,
   * one at a time, so large tables are never locked for the length of an index build.
   */
  post?: string[];
};

/**
 * Ordered, append-only migrations. Never edit a migration that has shipped;
 * add a new one instead. Migration 1 is written with IF NOT EXISTS everywhere so
 * it also adopts databases created by Dossier 0.1 (which created tables lazily).
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'initial',
    sql: `
      CREATE TABLE IF NOT EXISTS visitors (
        vid TEXT PRIMARY KEY,
        display_name TEXT,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        first_ip TEXT,
        last_ip TEXT,
        first_user_agent TEXT,
        last_user_agent TEXT,
        first_referrer TEXT,
        last_referrer TEXT,
        ipinfo JSONB,
        ipinfo_ip TEXT,
        ipinfo_fetched_at TIMESTAMPTZ,
        ipinfo_error TEXT,
        ipinfo_error_at TIMESTAMPTZ,
        ptr TEXT,
        ptr_ip TEXT,
        ptr_fetched_at TIMESTAMPTZ,
        ptr_error TEXT,
        ptr_error_at TIMESTAMPTZ
      );
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS display_name TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS first_ref_tag TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS last_ref_tag TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS first_fingerprint_id TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS last_fingerprint_id TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS ptr TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS ptr_ip TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS ptr_fetched_at TIMESTAMPTZ;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS ptr_error TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS ptr_error_at TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        vid TEXT NOT NULL REFERENCES visitors(vid) ON DELETE CASCADE,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ,
        ip TEXT,
        ptr TEXT,
        user_agent TEXT,
        accept_language TEXT,
        referrer TEXT,
        page TEXT,
        is_mobile BOOLEAN,
        orientation TEXT,
        geo JSONB,
        bot_score INTEGER,
        bot_reasons TEXT,
        is_bot BOOLEAN,
        ipinfo JSONB,
        first_interaction_seconds INTEGER,
        interactions INTEGER,
        active_seconds INTEGER,
        idle_seconds INTEGER,
        session_seconds INTEGER,
        overlays JSONB,
        overlays_unique INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ptr TEXT;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS idle_seconds INTEGER;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_seconds INTEGER;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_cookie_id TEXT;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS fingerprint_id TEXT;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ref_tag TEXT;

      CREATE TABLE IF NOT EXISTS events (
        id BIGSERIAL PRIMARY KEY,
        sid TEXT NOT NULL REFERENCES sessions(sid) ON DELETE CASCADE,
        vid TEXT NOT NULL REFERENCES visitors(vid) ON DELETE CASCADE,
        ts TIMESTAMPTZ NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER,
        data JSONB
      );

      CREATE TABLE IF NOT EXISTS session_ips (
        sid TEXT NOT NULL REFERENCES sessions(sid) ON DELETE CASCADE,
        ip TEXT NOT NULL,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        hit_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (sid, ip)
      );

      CREATE TABLE IF NOT EXISTS identity_edges (
        a TEXT NOT NULL,
        b TEXT NOT NULL,
        kind TEXT NOT NULL,
        weight DOUBLE PRECISION NOT NULL CHECK (weight >= 0 AND weight <= 1),
        decay_lambda DOUBLE PRECISION NOT NULL CHECK (decay_lambda >= 0),
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        hits INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (a, b, kind)
      );

      CREATE TABLE IF NOT EXISTS replay_events (
        id BIGSERIAL PRIMARY KEY,
        sid TEXT NOT NULL REFERENCES sessions(sid) ON DELETE CASCADE,
        vid TEXT NOT NULL REFERENCES visitors(vid) ON DELETE CASCADE,
        ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        chunk_seq INTEGER,
        events JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS visitor_groups (
        group_id TEXT PRIMARY KEY,
        display_name TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ipinfo_cache (
        ip TEXT PRIMARY KEY,
        data JSONB,
        fetched_at TIMESTAMPTZ,
        error TEXT,
        error_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS ptr_cache (
        ip TEXT PRIMARY KEY,
        ptr TEXT,
        fetched_at TIMESTAMPTZ,
        error TEXT,
        error_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS freeip_cache (
        ip TEXT PRIMARY KEY,
        data JSONB,
        fetched_at TIMESTAMPTZ,
        error TEXT,
        error_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS tracker_settings (
        id INTEGER PRIMARY KEY,
        retention_human_days INTEGER NOT NULL,
        retention_bot_days INTEGER NOT NULL,
        map_include_bots_default BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE tracker_settings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      INSERT INTO tracker_settings (id, retention_human_days, retention_bot_days, map_include_bots_default)
      VALUES (1, 365, 30, false)
      ON CONFLICT (id) DO NOTHING;

      CREATE INDEX IF NOT EXISTS idx_identity_edges_a ON identity_edges(a);
      CREATE INDEX IF NOT EXISTS idx_identity_edges_b ON identity_edges(b);
      CREATE INDEX IF NOT EXISTS idx_identity_edges_last_seen ON identity_edges(last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_ips_sid ON session_ips(sid);
      CREATE INDEX IF NOT EXISTS idx_sessions_cookie ON sessions(session_cookie_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_fpid ON sessions(fingerprint_id);
      CREATE INDEX IF NOT EXISTS idx_replay_events_sid_id ON replay_events(sid, id);
      CREATE INDEX IF NOT EXISTS idx_events_sid_ts ON events(sid, ts);
      CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_is_bot_started_at ON sessions(is_bot, started_at DESC);
    `,
  },
  {
    id: 2,
    name: 'dossier-0.2',
    sql: `
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS label TEXT;
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS bot_override BOOLEAN;

      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sections JSONB;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pages JSONB;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS max_scroll_pct INTEGER;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device JSONB;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS event_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS replay_bytes INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE replay_events ADD COLUMN IF NOT EXISTS bytes INTEGER;

      ALTER TABLE tracker_settings ADD COLUMN IF NOT EXISTS retention_replay_days INTEGER NOT NULL DEFAULT 30;

      CREATE INDEX IF NOT EXISTS idx_sessions_vid_started ON sessions(vid, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_ip_started ON sessions(ip, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_replay_events_ts ON replay_events(ts);
      CREATE INDEX IF NOT EXISTS idx_events_type_ts ON events(type, ts);

      -- Named links: one per recipient, e.g. /?to=colgate-admissions or an opaque /?to=k3x9qa.
      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT '/',
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        archived_at TIMESTAMPTZ
      );
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS link_id TEXT REFERENCES links(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_sessions_link ON sessions(link_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_ref_tag ON sessions(ref_tag);
    `,
  },
  {
    id: 3,
    name: 'per-page-summaries',
    sql: `
      -- One row per page load. A session's timing is the sum over its page loads;
      -- within a page load the summary with the highest seq replaces earlier ones.
      CREATE TABLE IF NOT EXISTS session_pages (
        sid TEXT NOT NULL REFERENCES sessions(sid) ON DELETE CASCADE,
        pvid TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        started_at TIMESTAMPTZ NOT NULL,
        page TEXT,
        summary JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (sid, pvid)
      );

      -- Existing summaries become a single legacy page view, so nothing recorded so far is lost
      -- and trackers without page view ids keep their last-write-wins behavior.
      INSERT INTO session_pages (sid, pvid, seq, started_at, page, summary)
      SELECT sid, '_legacy', COALESCE(session_seconds, 0), started_at, page,
             jsonb_strip_nulls(jsonb_build_object(
               'active_seconds', active_seconds,
               'idle_seconds', idle_seconds,
               'session_seconds', session_seconds,
               'interactions', interactions,
               'first_interaction_seconds', first_interaction_seconds,
               'sections', sections,
               'overlays', overlays,
               'pages', pages,
               'max_scroll_pct', max_scroll_pct))
        FROM sessions
       WHERE active_seconds IS NOT NULL OR session_seconds IS NOT NULL OR sections IS NOT NULL OR overlays IS NOT NULL
      ON CONFLICT (sid, pvid) DO NOTHING;
    `,
  },
  {
    id: 4,
    name: 'cookieless-and-notifications',
    sql: `
      -- Visits from browsers that store nothing. Their ids are derived by the collector.
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS cookieless BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cookieless BOOLEAN NOT NULL DEFAULT false;
      CREATE INDEX IF NOT EXISTS idx_sessions_vid_updated ON sessions(vid, updated_at DESC);

      -- One random salt per UTC day for cookieless visitor ids. Old salts are deleted on write.
      CREATE TABLE IF NOT EXISTS dossier_salts (
        day DATE PRIMARY KEY,
        salt TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- One row per notification decision, so many function instances send each one at most once.
      CREATE TABLE IF NOT EXISTS link_notices (
        link_id TEXT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
        sid TEXT NOT NULL REFERENCES sessions(sid) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        sent_at TIMESTAMPTZ,
        error TEXT,
        PRIMARY KEY (link_id, sid)
      );
      -- A link is opened for the first time once, however many sessions race to say so.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_link_notices_first ON link_notices(link_id) WHERE kind = 'first';
      CREATE INDEX IF NOT EXISTS idx_sessions_link_updated ON sessions(link_id, updated_at DESC);
    `,
  },
  {
    id: 5,
    name: 'sites-team-server-events',
    // Compatible with a 0.3 collector still running against it (migrate, then deploy): every
    // ON CONFLICT target 0.3 uses (visitors.vid, sessions.sid, identity_edges (a, b, kind),
    // dossier_salts.day, session_pages, session_ips, link_notices) keeps its unique key, and new
    // columns have defaults. Index builds and constraint validation are in `post`, so
    // `dossier migrate --concurrently` can run them without long table locks.
    sql: `
      -- Sites: one instance, many sites. Data never crosses sites. 0.3 data becomes the 'default' site.
      CREATE TABLE IF NOT EXISTS sites (
        id TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
        name TEXT NOT NULL,
        hosts TEXT[] NOT NULL DEFAULT '{}',
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        server_key_hash TEXT UNIQUE,
        server_key_created_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO sites (id, name) VALUES ('default', 'Default') ON CONFLICT (id) DO NOTHING;

      -- Constant defaults: metadata-only on Postgres 11+, no table rewrite.
      ALTER TABLE visitors ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE events ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE session_pages ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE session_ips ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE replay_events ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE identity_edges ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE links ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE link_notices ADD COLUMN IF NOT EXISTS site_id TEXT NOT NULL DEFAULT 'default';

      -- Link slugs become unique per site (index in post). 0.3 never relied on this constraint in ON CONFLICT.
      ALTER TABLE links DROP CONSTRAINT IF EXISTS links_slug_key;
      -- Links used to verify a setup: badged in the dashboard and in notifications.
      ALTER TABLE links ADD COLUMN IF NOT EXISTS test BOOLEAN NOT NULL DEFAULT false;

      -- Salts for every site but 'default' (which keeps dossier_salts, as in 0.3) and for network hashes.
      CREATE TABLE IF NOT EXISTS dossier_site_salts (
        site_id TEXT NOT NULL,
        day DATE NOT NULL,
        salt TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (site_id, day)
      );

      -- Daily network hash (salted, unlinkable once the salt is deleted) and team flag.
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS net_hash TEXT;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS staff BOOLEAN NOT NULL DEFAULT false;

      -- Server events: sent by a site's backend with its server key. Attached to a session when one matches,
      -- else stored with no session. Browser events also get the page and the request's network hash.
      ALTER TABLE events ALTER COLUMN sid DROP NOT NULL;
      ALTER TABLE events ALTER COLUMN vid DROP NOT NULL;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'browser';
      ALTER TABLE events ADD COLUMN IF NOT EXISTS staff BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS page TEXT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS net_hash TEXT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS joined_by TEXT;

      -- Networks seen on a team site or on an authenticated dashboard request, per UTC day.
      CREATE TABLE IF NOT EXISTS team_networks (
        day DATE NOT NULL,
        net_hash TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (day, net_hash)
      );
    `,
    post: [
      // Unique keys first: the composite foreign keys below reference them.
      `CREATE UNIQUE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_links_site_slug ON links(site_id, slug)`,
      `CREATE UNIQUE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_visitors_site_vid ON visitors(site_id, vid)`,
      `CREATE UNIQUE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_sessions_site_sid ON sessions(site_id, sid)`,
      // Site-leading indexes for the dashboard. The instance-wide session date indexes stay: retention uses them.
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_sessions_site_started ON sessions(site_id, started_at DESC)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_sessions_site_net ON sessions(site_id, net_hash, started_at DESC)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_sessions_net ON sessions(net_hash) WHERE net_hash IS NOT NULL`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_visitors_site_seen ON visitors(site_id, last_seen_at DESC)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_events_site_type_ts ON events(site_id, type, ts)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_events_site_ts ON events(site_id, ts)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_events_net ON events(net_hash) WHERE net_hash IS NOT NULL`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_events_unattached_ts ON events(ts) WHERE sid IS NULL`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_links_site_created ON links(site_id, created_at DESC)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_replay_events_site_ts ON replay_events(site_id, ts)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_session_pages_site_page ON session_pages(site_id, page, started_at)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_identity_edges_site_a ON identity_edges(site_id, a)`,
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_identity_edges_site_b ON identity_edges(site_id, b)`,
      // Foreign keys are added NOT VALID (no scan, brief lock) and validated separately (no write lock).
      ...[
        ['visitors', 'visitors_site_fkey', 'FOREIGN KEY (site_id) REFERENCES sites(id)'],
        ['sessions', 'sessions_site_fkey', 'FOREIGN KEY (site_id) REFERENCES sites(id)'],
        ['events', 'events_site_fkey', 'FOREIGN KEY (site_id) REFERENCES sites(id)'],
        ['links', 'links_site_fkey', 'FOREIGN KEY (site_id) REFERENCES sites(id)'],
        // A session belongs to a visitor of its own site; an event to a session of its own site.
        ['sessions', 'sessions_site_vid_fkey', 'FOREIGN KEY (site_id, vid) REFERENCES visitors(site_id, vid) ON DELETE CASCADE'],
        ['events', 'events_site_sid_fkey', 'FOREIGN KEY (site_id, sid) REFERENCES sessions(site_id, sid) ON DELETE CASCADE'],
      ].flatMap(([table, name, def]) => [
        `DO $$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN
             ALTER TABLE ${table} ADD CONSTRAINT ${name} ${def} NOT VALID;
           END IF;
         END $$`,
        `ALTER TABLE ${table} VALIDATE CONSTRAINT ${name}`,
      ]),
    ],
  },
  {
    id: 6,
    name: 'site-analytics',
    sql: `
      -- The host the visit was on (a site can serve several, e.g. production and a staff demo).
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS host TEXT;
      -- Network owner from the local ASN table. Stored for every mode: it names a network, not a person, and no IP is kept with it.
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS net_org TEXT;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS net_asn INTEGER;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS net_org TEXT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS net_asn INTEGER;
    `,
    // In post so `dossier migrate --concurrently` builds them without locking sessions.
    post: [
      // Live view: sessions active in the last minutes.
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_sessions_site_updated ON sessions(site_id, updated_at DESC)`,
      // Returning organizations: when a network owner was first seen on the site.
      `CREATE INDEX {{CONCURRENTLY}} IF NOT EXISTS idx_sessions_site_org ON sessions(site_id, net_org, started_at) WHERE net_org IS NOT NULL`,
    ],
  },
  {
    id: 7,
    name: 'inbox-messages',
    sql: `
      -- The inbox: form submissions (posted by a site's backend) and chat lines (backend or the
      -- opt-in browser chat capture). Kept until deleted; event retention never touches them.
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        -- Arrival order: orders lines that carry the same timestamp (a batch, a fast chat).
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        site_id TEXT NOT NULL DEFAULT 'default' REFERENCES sites(id),
        -- The sender's own id for this message (e.g. its log line UUID), so retries never duplicate.
        external_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('form', 'chat')),
        thread TEXT,
        sender TEXT CHECK (sender IN ('visitor', 'operator', 'bot', 'form')),
        topic TEXT,
        topic_label TEXT,
        subject TEXT,
        name TEXT,
        email TEXT,
        org TEXT,
        phone TEXT,
        fields JSONB,
        body TEXT,
        page TEXT,
        delivery TEXT CHECK (delivery IN ('sent', 'send_failed', 'not_sent')),
        provider TEXT,
        staff BOOLEAN NOT NULL DEFAULT false,
        -- Deliberately not foreign keys: a message outlives the session and visitor it was joined to
        -- (retention deletes sessions, never messages), and a composite (site_id, session_id) key
        -- cannot SET NULL only session_id before Postgres 15. storeMessage only joins sessions of
        -- the message's own site; readers treat a missing session as "deleted by retention".
        session_id TEXT,
        visitor_id TEXT,
        joined_by TEXT,
        net_hash TEXT,
        network_org TEXT,
        city TEXT,
        region TEXT,
        country TEXT,
        host TEXT,
        source TEXT NOT NULL DEFAULT 'server' CHECK (source IN ('server', 'browser')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_messages_site_created ON messages(site_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_site_thread ON messages(site_id, thread, created_at) WHERE thread IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_visitor ON messages(visitor_id) WHERE visitor_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_site_email ON messages(site_id, lower(email)) WHERE email IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_site_external ON messages(site_id, external_id) WHERE external_id IS NOT NULL;

      -- Who a chat conversation belongs to, claimed atomically by its first line (INSERT ... ON CONFLICT
      -- DO NOTHING). Browser-captured lines may only start or continue conversations whose owner is
      -- their own session (owner_sid, as claimed) or visitor (owner_vid, filled once the session exists).
      -- Deleted with the conversation.
      CREATE TABLE IF NOT EXISTS message_threads (
        site_id TEXT NOT NULL REFERENCES sites(id),
        thread TEXT NOT NULL,
        owner_sid TEXT,
        owner_vid TEXT,
        source TEXT NOT NULL CHECK (source IN ('server', 'browser')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (site_id, thread)
      );
      CREATE INDEX IF NOT EXISTS idx_message_threads_owner_vid ON message_threads(owner_vid) WHERE owner_vid IS NOT NULL;
    `,
  },
  {
    // Id 8: 6 and 7 belong to the site-analytics and inbox lanes, which merge first. This
    // migration only touches its own tables (and links/sites, which exist since migration 5).
    id: 8,
    name: 'outreach-campaigns-sends',
    sql: `
      -- Outreach campaigns of a site. Arm, sender and segment are defaults for the campaign's sends.
      CREATE TABLE IF NOT EXISTS campaigns (
        id BIGSERIAL PRIMARY KEY,
        site_id TEXT NOT NULL REFERENCES sites(id),
        name TEXT NOT NULL,
        arm TEXT,
        sender TEXT,
        segment TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (site_id, name)
      );

      -- One row per email sent (or planned) to one person. The person's tracked link is a
      -- Dossier link; its code is the outreach token. manifest = the source (file name or crm:list);
      -- send_key = email|campaign|arm (or token:<code>) keeps imports and CRM syncs idempotent.
      CREATE TABLE IF NOT EXISTS sends (
        id BIGSERIAL PRIMARY KEY,
        site_id TEXT NOT NULL REFERENCES sites(id),
        campaign_id BIGINT REFERENCES campaigns(id) ON DELETE SET NULL,
        link_id TEXT REFERENCES links(id) ON DELETE SET NULL,
        manifest TEXT NOT NULL DEFAULT '',
        send_key TEXT NOT NULL,
        send_order TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        org TEXT NOT NULL DEFAULT '',
        county TEXT NOT NULL DEFAULT '',
        segment TEXT,
        towns TEXT[] NOT NULL DEFAULT '{}',
        domains TEXT[] NOT NULL DEFAULT '{}',
        cc TEXT[] NOT NULL DEFAULT '{}',
        arm TEXT NOT NULL DEFAULT '',
        sender TEXT NOT NULL DEFAULT '',
        planned_at TIMESTAMPTZ,
        sent_at TIMESTAMPTZ,
        bounced BOOLEAN NOT NULL DEFAULT false,
        replied BOOLEAN NOT NULL DEFAULT false,
        reply_type TEXT NOT NULL DEFAULT '',
        call_booked BOOLEAN NOT NULL DEFAULT false,
        notes TEXT NOT NULL DEFAULT '',
        -- Outcomes beyond the manifest basics, as CRM pipelines record them.
        door1 BOOLEAN NOT NULL DEFAULT false,
        door2 BOOLEAN NOT NULL DEFAULT false,
        opted_out BOOLEAN NOT NULL DEFAULT false,
        excluded BOOLEAN NOT NULL DEFAULT false,
        stage TEXT NOT NULL DEFAULT '',
        hook TEXT NOT NULL DEFAULT '',
        external_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (site_id, manifest, send_key)
      );
      -- Columns added during 0.4 development, for databases that created an earlier draft of the table.
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS door1 BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS door2 BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS opted_out BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS excluded BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT '';
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS hook TEXT NOT NULL DEFAULT '';
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS external_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_sends_site_campaign ON sends(site_id, campaign_id);
      CREATE INDEX IF NOT EXISTS idx_sends_link ON sends(link_id) WHERE link_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_sends_site_email ON sends(site_id, lower(email));
      -- A CRM record is one send of its source, whatever its email becomes. Rows of an earlier draft
      -- that share a record id are merged: the most recently updated row is kept (ties: highest id),
      -- outcomes and notes it lacks are copied onto it, and the others are marked superseded_by it.
      -- Superseded rows stay for provenance but are left out of matching and every count.
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS superseded_by BIGINT;
      DROP INDEX IF EXISTS idx_sends_external;
      WITH ranked AS (
        SELECT id, first_value(id) OVER (PARTITION BY site_id, manifest, external_id ORDER BY updated_at DESC, id DESC) AS keep
          FROM sends WHERE external_id IS NOT NULL AND superseded_by IS NULL
      ), merged AS (
        SELECT r.keep, bool_or(s.bounced) AS bounced, bool_or(s.replied) AS replied, bool_or(s.door1) AS door1, bool_or(s.door2) AS door2,
               bool_or(s.call_booked) AS call_booked, bool_or(s.opted_out) AS opted_out, bool_or(s.excluded) AS excluded,
               min(s.sent_at) AS sent_at, min(s.planned_at) AS planned_at,
               max(NULLIF(s.notes, '')) AS notes, max(NULLIF(s.reply_type, '')) AS reply_type, max(NULLIF(s.stage, '')) AS stage,
               max(NULLIF(s.hook, '')) AS hook
          FROM ranked r JOIN sends s ON s.id = r.id
         WHERE r.id <> r.keep
         GROUP BY r.keep
      )
      UPDATE sends k SET
        bounced = k.bounced OR m.bounced, replied = k.replied OR m.replied, door1 = k.door1 OR m.door1, door2 = k.door2 OR m.door2,
        call_booked = k.call_booked OR m.call_booked, opted_out = k.opted_out OR m.opted_out, excluded = k.excluded OR m.excluded,
        sent_at = COALESCE(k.sent_at, m.sent_at), planned_at = COALESCE(k.planned_at, m.planned_at),
        notes = CASE WHEN k.notes = '' THEN COALESCE(m.notes, '') ELSE k.notes END,
        reply_type = CASE WHEN k.reply_type = '' THEN COALESCE(m.reply_type, '') ELSE k.reply_type END,
        stage = CASE WHEN k.stage = '' THEN COALESCE(m.stage, '') ELSE k.stage END,
        hook = CASE WHEN k.hook = '' THEN COALESCE(m.hook, '') ELSE k.hook END
        FROM merged m WHERE k.id = m.keep;
      UPDATE sends s SET superseded_by = r.keep
        FROM (SELECT id, first_value(id) OVER (PARTITION BY site_id, manifest, external_id ORDER BY updated_at DESC, id DESC) AS keep
                FROM sends WHERE external_id IS NOT NULL AND superseded_by IS NULL) r
       WHERE s.id = r.id AND r.id <> r.keep;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sends_external ON sends(site_id, manifest, external_id)
        WHERE external_id IS NOT NULL AND superseded_by IS NULL;
    `,
  },
  {
    id: 9,
    name: 'alert-rules',
    sql: `
      -- Alert rules of a site (src/server/alerts). spec = triggers, conditions, actions, throttle.
      -- Actions name environment variables for webhook URLs and tokens; secrets never live here.
      CREATE TABLE IF NOT EXISTS alert_rules (
        site_id TEXT NOT NULL REFERENCES sites(id),
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT true,
        -- Shadow: every message is composed and logged in alert_deliveries but never sent.
        shadow BOOLEAN NOT NULL DEFAULT true,
        spec JSONB NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        -- First evaluation: moments older than the rule's backfill window are recorded as handled then.
        started_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (site_id, id)
      );

      -- Moments a rule has handled (dedupe), claimed atomically before anything is sent.
      CREATE TABLE IF NOT EXISTS alert_moments (
        site_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        key TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        -- skipped: nothing to say (a chat batch with only our own replies).
        how TEXT NOT NULL CHECK (how IN ('live', 'shadow', 'backfill', 'skipped', 'test')),
        delivery_group TEXT,
        handled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (site_id, rule_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_alert_moments_handled ON alert_moments(handled_at);

      -- Last message per rule and subject (throttle).
      CREATE TABLE IF NOT EXISTS alert_subjects (
        site_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        last_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (site_id, rule_id, subject)
      );

      -- Delivery log: one row per message and channel, shadow and test messages included.
      -- payload is the request body without the URL or token.
      CREATE TABLE IF NOT EXISTS alert_deliveries (
        id BIGSERIAL PRIMARY KEY,
        site_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        delivery_group TEXT NOT NULL,
        subject TEXT,
        kind TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        moment_keys TEXT[] NOT NULL DEFAULT '{}',
        channel TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        payload JSONB,
        mode TEXT NOT NULL CHECK (mode IN ('live', 'shadow', 'test')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'dead', 'cancelled', 'shadow', 'test')),
        urgent BOOLEAN NOT NULL DEFAULT false,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        delivered_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_alert_deliveries_site ON alert_deliveries(site_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_alert_deliveries_due ON alert_deliveries(next_attempt_at) WHERE status IN ('pending', 'failed');
    `,
  },
  {
    id: 10,
    name: 'send-crm-notes',
    sql: `
      -- Comments on the CRM record of a send (Attio entry threads): context for people, never an outcome.
      -- [{id, at, author, text, resolved}], replaced on every sync. Kept out of sends.notes, whose
      -- domains feed matching.
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS crm_notes JSONB NOT NULL DEFAULT '[]'::jsonb;
    `,
  },
  {
    id: 11,
    name: 'send-manifest-rows',
    sql: `
      -- Which manifest row stands for which send of another source (a CRM entry), decided once by
      -- the email + campaign/send-time match and then fixed: one manifest row <-> one send.
      -- row_key = the row's send_key within its manifest.
      CREATE TABLE IF NOT EXISTS send_manifest_rows (
        site_id TEXT NOT NULL REFERENCES sites(id),
        manifest TEXT NOT NULL,
        row_key TEXT NOT NULL,
        send_id BIGINT NOT NULL UNIQUE REFERENCES sends(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (site_id, manifest, row_key)
      );
    `,
  },
  {
    id: 12,
    name: 'dashboard-tasks-deploys',
    sql: `
      CREATE TABLE IF NOT EXISTS task_state (
        site_id TEXT NOT NULL REFERENCES sites(id),
        task_id TEXT NOT NULL,
        state TEXT CHECK (state IN ('done','dismissed','snoozed')),
        until TIMESTAMPTZ,
        owner TEXT,
        updated_by TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        task JSONB NOT NULL,
        PRIMARY KEY (site_id, task_id),
        CHECK (state IS DISTINCT FROM 'snoozed' OR until IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_task_state_recent ON task_state(site_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS deploys (
        site_id TEXT NOT NULL REFERENCES sites(id),
        sha TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        title TEXT NOT NULL,
        exact BOOLEAN NOT NULL DEFAULT false,
        pages JSONB NOT NULL DEFAULT '[]'::jsonb,
        commits INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (site_id, sha, at)
      );
      CREATE INDEX IF NOT EXISTS idx_deploys_site_at ON deploys(site_id, at DESC);
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS crm_url TEXT;
      ALTER TABLE sends ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ;
    `,
  },

  {
    id:13,name:'dashboard-state-lifecycle',sql:`
      ALTER TABLE task_state DROP CONSTRAINT IF EXISTS task_state_owner_check;
      ALTER TABLE task_state ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE task_state ADD COLUMN IF NOT EXISTS source_vids TEXT[] NOT NULL DEFAULT '{}';
      ALTER TABLE task_state ADD COLUMN IF NOT EXISTS source_messages TEXT[] NOT NULL DEFAULT '{}';
      CREATE INDEX IF NOT EXISTS idx_task_state_seen ON task_state(site_id,last_seen_at);
      CREATE OR REPLACE FUNCTION dossier_task_source_deleted() RETURNS TRIGGER AS $$
      BEGIN
        IF TG_TABLE_NAME='visitors' THEN
          DELETE FROM task_state WHERE site_id=OLD.site_id AND source_vids @> ARRAY[OLD.vid];
        ELSE
          DELETE FROM task_state WHERE site_id=OLD.site_id AND source_messages @> ARRAY[OLD.id];
        END IF;
        RETURN OLD;
      END; $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS dossier_task_visitor_deleted ON visitors;
      CREATE TRIGGER dossier_task_visitor_deleted BEFORE DELETE ON visitors FOR EACH ROW EXECUTE FUNCTION dossier_task_source_deleted();
      DROP TRIGGER IF EXISTS dossier_task_message_deleted ON messages;
      CREATE TRIGGER dossier_task_message_deleted BEFORE DELETE ON messages FOR EACH ROW EXECUTE FUNCTION dossier_task_source_deleted();
    `,
  },

  {id:14,name:'outreach-waiting',sql:`
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS next_step TEXT;
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS waiting_on TEXT CHECK (waiting_on IN ('Us','Prospect','Nobody'));
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS next_step_updated_at TIMESTAMPTZ;
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS waiting_period_at TIMESTAMPTZ;
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS waiting_task_epoch TIMESTAMPTZ;
  `},

  {id:15,name:'site-data-version',sql:`
    ALTER TABLE sites ADD COLUMN IF NOT EXISTS data_version BIGINT NOT NULL DEFAULT 0;
    CREATE OR REPLACE FUNCTION dossier_touch_site_data() RETURNS TRIGGER AS $$
    BEGIN
      IF TG_OP='TRUNCATE' THEN
        UPDATE sites SET data_version=data_version+1;
      ELSIF TG_OP='INSERT' THEN
        UPDATE sites SET data_version=data_version+1 WHERE id IN (SELECT DISTINCT site_id FROM new_rows);
      ELSIF TG_OP='DELETE' THEN
        UPDATE sites SET data_version=data_version+1 WHERE id IN (SELECT DISTINCT site_id FROM old_rows);
      ELSE
        UPDATE sites SET data_version=data_version+1 WHERE id IN (SELECT site_id FROM new_rows UNION SELECT site_id FROM old_rows);
      END IF;
      RETURN NULL;
    END; $$ LANGUAGE plpgsql;
    CREATE OR REPLACE FUNCTION dossier_touch_site_settings() RETURNS TRIGGER AS $$
    BEGIN NEW.data_version=OLD.data_version+1; RETURN NEW; END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER dossier_site_settings_version BEFORE UPDATE OF name,hosts,settings ON sites FOR EACH ROW EXECUTE FUNCTION dossier_touch_site_settings();
  `+['sends','campaigns','sessions','session_pages','events','messages','deploys','links','visitors'].map(table=>`
    CREATE TRIGGER dossier_${table}_truncate_version AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
    CREATE TRIGGER dossier_${table}_insert_version AFTER INSERT ON ${table} REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
    CREATE TRIGGER dossier_${table}_update_version AFTER UPDATE ON ${table} REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
    CREATE TRIGGER dossier_${table}_delete_version AFTER DELETE ON ${table} REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
  `).join('')},

  {id:16,name:'quiet-data-versions',sql:
    ['sends','campaigns','sessions','session_pages','events','messages','deploys','links','visitors'].map(table=>
      ['truncate','insert','update','delete'].map(op=>`DROP TRIGGER IF EXISTS dossier_${table}_${op}_version ON ${table};`).join('')
    ).join('')+`
    DROP TRIGGER IF EXISTS dossier_site_settings_version ON sites;
    CREATE TABLE IF NOT EXISTS site_data_versions (
      site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
      version BIGINT NOT NULL DEFAULT 0
    );
    INSERT INTO site_data_versions(site_id,version) SELECT id,data_version FROM sites ON CONFLICT DO NOTHING;
    -- Version 15 used this column for period renewal; it now denotes a response owed to us.
    UPDATE sends SET waiting_task_epoch=NULL;
    CREATE OR REPLACE FUNCTION dossier_touch_site_data() RETURNS TRIGGER AS $$
    BEGIN
      IF TG_OP='TRUNCATE' THEN
        UPDATE site_data_versions SET version=version+1;
      ELSIF TG_OP='INSERT' THEN
        UPDATE site_data_versions SET version=version+1 WHERE site_id IN (SELECT DISTINCT site_id FROM new_rows);
      ELSIF TG_OP='DELETE' THEN
        UPDATE site_data_versions SET version=version+1 WHERE site_id IN (SELECT DISTINCT site_id FROM old_rows);
      ELSE
        UPDATE site_data_versions SET version=version+1 WHERE site_id IN (SELECT site_id FROM new_rows UNION SELECT site_id FROM old_rows);
      END IF;
      RETURN NULL;
    END; $$ LANGUAGE plpgsql;
    CREATE OR REPLACE FUNCTION dossier_touch_global_data() RETURNS TRIGGER AS $$
    BEGIN UPDATE site_data_versions SET version=version+1; RETURN NULL; END; $$ LANGUAGE plpgsql;
    CREATE OR REPLACE FUNCTION dossier_touch_site_settings() RETURNS TRIGGER AS $$
    BEGIN
      INSERT INTO site_data_versions(site_id,version) VALUES(NEW.id,1)
      ON CONFLICT(site_id) DO UPDATE SET version=site_data_versions.version+1;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER dossier_site_settings_version AFTER UPDATE OF name,hosts,settings ON sites FOR EACH ROW EXECUTE FUNCTION dossier_touch_site_settings();
    CREATE TRIGGER dossier_site_created_version AFTER INSERT ON sites FOR EACH ROW EXECUTE FUNCTION dossier_touch_site_settings();
  `+['sends','campaigns','messages','message_threads','deploys','links','send_manifest_rows'].map(table=>`
    CREATE TRIGGER dossier_${table}_truncate_version AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
    CREATE TRIGGER dossier_${table}_insert_version AFTER INSERT ON ${table} REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
    CREATE TRIGGER dossier_${table}_update_version AFTER UPDATE ON ${table} REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
    CREATE TRIGGER dossier_${table}_delete_version AFTER DELETE ON ${table} REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_site_data();
  `).join('')+['team_networks','visitor_groups'].map(table=>`
    CREATE TRIGGER dossier_${table}_version AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_global_data();
  `).join('')},

  // Network intelligence (src/server/networks.ts): ASN -> hosting | vpn | relay | gateway, refreshed
  // from public lists by `dossier networks refresh`. Read at query time by the quality tiers, so a
  // refresh bumps every site's data version.
  {id:17,name:'network-types',sql:`
    CREATE TABLE IF NOT EXISTS network_types (
      asn BIGINT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('hosting','vpn','relay','gateway')),
      sources TEXT[] NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS network_sources (
      source TEXT PRIMARY KEY,
      ok BOOLEAN NOT NULL,
      rows INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TRIGGER dossier_network_types_version AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON network_types FOR EACH STATEMENT EXECUTE FUNCTION dossier_touch_global_data();
  `},

  // Last good payload per network feed: a failed or truncated download keeps using it.
  {id:18,name:'network-sources-last-good',sql:`
    ALTER TABLE network_sources ADD COLUMN IF NOT EXISTS data JSONB;
    ALTER TABLE network_sources ADD COLUMN IF NOT EXISTS good_rows INTEGER;
    ALTER TABLE network_sources ADD COLUMN IF NOT EXISTS good_at TIMESTAMPTZ;
  `},

  {id:19,name:'native-prospect-events',sql:`
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS native_updated_at TIMESTAMPTZ;
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS lead_number TEXT NOT NULL DEFAULT '';
    ALTER TABLE sends ADD COLUMN IF NOT EXISTS touch_2_due TIMESTAMPTZ;
    UPDATE sends SET lead_number=send_order WHERE lead_number='';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sends_site_id ON sends(site_id,id);
    CREATE TABLE IF NOT EXISTS prospect_events (
      id BIGSERIAL PRIMARY KEY,
      site_id TEXT NOT NULL REFERENCES sites(id),
      send_id BIGINT,
      person_key TEXT,
      at TIMESTAMPTZ NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('stage','next_step','waiting_on','note','reply','sent','bounce','import')),
      value JSONB NOT NULL DEFAULT '{}'::jsonb,
      text TEXT,
      source TEXT NOT NULL CHECK (source IN ('attio-import','cli','api','m365')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      dedupe_key TEXT,
      FOREIGN KEY (site_id,send_id) REFERENCES sends(site_id,id),
      UNIQUE (site_id,dedupe_key),
      CHECK (send_id IS NOT NULL OR person_key IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_prospect_events_send ON prospect_events(site_id,send_id,at DESC,id DESC);
    CREATE FUNCTION dossier_immutable_prospect_event() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'prospect_events is append-only'; END;
    $$;
    CREATE TRIGGER prospect_events_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON prospect_events
      FOR EACH STATEMENT EXECUTE FUNCTION dossier_immutable_prospect_event();
  `},

  {id:20,name:'site-read-tokens',sql:`
    CREATE TABLE IF NOT EXISTS site_read_tokens (
      site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `},

  // Metrics module (docs/metrics.md). Id 21: 20 is taken by the relay lane's read tokens.
  // metric_points: one row per (bucket, cell, producer source); values are NUMERIC so sums of
  // money do not drift. contributors = distinct people or things behind the cell (k-suppression).
  // metric_sources: freshness per producer. metric_batches: Idempotency-Key of `add` batches.
  // signals: stateless markers, or one record per (site, kind, key) with open/resolved state.
  {id:21,name:'metrics-signals',sql:`
    CREATE TABLE IF NOT EXISTS metric_points (
      site_id TEXT NOT NULL REFERENCES sites(id),
      metric TEXT NOT NULL,
      bucket TIMESTAMPTZ NOT NULL,
      dims_key TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'default',
      dims JSONB NOT NULL DEFAULT '{}'::jsonb,
      value NUMERIC(24,6) NOT NULL,
      contributors INTEGER CHECK (contributors >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (site_id, metric, bucket, dims_key, source)
    );
    CREATE TABLE IF NOT EXISTS metric_sources (
      site_id TEXT NOT NULL REFERENCES sites(id),
      metric TEXT NOT NULL,
      source TEXT NOT NULL,
      last_received_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (site_id, metric, source)
    );
    CREATE TABLE IF NOT EXISTS metric_batches (
      site_id TEXT NOT NULL REFERENCES sites(id),
      idem_key TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (site_id, idem_key)
    );
    CREATE INDEX IF NOT EXISTS idx_metric_batches_created ON metric_batches(site_id, created_at);
    CREATE TABLE IF NOT EXISTS signals (
      id BIGSERIAL PRIMARY KEY,
      site_id TEXT NOT NULL REFERENCES sites(id),
      at TIMESTAMPTZ NOT NULL,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL CHECK (severity IN ('info','warn','critical')),
      title TEXT NOT NULL,
      count INTEGER,
      link TEXT,
      key TEXT,
      state TEXT CHECK (state IN ('open','resolved')),
      resolved_at TIMESTAMPTZ,
      reopens INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (state IS NULL OR key IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_signals_site_at ON signals(site_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_signals_open ON signals(site_id, kind) WHERE state = 'open';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_signals_key ON signals(site_id, kind, key) WHERE key IS NOT NULL;
  `},

  // Metrics module, second part. Migration 21 is frozen as first applied; everything here is
  // idempotent so a database that ran an earlier build of 21 converges too.
  // signal_transitions: append-only log of every marker and state change (alerts read it, so an
  // open -> resolved -> open between two evaluations is not lost). Signals stored before this
  // migration get their transitions backfilled (opened at `at`, resolved at `resolved_at`).
  // metric_alert_seen: when an alert moment of a metric trigger (threshold breach, staleness) was
  // first observed, so its time stays stable across evaluations and evaluator downtime.
  {id:22,name:'metrics-alert-state',sql:`
    CREATE TABLE IF NOT EXISTS signal_transitions (
      id BIGSERIAL PRIMARY KEY,
      site_id TEXT NOT NULL REFERENCES sites(id),
      signal_id BIGINT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      key TEXT,
      state TEXT CHECK (state IN ('open','resolved')),
      at TIMESTAMPTZ NOT NULL,
      reopens INTEGER NOT NULL DEFAULT 0,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      count INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_signal_transitions_site_at ON signal_transitions(site_id, at);
    CREATE OR REPLACE FUNCTION dossier_immutable_signal_transition() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'signal_transitions rows are immutable'; END;
    $$;
    DROP TRIGGER IF EXISTS signal_transitions_immutable ON signal_transitions;
    CREATE TRIGGER signal_transitions_immutable BEFORE UPDATE ON signal_transitions
      FOR EACH STATEMENT EXECUTE FUNCTION dossier_immutable_signal_transition();
    WITH missing AS (
      SELECT * FROM signals s WHERE NOT EXISTS (SELECT 1 FROM signal_transitions t WHERE t.signal_id = s.id)
    )
    INSERT INTO signal_transitions (site_id, signal_id, kind, key, state, at, reopens, severity, title, count)
    SELECT site_id, id, kind, key, CASE WHEN state IS NULL THEN NULL ELSE 'open' END, at, reopens, severity, title, count FROM missing
    UNION ALL
    SELECT site_id, id, kind, key, 'resolved', resolved_at, reopens, severity, title, count FROM missing
     WHERE state = 'resolved' AND resolved_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS metric_alert_seen (
      site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      moment_key TEXT NOT NULL,
      first_seen_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (site_id, moment_key)
    );
    CREATE INDEX IF NOT EXISTS idx_metric_alert_seen_last ON metric_alert_seen(site_id, last_seen_at);
  `},

  // Per-rule state of metric conditions (threshold breaches, staleness): one row per (rule, moment
  // key) while the condition holds. first_seen_at dates the rule's moment; handled_at is set once
  // the rule delivered (or recorded) it and stays until the episode ends (the key is no longer
  // produced), however long that is, so a long silence alerts once per rule, and a rule added later
  // observes the condition itself. Replaces metric_alert_seen (migration 22), which was shared
  // across rules and pruned on a fixed lifetime.
  {id:23,name:'metric-alert-episodes',sql:`
    CREATE TABLE IF NOT EXISTS metric_alert_state (
      site_id TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      moment_key TEXT NOT NULL,
      config TEXT NOT NULL,
      first_seen_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      handled_at TIMESTAMPTZ,
      PRIMARY KEY (site_id, rule_id, moment_key),
      FOREIGN KEY (site_id, rule_id) REFERENCES alert_rules(site_id, id) ON DELETE CASCADE
    );
    DROP TABLE IF EXISTS metric_alert_seen;
  `},

];

export const LATEST_MIGRATION = MIGRATIONS[MIGRATIONS.length - 1]!.id;

const BOOKKEEPING = `
  CREATE TABLE IF NOT EXISTS dossier_migrations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

/** Applied migration ids. Empty when the bookkeeping table does not exist yet; any other error (an outage) is thrown. */
export async function appliedMigrations(db: Db): Promise<number[]> {
  try {
    const { rows } = await db.query<{ id: number }>(`SELECT id FROM dossier_migrations ORDER BY id`);
    return rows.map((r) => Number(r.id));
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown };
    if (e?.code === '42P01' || /dossier_migrations" does not exist/.test(String(e?.message ?? ''))) return [];
    throw err;
  }
}

export type MigrateOptions = {
  /**
   * Build indexes with CREATE INDEX CONCURRENTLY and validate constraints after each migration's
   * transaction, instead of inside it. Use on large tables that must keep taking writes.
   */
  concurrently?: boolean;
};

/** Index names a migration's `post` statements create. */
function postIndexes(m: Migration): string[] {
  return (m.post ?? []).flatMap((p) => {
    const match = /INDEX \{\{CONCURRENTLY\}\} IF NOT EXISTS (\w+)/.exec(p);
    return match ? [match[1]!] : [];
  });
}

/** Indexes among `names` that exist but are invalid (left by an interrupted CREATE INDEX CONCURRENTLY). */
async function invalidIndexes(db: Db, names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const { rows } = await db.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = ANY($1::text[]) AND NOT i.indisvalid`,
    [names],
  );
  return rows.map((r) => r.name);
}

const postSql = (stmt: string, concurrently: boolean) => stmt.replaceAll('{{CONCURRENTLY}}', concurrently ? 'CONCURRENTLY' : '');

/** Apply all pending migrations, each in its own transaction. Safe to run repeatedly. */
export async function migrate(db: Db, log: (msg: string) => void = () => {}, opts: MigrateOptions = {}): Promise<string[]> {
  await db.exec(BOOKKEEPING);
  const done = new Set(await appliedMigrations(db));
  await assertNoPrereleaseSchema(db, done);
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    log(`applying ${String(m.id).padStart(3, '0')}_${m.name}${opts.concurrently && m.post?.length ? ' (concurrently)' : ''}`);
    const record = `INSERT INTO dossier_migrations (id, name) VALUES (${m.id}, '${m.name}') ON CONFLICT (id) DO NOTHING;`;
    // `IF NOT EXISTS` would skip an index an interrupted concurrent build left invalid: rebuild those
    // in place (REINDEX keeps anything that depends on the index, unlike drop + create).
    const names = postIndexes(m);
    const broken = await invalidIndexes(db, names);
    for (const name of broken) log(`  rebuilding invalid index ${name}`);
    if (!opts.concurrently || !m.post?.length) {
      const rebuilds = broken.map((n) => `REINDEX INDEX ${n};`).join('\n');
      const post = (m.post ?? []).map((p) => `${postSql(p, false)};`).join('\n');
      await db.exec(`BEGIN;\n${m.sql}\n${rebuilds}\n${post}\n${record}\nCOMMIT;`);
    } else {
      // Every statement is idempotent, so an interrupted run is finished by running migrate again.
      await db.exec(`BEGIN;\n${m.sql}\nCOMMIT;`);
      for (const name of broken) await db.exec(`REINDEX INDEX CONCURRENTLY ${name}`);
      for (const p of m.post) {
        const stmt = postSql(p, true);
        log(`  ${stmt.replace(/\s+/g, ' ').slice(0, 100)}`);
        await db.exec(stmt);
      }
      // Only record the migration once every index it builds is usable.
      const stillBroken = await invalidIndexes(db, names);
      if (stillBroken.length) {
        throw new Error(`migration ${m.id}: index ${stillBroken.join(', ')} is invalid after a concurrent build; run dossier migrate again`);
      }
      await db.exec(record);
    }
    applied.push(`${m.id}_${m.name}`);
  }
  return applied;
}

export class SchemaNotReadyError extends Error {
  constructor(public readonly current: number) {
    super(
      current === 0
        ? 'Dossier tables are missing. Run `npx dossier migrate` with DATABASE_URL set.'
        : `Dossier schema is at version ${current}, expected ${LATEST_MIGRATION}. Run \`npx dossier migrate\`.`,
    );
  }
}

/**
 * A development build of 0.4 shipped an earlier migration 5 to local databases. Those record
 * migration 5 as applied but lack what the released one creates, and cannot be upgraded in
 * place. Released installs never hit this.
 */
export class PrereleaseSchemaError extends SchemaNotReadyError {
  constructor() {
    super(5);
    this.message =
      'This database has a pre-release version of Dossier migration 5 (from a 0.4 development build): it records migration 5 as applied but lacks dossier_site_salts and the site foreign keys. It cannot be upgraded in place. Recreate the database (drop it, create it, run `npx dossier migrate`).';
  }
}

async function assertNoPrereleaseSchema(db: Db, applied: Set<number>): Promise<void> {
  if (!applied.has(5)) return;
  const { rows } = await db.query<{ salts: string | null; fk: boolean }>(
    `SELECT to_regclass('dossier_site_salts')::text AS salts,
            EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_site_vid_fkey') AS fk`,
  );
  if (!rows[0]?.salts || !rows[0]?.fk) throw new PrereleaseSchemaError();
}

const readyDbs = new WeakSet<Db>();

/** Throws SchemaNotReadyError when migrations are pending (or the schema is a pre-release one). Cached per process once ready. */
export async function assertSchemaReady(db: Db): Promise<void> {
  if (readyDbs.has(db)) return;
  const ids = await appliedMigrations(db);
  const current = ids.length ? Math.max(...ids) : 0;
  if (current < LATEST_MIGRATION) throw new SchemaNotReadyError(current);
  await assertNoPrereleaseSchema(db, new Set(ids));
  readyDbs.add(db);
}
