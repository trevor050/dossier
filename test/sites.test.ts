import {truncateFixture} from './reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createCollectHandler } from '../src/server/collect.js';
import { getConfig } from '../src/server/config.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { deleteLink } from '../src/server/links.js';
import { run03CollectorWrites } from './fixtures/v03-writes.js';
import { LATEST_MIGRATION, migrate, MIGRATIONS } from '../src/server/migrations.js';
import {
  createSite,
  hostMatches,
  invalidateSites,
  loadSites,
  parseSiteSettings,
  resolveSite,
  siteConfig,
  updateSite,
  type Site,
} from '../src/server/sites.js';

const TOKEN = 'test-admin-token-0123456789';
const COLLECTOR = 'dossier.example';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let db: Db;
let collect: ReturnType<typeof createCollectHandler>;
let admin: ReturnType<typeof createAdminHandler>;
let n = 0;

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  process.env.DOSSIER_PTR = '0';
  process.env.DOSSIER_ALLOWED_HOSTS = 'legacy.example';
  delete process.env.IPINFO_TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
  admin = createAdminHandler({ db });
  await createSite(db, { id: 'alpha', name: 'Alpha', hosts: ['alpha.example', 'www.alpha.example'] });
  await createSite(db, { id: 'beta', name: 'Beta', hosts: ['*.beta.example'], settings: { ip_storage: 'none', goals: 'signup:Signed up' } });
});

afterAll(async () => {
  delete process.env.DOSSIER_ALLOWED_HOSTS;
  await db.close();
});

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, identity_edges, session_ips, dossier_salts, team_networks CASCADE`);
  clearSaltCache();
});

function post(origin: string, body: unknown, ip = `198.51.100.${(n % 200) + 1}`) {
  return collect(
    new Request(`https://${COLLECTOR}/api/collect`, {
      method: 'POST',
      headers: { host: COLLECTOR, origin, 'user-agent': UA, 'accept-language': 'en-US' },
      body: JSON.stringify(body),
    }),
    { ip },
  );
}

const visit = (vid: string, sid: string, extra: Record<string, unknown> = {}) => ({
  vid,
  sid,
  scid: `cookie-${sid}`,
  page: '/',
  events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0, data: { path: '/' } }],
  ...extra,
});

function adminGet(route: string, params: Record<string, string> = {}) {
  const qs = new URLSearchParams({ api: route, ...params });
  return admin(new Request(`https://${COLLECTOR}/api/admin?${qs}`, { headers: { host: COLLECTOR, authorization: `Bearer ${TOKEN}` } }));
}
function adminPost(route: string, body: unknown, params: Record<string, string> = {}) {
  const qs = new URLSearchParams({ api: route, ...params });
  return admin(
    new Request(`https://${COLLECTOR}/api/admin?${qs}`, {
      method: 'POST',
      headers: { host: COLLECTOR, origin: `https://${COLLECTOR}`, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

const site = (id: string, hosts: string[], settings = {}): Site => ({ id, name: id, hosts, settings, hasServerKey: false, createdAt: '' });

describe('resolveSite', () => {
  const sites = [site('default', []), site('alpha', ['alpha.example']), site('beta', ['*.beta.example'])];
  const config = { allowedHosts: ['partner.example'], allowLocalhost: false };
  const req = (headers: Record<string, string>) => new Request('https://dossier.example/api/collect', { method: 'POST', headers });

  it('picks the site that lists the origin host, with CORS for cross-origin callers', () => {
    const r = resolveSite(req({ host: 'dossier.example', origin: 'https://alpha.example' }), sites, config);
    expect(r).toMatchObject({ ok: true, corsOrigin: 'https://alpha.example' });
    expect(r.ok && r.site.id).toBe('alpha');
    const b = resolveSite(req({ host: 'dossier.example', origin: 'https://shop.beta.example' }), sites, config);
    expect(b.ok && b.site.id).toBe('beta');
  });

  it('keeps the 0.3 rules for the default site', () => {
    const same = resolveSite(req({ host: 'dossier.example', origin: 'https://dossier.example' }), sites, config);
    expect(same).toMatchObject({ ok: true, corsOrigin: null });
    expect(same.ok && same.site.id).toBe('default');
    expect(resolveSite(req({ host: 'dossier.example', origin: 'https://partner.example' }), sites, config).ok).toBe(true);
    expect(resolveSite(req({ host: 'dossier.example', origin: 'https://evil.example' }), sites, config).ok).toBe(false);
    expect(resolveSite(req({ host: 'dossier.example', 'sec-fetch-site': 'same-origin' }), sites, config).ok).toBe(true);
    expect(resolveSite(req({ host: 'dossier.example' }), sites, config).ok).toBe(false);
  });

  it('accepts a same-origin proxied request (Host and Origin both the site host)', () => {
    const r = resolveSite(req({ host: 'alpha.example', origin: 'https://alpha.example' }), sites, config);
    expect(r).toMatchObject({ ok: true, corsOrigin: null });
    expect(r.ok && r.site.id).toBe('alpha');
  });

  it('only honors an explicit site that accepts the origin', () => {
    expect(resolveSite(req({ host: 'dossier.example', origin: 'https://alpha.example' }), sites, config, 'alpha').ok).toBe(true);
    expect(resolveSite(req({ host: 'dossier.example', origin: 'https://alpha.example' }), sites, config, 'beta')).toMatchObject({ ok: false, reason: 'origin' });
    expect(resolveSite(req({ host: 'dossier.example', origin: 'https://alpha.example' }), sites, config, 'nope')).toMatchObject({ ok: false, reason: 'unknown_site' });
  });

  it('matches wildcard hosts on subdomains only', () => {
    expect(hostMatches('*.beta.example', 'a.beta.example')).toBe(true);
    expect(hostMatches('*.beta.example', 'beta.example')).toBe(false);
    expect(hostMatches('*.beta.example', 'evilbeta.example')).toBe(false);
  });
});

describe('site settings', () => {
  it('drops unknown or invalid keys and falls back to the environment', () => {
    expect(parseSiteSettings({ team: true, ip_storage: 'weird', bogus: 1, goals: 'a:A' })).toEqual({ team: true, goals: 'a:A' });
    const base = getConfig();
    const cfg = siteConfig(base, site('x', [], { ip_storage: 'none', goals: 'signup:Signed up' }));
    expect(cfg.ipStorage).toBe('none');
    expect(cfg.goals).toEqual([{ name: 'signup', label: 'Signed up' }]);
    expect(cfg.botThreshold).toBe(base.botThreshold);
  });

  it('refuses a host that already belongs to another site', async () => {
    await expect(createSite(db, { id: 'gamma', hosts: ['alpha.example'] })).rejects.toThrow(/already belongs to site "alpha"/);
    await expect(createSite(db, { id: 'Bad Id' })).rejects.toThrow(/site id/);
    await expect(updateSite(db, 'beta', { settings: { nope: 1 } })).rejects.toThrow(/unknown setting/);
  });
});

describe('multi-site collector', () => {
  it('stores each site under its own id, and the default site keeps 0.3 behavior', async () => {
    expect((await post('https://alpha.example', visit('alpha-visitor-1', 'alpha-session-1'))).status).toBe(204);
    expect((await post('https://legacy.example', visit('legacy-visitor-1', 'legacy-session-1'))).status).toBe(204);
    expect((await post('https://x.beta.example', visit('beta-visitor-1', 'beta-session-1'))).status).toBe(204);
    expect((await post('https://unknown.example', visit('nobody-visitor', 'nobody-session'))).status).toBe(403);

    const { rows } = await db.query<{ sid: string; site_id: string; ip: string | null }>(`SELECT sid, site_id, ip FROM sessions ORDER BY sid`);
    expect(rows.map((r) => [r.sid, r.site_id])).toEqual([
      ['alpha-session-1', 'alpha'],
      ['beta-session-1', 'beta'],
      ['legacy-session-1', 'default'],
    ]);
    // beta stores no IP (its own setting), the others keep the env default (full).
    expect(rows.find((r) => r.sid === 'beta-session-1')!.ip).toBeNull();
    expect(rows.find((r) => r.sid === 'alpha-session-1')!.ip).not.toBeNull();
    const ev = await db.query<{ site_id: string; page: string }>(`SELECT site_id, page FROM events WHERE sid = 'alpha-session-1'`);
    expect(ev.rows[0]).toMatchObject({ site_id: 'alpha', page: '/' });
    const pv = await db.query<{ site_id: string }>(`SELECT site_id FROM identity_edges WHERE a LIKE 'vid:alpha%' OR b LIKE 'vid:alpha%'`);
    expect(pv.rows.length).toBeGreaterThan(0);
    expect(pv.rows.every((r) => r.site_id === 'alpha')).toBe(true);
  });

  it('never lets a visitor or session id cross sites', async () => {
    await post('https://alpha.example', visit('shared-visitor', 'shared-session'));
    // Same ids sent from beta: dropped, alpha's rows untouched.
    expect((await post('https://x.beta.example', visit('shared-visitor', 'shared-session', { page: '/beta' }))).status).toBe(204);
    expect((await post('https://x.beta.example', visit('shared-visitor', 'beta-own-session'))).status).toBe(204);
    const { rows } = await db.query<{ sid: string; site_id: string; page: string }>(`SELECT sid, site_id, page FROM sessions`);
    expect(rows).toEqual([{ sid: 'shared-session', site_id: 'alpha', page: '/' }]);
    const events = await db.query(`SELECT 1 FROM events WHERE site_id = 'beta'`);
    expect(events.rows).toHaveLength(0);
  });

  it('never merges people across sites, even with the same network and browser', async () => {
    const ip = '192.0.2.50';
    await post('https://alpha.example', visit('alpha-person-a', 'alpha-person-a-s', { scid: 'cookie-alpha-x' }), ip);
    await post('https://x.beta.example', visit('beta-person-b', 'beta-person-b-s', { scid: 'cookie-beta-y' }), ip);
    // beta stores no IP, so give alpha a second visitor on the same network to prove edges still link within a site.
    await post('https://alpha.example', visit('alpha-person-c', 'alpha-person-c-s', { scid: 'cookie-alpha-x' }), ip);
    const res = await adminGet('overview', { site: 'alpha', days: '30' });
    const data = (await res.json()) as { people: Array<{ vids: string[] }> };
    expect(data.people).toHaveLength(1);
    expect(data.people[0]!.vids.sort()).toEqual(['alpha-person-a', 'alpha-person-c']);
    const beta = (await (await adminGet('overview', { site: 'beta', days: '30' })).json()) as { people: Array<{ vids: string[] }> };
    expect(beta.people.map((p) => p.vids)).toEqual([['beta-person-b']]);
  });

  it('gives cookieless visitors per-site ids (a site with several hosts keeps one id)', async () => {
    const page = (p: string) => ({ ...visit(`mem-${++n}-vid`, `mem-${n}-sid`), page: p, cookieless: true });
    await post('https://alpha.example', page('/'), '192.0.2.77');
    await post('https://www.alpha.example', page('/about'), '192.0.2.77');
    await post('https://x.beta.example', page('/'), '192.0.2.77');
    const { rows } = await db.query<{ vid: string; site_id: string }>(`SELECT vid, site_id FROM visitors ORDER BY site_id`);
    expect(rows.map((r) => r.site_id)).toEqual(['alpha', 'beta']);
    expect(rows[0]!.vid).not.toBe(rows[1]!.vid);
    const salts = await db.query<{ site_id: string }>(`SELECT site_id FROM dossier_site_salts ORDER BY site_id`);
    expect(salts.rows.map((r) => r.site_id)).toEqual(expect.arrayContaining(['alpha', 'beta']));
    const sessions = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM sessions WHERE site_id = 'alpha'`);
    expect(sessions.rows[0]!.n).toBe(1);
  });

  it('resolves link tags only on their own site', async () => {
    const created = await adminPost('links', { label: 'Alpha recipient', slug: 'recipient' }, { site: 'alpha' });
    expect(created.status).toBe(200);
    // Same slug on another site is allowed and independent.
    expect((await adminPost('links', { label: 'Beta recipient', slug: 'recipient' }, { site: 'beta' })).status).toBe(200);
    await post('https://alpha.example', visit('alpha-linked', 'alpha-linked-s', { ref_tag: 'recipient' }));
    await post('https://legacy.example', visit('legacy-linked', 'legacy-linked-s', { ref_tag: 'recipient' }));
    const { rows } = await db.query<{ sid: string; link_id: string | null; site: string | null }>(
      `SELECT s.sid, s.link_id, l.site_id AS site FROM sessions s LEFT JOIN links l ON l.id = s.link_id ORDER BY s.sid`,
    );
    expect(rows).toEqual([
      { sid: 'alpha-linked-s', link_id: expect.any(String), site: 'alpha' },
      { sid: 'legacy-linked-s', link_id: null, site: null },
    ]);
    const list = (await (await adminGet('links', { site: 'alpha' })).json()) as { links: Array<{ slug: string; visits: number }> };
    expect(list.links).toEqual([expect.objectContaining({ slug: 'recipient', visits: 1 })]);
  });

  it('scopes admin data and commands to the requested site', async () => {
    await post('https://alpha.example', visit('alpha-only', 'alpha-only-s'));
    expect((await adminGet('person', { id: 'alpha-only', site: 'alpha' })).status).toBe(200);
    expect((await adminGet('person', { id: 'alpha-only' })).status).toBe(404);
    expect((await adminGet('session', { sid: 'alpha-only-s', site: 'beta' })).status).toBe(404);
    expect((await adminGet('overview', { site: 'nope' })).status).toBe(404);
    // Deleting through the wrong site does nothing.
    expect(await (await adminPost('delete', { vids: ['alpha-only'] }, { site: 'beta' })).json()).toEqual({ visitors: 0, sessions: 0, messages: 0 });
    expect((await db.query(`SELECT 1 FROM visitors WHERE vid = 'alpha-only'`)).rows).toHaveLength(1);
    const status = (await (await adminGet('status')).json()) as { sites: Array<{ id: string }> };
    expect(status.sites.map((s) => s.id)).toEqual(['default', 'alpha', 'beta']);
    const settings = (await (await adminGet('settings', { site: 'alpha' })).json()) as { storage: { sessions: number }; site: { id: string } };
    expect(settings.site.id).toBe('alpha');
    expect(settings.storage.sessions).toBe(1);
  });

  it('uses per-site goals', async () => {
    await post('https://x.beta.example', visit('beta-goal', 'beta-goal-s', { events: [{ type: 'signup', ts: new Date().toISOString(), seq: 1 }] }));
    const data = (await (await adminGet('overview', { site: 'beta', days: '30' })).json()) as { people: Array<{ goals: Array<{ name: string; label: string }> }> };
    expect(data.people[0]!.goals).toEqual([expect.objectContaining({ name: 'signup', label: 'Signed up', count: 1 })]);
  });

  it('picks up site changes after the cache is invalidated', async () => {
    expect((await post('https://new.example', visit('new-visitor', 'new-session'))).status).toBe(403);
    await updateSite(db, 'alpha', { addHosts: ['new.example'] });
    expect((await post('https://new.example', visit('new-visitor', 'new-session'))).status).toBe(204);
    await updateSite(db, 'alpha', { removeHosts: ['new.example'] });
    invalidateSites(db);
    expect((await loadSites(db)).find((s) => s.id === 'alpha')!.hosts).toEqual(['alpha.example', 'www.alpha.example']);
  });
});

describe('links: test flag and purge', () => {
  it('marks test links and purges their visits on delete', async () => {
    const res = await adminPost('links', { label: 'Smoke test', slug: 'smoke', test: true });
    const { link } = (await res.json()) as { link: { id: string; test: boolean } };
    expect(link.test).toBe(true);
    await post('https://legacy.example', visit('smoke-visitor', 'smoke-session', { ref_tag: 'smoke' }));
    await post('https://legacy.example', visit('smoke-visitor', 'other-session'));
    await post('https://legacy.example', visit('smoke-only', 'smoke-only-session', { ref_tag: 'smoke' }));

    const result = await deleteLink(db, 'default', link.id, { purge: true });
    expect(result).toEqual({ deleted: true, sessions: 2, visitors: 1 });
    const { rows } = await db.query<{ sid: string }>(`SELECT sid FROM sessions ORDER BY sid`);
    expect(rows.map((r) => r.sid)).toEqual(['other-session']);
    expect((await db.query(`SELECT 1 FROM visitors WHERE vid = 'smoke-only'`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT 1 FROM events WHERE sid = 'smoke-session'`)).rows).toHaveLength(0);
  });

  it('keeps visits when deleting without purge, through the admin API', async () => {
    const { link } = (await (await adminPost('links', { label: 'Keep me' })).json()) as { link: { id: string } };
    await post('https://legacy.example', visit('keep-visitor', 'keep-session', { ref_tag: 'keep-me' }));
    const res = await adminPost('link', { id: link.id, delete: true });
    expect(await res.json()).toMatchObject({ ok: true, deleted: true, sessions: 0 });
    expect((await db.query(`SELECT link_id FROM sessions WHERE sid = 'keep-session'`)).rows).toEqual([{ link_id: null }]);
  });
});

describe('upgrading a 0.3 database', () => {
  it('migrates to sites with every row in the default site and behaves the same', async () => {
    const old = await createPgliteDb();
    try {
      await old.exec(`CREATE TABLE dossier_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());`);
      for (const m of MIGRATIONS.filter((x) => x.id <= 4)) {
        await old.exec(`BEGIN;\n${m.sql}\nINSERT INTO dossier_migrations (id, name) VALUES (${m.id}, '${m.name}');\nCOMMIT;`);
      }
      await old.exec(`
        INSERT INTO visitors (vid, display_name) VALUES ('old-visitor-1', 'Old One');
        INSERT INTO links (id, slug, label) VALUES ('oldlnk1', 'old-recipient', 'Old recipient');
        INSERT INTO sessions (sid, vid, started_at, page, link_id, ip, user_agent)
          VALUES ('old-session-1', 'old-visitor-1', NOW() - INTERVAL '1 day', '/', 'oldlnk1', '203.0.113.9', 'UA');
        INSERT INTO events (sid, vid, ts, type) VALUES ('old-session-1', 'old-visitor-1', NOW() - INTERVAL '1 day', 'visit');
        INSERT INTO identity_edges (a, b, kind, weight, decay_lambda) VALUES ('scid:x', 'vid:old-visitor-1', 'vid_scid', 0.95, 0);
        INSERT INTO dossier_salts (day, salt) VALUES (CURRENT_DATE, 'salt-from-0-3');
      `);
      expect(await migrate(old)).toEqual(['5_sites-team-server-events', '6_site-analytics', '7_inbox-messages', '8_outreach-campaigns-sends', '9_alert-rules', '10_send-crm-notes', '11_send-manifest-rows','12_dashboard-tasks-deploys','13_dashboard-state-lifecycle','14_outreach-waiting','15_site-data-version','16_quiet-data-versions','17_network-types','18_network-sources-last-good','19_native-prospect-events','20_site-read-tokens','21_metrics-signals','22_metrics-alert-state','23_metric-alert-episodes']);
      const { rows } = await old.query<{ t: string; site_id: string }>(`
        SELECT 'visitors' AS t, site_id FROM visitors UNION ALL SELECT 'sessions', site_id FROM sessions
        UNION ALL SELECT 'events', site_id FROM events UNION ALL SELECT 'links', site_id FROM links
        UNION ALL SELECT 'edges', site_id FROM identity_edges`);
      expect(rows.every((r) => r.site_id === 'default')).toBe(true);
      expect(rows).toHaveLength(5);
      // The default site keeps 0.3's salt table and today's salt, so cookieless ids stay stable across the upgrade.
      expect((await old.query(`SELECT salt FROM dossier_salts`)).rows).toEqual([{ salt: 'salt-from-0-3' }]);
      expect((await old.query(`SELECT id FROM sites`)).rows).toEqual([{ id: 'default' }]);
      const max = await old.query<{ n: number }>(`SELECT MAX(id)::int AS n FROM dossier_migrations`);
      expect(max.rows[0]!.n).toBe(LATEST_MIGRATION);

      // The unchanged dashboard API works on the migrated data.
      const oldAdmin = createAdminHandler({ db: old });
      const res = await oldAdmin(
        new Request(`https://${COLLECTOR}/api/admin?api=overview&days=30`, { headers: { host: COLLECTOR, authorization: `Bearer ${TOKEN}` } }),
      );
      const data = (await res.json()) as { links: Array<{ slug: string; opened: boolean }> };
      expect(data.links).toEqual([expect.objectContaining({ slug: 'old-recipient', opened: true })]);
      expect(await migrate(old)).toEqual([]);

      // Migrate-then-deploy: the 0.3 collector keeps writing to the migrated schema meanwhile.
      await run03CollectorWrites(old, 'during-deploy');
      const written = await old.query<{ site_id: string; n: number }>(
        `SELECT site_id, COUNT(*)::int AS n FROM sessions WHERE sid = 'v03-during-deploy-session' GROUP BY site_id`,
      );
      expect(written.rows).toEqual([{ site_id: 'default', n: 1 }]);
      // The retention job's instance-wide index is still there.
      const idx = await old.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE indexname = 'idx_sessions_started_at'`);
      expect(idx.rows).toHaveLength(1);
    } finally {
      await old.close();
    }
  });

  it('accepts every 0.3 collector write on a freshly migrated database', async () => {
    await run03CollectorWrites(db, 'fresh');
    expect((await db.query(`SELECT 1 FROM events WHERE sid = 'v03-fresh-session'`)).rows).toHaveLength(1);
  });

  it('can build indexes concurrently, outside the migration transaction', async () => {
    const big = await createPgliteDb();
    try {
      const log: string[] = [];
      expect(await migrate(big, (m) => log.push(m), { concurrently: true })).toHaveLength(MIGRATIONS.length);
      expect(log.some((l) => l.includes('CREATE UNIQUE INDEX CONCURRENTLY'))).toBe(true);
      const { rows } = await big.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('sessions_site_vid_fkey', 'events_site_sid_fkey') ORDER BY conname`,
      );
      expect(rows).toEqual([
        { conname: 'events_site_sid_fkey', convalidated: true },
        { conname: 'sessions_site_vid_fkey', convalidated: true },
      ]);
      expect(await migrate(big, () => {}, { concurrently: true })).toEqual([]);
    } finally {
      await big.close();
    }
  });
});
