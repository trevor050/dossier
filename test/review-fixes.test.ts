import {truncateFixture} from './reset-prospect-events.js';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { AccessError, JWKS_STALE_GRACE_MS, JwksCache, teamOrigin, verifyAccessJwt } from '../src/server/cfaccess.js';
import { createCollectHandler } from '../src/server/collect.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { clearTeamMemo, networkHash } from '../src/server/network.js';
import { forwardedFor } from '../src/server/node.js';
import { createHealthHandler, startServer } from '../src/server/serve.js';
import { storeServerEvents } from '../src/server/server-events.js';
import { createSite, getSite, normalizeHost, resolveSite, siteForHost, updateSite, type Site } from '../src/server/sites.js';

/** One regression test per finding of the independent review of PR #7. */

const TOKEN = 'test-admin-token-0123456789';
const COLLECTOR = 'dossier.example';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let db: Db;
let collect: ReturnType<typeof createCollectHandler>;
let admin: ReturnType<typeof createAdminHandler>;

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  process.env.DOSSIER_PTR = '0';
  delete process.env.IPINFO_TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
  admin = createAdminHandler({ db });
  await createSite(db, { id: 'alpha', hosts: ['alpha.example'] });
  await createSite(db, { id: 'beta', hosts: ['beta.example'] });
  await createSite(db, { id: 'office', hosts: ['office.example'], settings: { team: true, goals: 'signup' } });
  await updateSite(db, 'alpha', { settings: { goals: 'signup', notify_url: 'https://ntfy.sh/super-secret-topic?auth=abc' } });
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, identity_edges, session_ips, dossier_salts, dossier_site_salts, team_networks CASCADE`);
  await db.exec(`DELETE FROM events`);
  clearSaltCache();
  clearTeamMemo();
});

const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();

function browser(origin: string, body: Record<string, unknown>, ip: string) {
  return collect(
    new Request(`https://${COLLECTOR}/api/collect`, {
      method: 'POST',
      headers: { host: COLLECTOR, origin, 'user-agent': UA, 'accept-language': 'en-US' },
      body: JSON.stringify(body),
    }),
    { ip },
  );
}

describe('P1-2: cross-site isolation under concurrency', () => {
  it('never stores a session on one site for a visitor of another, even when both race', async () => {
    for (let i = 0; i < 5; i++) {
      const vid = `racing-visitor-${i}`;
      await Promise.all([
        browser('https://alpha.example', { vid, sid: `race-alpha-${i}`, page: '/', events: [{ type: 'visit', seq: 0 }] }, '192.0.2.1'),
        browser('https://beta.example', { vid, sid: `race-beta-${i}`, page: '/', events: [{ type: 'visit', seq: 0 }] }, '192.0.2.2'),
      ]);
    }
    const { rows } = await db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM sessions s JOIN visitors v ON v.vid = s.vid WHERE v.site_id <> s.site_id`,
    );
    expect(rows[0]!.n).toBe(0);
    const owners = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM visitors WHERE vid LIKE 'racing-visitor-%'`);
    expect(owners.rows[0]!.n).toBe(5);
  });

  it('is enforced by the database itself', async () => {
    await browser('https://alpha.example', { vid: 'owned-by-alpha', sid: 'alpha-owned-s', page: '/', events: [] }, '192.0.2.3');
    await expect(
      db.query(`INSERT INTO sessions (sid, vid, started_at, site_id) VALUES ('beta-steals', 'owned-by-alpha', NOW(), 'beta')`),
    ).rejects.toThrow();
    await expect(
      db.query(`INSERT INTO events (sid, vid, ts, type, site_id) VALUES ('alpha-owned-s', 'owned-by-alpha', NOW(), 'x', 'beta')`),
    ).rejects.toThrow();
  });
});

describe('P2-1: client IP from X-Forwarded-For', () => {
  it('takes the entry the nearest trusted proxy appended, not the client-supplied first one', () => {
    expect(forwardedFor('1.1.1.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(forwardedFor('1.1.1.1, 203.0.113.9, 10.0.0.2', 2)).toBe('203.0.113.9');
    expect(forwardedFor('203.0.113.9', 3)).toBeNull();
    expect(forwardedFor(undefined)).toBeNull();
  });
});

describe('P2-2: Cloudflare Access key cache', () => {
  const TEAM = 'acme.cloudflareaccess.com';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
  const token = (exp: number) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({ iss: `https://${TEAM}`, aud: ['aud'], email: 'a@b.example', exp })).toString('base64url');
    return `${h}.${p}.${createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url')}`;
  };
  const config = { teamDomain: TEAM, audiences: ['aud'], allowedEmails: [] };

  it('backs off after failures and fails closed once cached keys are too stale', async () => {
    let up = true;
    let fetches = 0;
    const cache = new JwksCache(async () => {
      fetches++;
      if (!up) throw new Error('unreachable');
      return { ok: true, status: 200, json: async () => ({ keys: [jwk] }) };
    });
    const t0 = Date.now();
    const exp = Math.floor(t0 / 1000) + 10 * 86400;
    await verifyAccessJwt(token(exp), config, cache, t0);
    up = false;
    const afterTtl = t0 + 61 * 60_000;
    // Stale but within grace: still verifies; the failed refresh is not retried on every request.
    for (let i = 0; i < 5; i++) await verifyAccessJwt(token(exp), config, cache, afterTtl + i * 1000);
    expect(fetches).toBe(2);
    // Past TTL + grace: refuses, whatever the token.
    const tooLate = t0 + 60 * 60_000 + JWKS_STALE_GRACE_MS + 60_000;
    await expect(verifyAccessJwt(token(exp), config, cache, tooLate)).rejects.toBeInstanceOf(AccessError);
    up = true;
    await expect(verifyAccessJwt(token(exp), config, cache, tooLate + 10 * 60_000)).resolves.toMatchObject({ email: 'a@b.example' });
  });

  it('allows a plaintext issuer only with the explicit flag, in any environment', () => {
    expect(teamOrigin('http://127.0.0.1:9999', {})).toBe('https://127.0.0.1:9999');
    expect(teamOrigin('http://127.0.0.1:9999', { NODE_ENV: 'development' })).toBe('https://127.0.0.1:9999');
    expect(teamOrigin('http://127.0.0.1:9999', { NODE_ENV: 'production' })).toBe('https://127.0.0.1:9999');
    expect(teamOrigin('http://127.0.0.1:9999', { DOSSIER_ALLOW_INSECURE_ACCESS_ISSUER: '1' })).toBe('http://127.0.0.1:9999');
    expect(teamOrigin('http://127.0.0.1:9999', { NODE_ENV: 'production', DOSSIER_ALLOW_INSECURE_ACCESS_ISSUER: '1' })).toBe('http://127.0.0.1:9999');
    expect(teamOrigin('http://evil.example', { DOSSIER_ALLOW_INSECURE_ACCESS_ISSUER: '1' })).toBe('https://evil.example');
  });
});

describe('P2-3: host normalization and precedence', () => {
  const site = (id: string, hosts: string[]): Site => ({ id, name: id, hosts, settings: {}, hasServerKey: false, createdAt: '' });

  it('normalizes configured and request hosts the same way', () => {
    expect(normalizeHost('Shop.Example.com:443')).toBe('shop.example.com');
    expect(normalizeHost('https://shop.example.com:80/path')).toBe('shop.example.com');
    expect(normalizeHost('bücher.example')).toBe('xn--bcher-kva.example');
    expect(normalizeHost('*.Bücher.example')).toBe('*.xn--bcher-kva.example');
    expect(normalizeHost('example.com.')).toBe('example.com');
    expect(normalizeHost('shop.example.com:8443')).toBe('shop.example.com:8443');
    expect(normalizeHost('bad host')).toBeNull();
  });

  it('lets the most specific host win, whatever the site order', () => {
    const wild = site('wild', ['*.example.com']);
    const deep = site('deep', ['*.shop.example.com']);
    const shop = site('shop', ['shop.example.com']);
    for (const order of [[wild, deep, shop], [shop, deep, wild], [deep, wild, shop]]) {
      expect(siteForHost(order, 'shop.example.com')?.id).toBe('shop');
      expect(siteForHost(order, 'a.shop.example.com')?.id).toBe('deep');
      expect(siteForHost(order, 'blog.example.com')?.id).toBe('wild');
    }
    const req = new Request('https://dossier.example/api/collect', { method: 'POST', headers: { host: 'dossier.example', origin: 'https://xn--bcher-kva.example' } });
    const r = resolveSite(req, [site('default', []), site('books', [normalizeHost('bücher.example')!])], { allowedHosts: [], allowLocalhost: false });
    expect(r.ok && r.site.id).toBe('books');
  });

  it('rejects the same host written differently on two sites', async () => {
    await createSite(db, { id: 'gamma', hosts: ['gamma.example'] });
    await expect(updateSite(db, 'beta', { addHosts: ['GAMMA.example:443'] })).rejects.toThrow(/already belongs to site "gamma"/);
    expect((await getSite(db, 'gamma'))!.hosts).toEqual(['gamma.example']);
  });
});

describe('P2-4: settings never echo secrets; retention says it is instance-wide', () => {
  it('redacts the notification URL to its host', async () => {
    const res = await admin(new Request(`https://${COLLECTOR}/api/admin?api=settings&site=alpha`, { headers: { authorization: `Bearer ${TOKEN}` } }));
    const text = await res.text();
    expect(text).not.toContain('super-secret-topic');
    expect(text).not.toContain('auth=abc');
    const data = JSON.parse(text) as { site: { settings: Record<string, unknown> }; retention_scope: string };
    expect(data.site.settings).toMatchObject({ notify_targets: ['ntfy.sh'] });
    expect(data.site.settings.notify_url).toBeUndefined();
    expect(data.retention_scope).toBe('instance');
  });
});

describe('P2-5: server event joins', () => {
  const visit = (sid: string, page: string, ip: string, events: Array<[string, number, string?]>, startedSecondsAgo = 300) =>
    browser(
      'https://alpha.example',
      {
        vid: `v-${sid}`,
        sid,
        page,
        events: [{ type: 'visit', ts: ago(startedSecondsAgo), seq: 0, data: { path: page } }, ...events.map(([type, s], i) => ({ type, ts: ago(s), seq: i + 1 }))],
      },
      ip,
    );
  const site = async () => (await getSite(db, 'alpha'))!;

  it('does not attach an explicit-sid event dated before the session started', async () => {
    await visit('late-session', '/', '192.0.2.10', [], 60);
    const [before, after] = await storeServerEvents(db, await site(), [
      { name: 'early_event', ts: new Date(Date.now() - 10 * 60_000), sid: 'late-session', vid: null, page: null, props: null, ip: null, staff: false },
      { name: 'later_event', ts: new Date(), sid: 'late-session', vid: null, page: null, props: null, ip: null, staff: false },
    ]);
    expect(before).toMatchObject({ sid: null, joined: null });
    expect(after).toMatchObject({ sid: 'late-session', joined: 'sid' });
  });

  it('matches a form only when the submit happened on the event page', async () => {
    const ip = '192.0.2.11';
    // Visited /contact earlier, then submitted the newsletter form on /newsletter.
    await browser('https://alpha.example', { vid: 'v-news', sid: 'news-session', page: '/contact', events: [{ type: 'visit', ts: ago(400), seq: 0, data: { path: '/contact' } }] }, ip);
    await browser('https://alpha.example', { vid: 'v-news', sid: 'news-session', page: '/newsletter', events: [{ type: 'form_submit', ts: ago(20), seq: 1 }] }, ip);
    const [contact] = await storeServerEvents(db, await site(), [
      { name: 'form_delivered', ts: new Date(), sid: null, vid: null, page: '/contact', props: null, ip, staff: false },
    ]);
    expect(contact!.joined).not.toBe('form');
    const [news] = await storeServerEvents(db, await site(), [
      { name: 'form_delivered', ts: new Date(), sid: null, vid: null, page: '/newsletter', props: null, ip, staff: false },
    ]);
    expect(news).toMatchObject({ sid: 'news-session', joined: 'form' });
  });

  it('only uses network observations at or before the event, never later ones', async () => {
    const office = '192.0.2.13';
    // Viewed /pricing ten minutes ago from another network...
    await browser('https://alpha.example', { vid: 'v-later', sid: 'later-net-session', page: '/pricing', events: [{ type: 'visit', ts: ago(600), seq: 0, data: { path: '/pricing' } }] }, '192.0.2.99');
    // ...and only shows up on the event's network now, on /other, four minutes after the event.
    await browser('https://alpha.example', { vid: 'v-later', sid: 'later-net-session', page: '/other', events: [{ type: 'pageview', ts: ago(0), seq: 1, data: { path: '/other' } }] }, office);
    const [e] = await storeServerEvents(db, await site(), [
      { name: 'quote_requested', ts: new Date(Date.now() - 4 * 60_000), sid: null, vid: null, page: '/pricing', props: null, ip: office, staff: false },
    ]);
    expect(e).toMatchObject({ sid: null, joined: null });
    // The same network seen before the event does count.
    const [f] = await storeServerEvents(db, await site(), [
      { name: 'quote_requested', ts: new Date(Date.now() + 1000), sid: null, vid: null, page: '/pricing', props: null, ip: office, staff: false },
    ]);
    expect(f).toMatchObject({ sid: 'later-net-session', joined: 'page' });
  });

  it('leaves an event unattached when its IP cannot be compared any more (salt gone)', async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
    await db.query(`INSERT INTO visitors (vid, site_id) VALUES ('old-visitor-x', 'alpha')`);
    await db.query(
      `INSERT INTO sessions (sid, vid, started_at, page, site_id, net_hash) VALUES ('old-session-x', 'old-visitor-x', $1, '/rare', 'alpha', 'nh_gone')`,
      [new Date(threeDaysAgo.getTime() - 60_000).toISOString()],
    );
    await db.query(`INSERT INTO events (sid, vid, ts, type, site_id, page) VALUES ('old-session-x', 'old-visitor-x', $1, 'visit', 'alpha', '/rare')`, [
      new Date(threeDaysAgo.getTime() - 30_000).toISOString(),
    ]);
    const input = { name: 'lookup', ts: threeDaysAgo, sid: null, vid: null, page: '/rare', props: null, staff: false };
    // Without an IP the unambiguous page match is still allowed...
    expect((await storeServerEvents(db, await site(), [{ ...input, ip: null }]))[0]).toMatchObject({ sid: 'old-session-x', joined: 'page' });
    // ...but an IP we can no longer hash must not silently become a page-only join.
    expect((await storeServerEvents(db, await site(), [{ ...input, ip: '192.0.2.12' }]))[0]).toMatchObject({ sid: null, joined: null });
  });
});

describe('P2-6: team status per request day; staff events never count as goals', () => {
  it('judges each request on its own day and flags only that day when a network turns team', async () => {
    const home = '198.51.100.30';
    await browser('https://alpha.example', { vid: 'tab-visitor', sid: 'midnight-tab', page: '/', events: [{ type: 'visit', ts: ago(60), seq: 0 }] }, home);
    // Pretend the session started yesterday on a team network: its stored hash and flag are yesterday's.
    await db.query(`UPDATE sessions SET net_hash = 'nh_yesterday', staff = true WHERE sid = 'midnight-tab'`);
    await db.query(`UPDATE events SET net_hash = 'nh_yesterday', staff = true WHERE sid = 'midnight-tab'`);

    // Today the same tab sends more events from a network that is not team today.
    await browser('https://alpha.example', { vid: 'tab-visitor', sid: 'midnight-tab', page: '/', events: [{ type: 'signup', ts: ago(5), seq: 1 }] }, home);
    const today = await networkHash(db, home);
    let rows = (await db.query<{ type: string; staff: boolean; net_hash: string }>(`SELECT type, staff, net_hash FROM events WHERE sid = 'midnight-tab' ORDER BY seq`)).rows;
    expect(rows).toEqual([
      { type: 'visit', staff: true, net_hash: 'nh_yesterday' },
      { type: 'signup', staff: false, net_hash: today },
    ]);

    // Later today the network loads a team site: today's events of the tab are flagged, nothing else.
    await browser('https://office.example', { vid: 'office-v', sid: 'office-s', page: '/', events: [] }, home);
    rows = (await db.query<{ type: string; staff: boolean; net_hash: string }>(`SELECT type, staff, net_hash FROM events WHERE sid = 'midnight-tab' ORDER BY seq`)).rows;
    expect(rows.map((r) => r.staff)).toEqual([true, true]);
  });

  it('leaves staff events out of goals in a non-staff session', async () => {
    await browser('https://alpha.example', { vid: 'real-visitor', sid: 'real-session', page: '/', events: [{ type: 'visit', seq: 0 }] }, '198.51.100.40');
    await storeServerEvents(db, (await getSite(db, 'alpha'))!, [
      { name: 'signup', ts: new Date(), sid: 'real-session', vid: null, page: null, props: null, ip: null, staff: true },
    ]);
    const get = async (extra = '') =>
      (await (await admin(new Request(`https://${COLLECTOR}/api/admin?api=overview&site=alpha${extra}`, { headers: { authorization: `Bearer ${TOKEN}` } }))).json()) as {
        people: Array<{ goals: unknown[] }>;
      };
    expect((await get()).people[0]!.goals).toEqual([]);
    expect((await get('&staff=1')).people[0]!.goals).toEqual([expect.objectContaining({ name: 'signup', count: 1 })]);
    const person = (await (await admin(new Request(`https://${COLLECTOR}/api/admin?api=person&id=real-visitor&site=alpha`, { headers: { authorization: `Bearer ${TOKEN}` } }))).json()) as {
      person: { goals: unknown[] };
    };
    expect(person.person.goals).toEqual([]);
  });
});

describe('migrations: invalid indexes and pre-release schemas', () => {
  it('rebuilds an index an interrupted concurrent build left invalid before recording the migration', async () => {
    const m = await createPgliteDb();
    try {
      await migrate(m);
      await m.exec(`DELETE FROM dossier_migrations WHERE id = 5; UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_links_site_slug'::regclass;`);
      const log: string[] = [];
      expect(await migrate(m, (l) => log.push(l), { concurrently: true })).toEqual(['5_sites-team-server-events']);
      expect(log).toContain('  rebuilding invalid index idx_links_site_slug');
      const { rows } = await m.query<{ valid: boolean }>(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'idx_links_site_slug'::regclass`);
      expect(rows).toEqual([{ valid: true }]);
    } finally {
      await m.close();
    }
  });

  it('fails without recording when an index cannot be built, and records once it can', async () => {
    const m = await createPgliteDb();
    try {
      await migrate(m);
      // Simulate a failed unique build: invalid index, plus data that violates it.
      await m.exec(`DELETE FROM dossier_migrations WHERE id = 5; DROP INDEX idx_links_site_slug;
        INSERT INTO links (id, slug, label) VALUES ('dupe0001', 'dupe', 'A'), ('dupe0002', 'dupe', 'B');`);
      await expect(migrate(m, () => {}, { concurrently: true })).rejects.toThrow();
      expect((await m.query(`SELECT 1 FROM dossier_migrations WHERE id = 5`)).rows).toHaveLength(0);
      await m.exec(`DELETE FROM links WHERE id = 'dupe0002'`);
      expect(await migrate(m, () => {}, { concurrently: true })).toEqual(['5_sites-team-server-events']);
    } finally {
      await m.close();
    }
  });

  it('refuses a database that applied the pre-release migration 5, with a clear message', async () => {
    const m = await createPgliteDb();
    try {
      await migrate(m);
      await m.exec(`DROP TABLE dossier_site_salts; ALTER TABLE sessions DROP CONSTRAINT sessions_site_vid_fkey;`);
      await expect(migrate(m)).rejects.toThrow(/pre-release version of Dossier migration 5.*Recreate the database/);
      const { assertSchemaReady } = await import('../src/server/migrations.js');
      await expect(assertSchemaReady(m)).rejects.toThrow(/Recreate the database/);
      const res = await createHealthHandler({ db: m })(new Request('http://x/api/health'));
      expect(await res.json()).toMatchObject({ status: 'prerelease_schema' });
    } finally {
      await m.close();
    }
  });
});

describe('P3: health and shutdown', () => {
  it('reports a database outage as unreachable, not as pending migrations', async () => {
    const broken = { query: async () => Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })), exec: async () => {}, close: async () => {} };
    const res = await createHealthHandler({ db: broken as unknown as Db })(new Request('http://x/api/health'));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: 'database_unreachable' });
  });

  it('finishes shutdown within its timeout even if the pool never closes', async () => {
    const real = await createPgliteDb();
    await migrate(real);
    const wedged: Db = { query: (t, p) => real.query(t, p), exec: (s) => real.exec(s), close: () => new Promise(() => {}) };
    const s = await startServer({ db: wedged, port: 0, host: '127.0.0.1', retentionMinutes: 0, shutdownTimeoutMs: 300 });
    const started = Date.now();
    await s.close('test');
    expect(Date.now() - started).toBeLessThan(2000);
    await real.close();
  });
});
