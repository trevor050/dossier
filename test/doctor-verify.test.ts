import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cspProblems, runDoctor } from '../src/cli/doctor.js';
import type { Check } from '../src/cli/common.js';
import { runVerify } from '../src/cli/verify.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, invalidateSites, issueServerKey } from '../src/server/sites.js';

let db: Db;
const TOKEN = 'doctor-admin-token-0123456789';
const baseEnv = { DATABASE_URL: 'postgres://unused', DOSSIER_ADMIN_TOKEN: TOKEN, DOSSIER_PUBLIC_URL: 'https://dossier.example' };

beforeAll(async () => {
  process.env.DOSSIER_PTR = '0';
  delete process.env.IPINFO_TOKEN;
  delete process.env.DOSSIER_IP_STORAGE;
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'blog', hosts: ['blog.example'], settings: { persist: 'none', ip_storage: 'truncated' } });
  await createSite(db, { id: 'nohosts' });
  await createSite(db, { id: 'full', hosts: ['full.example'], settings: { persist: 'localStorage', ip_storage: 'full' } });
});
afterAll(async () => db.close());
beforeEach(() => {
  clearSaltCache();
  invalidateSites(db);
});

const byId = (checks: Check[], id: string) => checks.find((c) => c.id === id);

describe('dossier doctor', () => {
  it('database.url: fails without DATABASE_URL and says how to set one', async () => {
    const checks = await runDoctor({ env: {} });
    expect(byId(checks, 'database.url')).toMatchObject({ status: 'fail' });
    expect(byId(checks, 'database.url')!.fix).toMatch(/pglite:/);
  });

  it('database.reachable: fails when the database refuses connections', async () => {
    const broken: Db = { query: async () => Promise.reject(new Error('ECONNREFUSED')), exec: async () => {}, close: async () => {} };
    const checks = await runDoctor({ db: broken, env: baseEnv, offline: true });
    expect(byId(checks, 'database.reachable')).toMatchObject({ status: 'fail', message: 'cannot connect: ECONNREFUSED' });
  });

  it('database.migrations: fails on an empty database, passes when migrated', async () => {
    const empty = await createPgliteDb();
    try {
      const checks = await runDoctor({ db: empty, env: baseEnv, offline: true });
      expect(byId(checks, 'database.migrations')).toMatchObject({ status: 'fail', fix: expect.stringContaining('dossier migrate') });
    } finally {
      await empty.close();
    }
    const ok = await runDoctor({ db, env: baseEnv, offline: true });
    expect(byId(ok, 'database.migrations')!.status).toBe('pass');
  });

  it('auth.admin: fails without a token or with a short one, passes with a long one', async () => {
    expect(byId(await runDoctor({ db, env: { ...baseEnv, DOSSIER_ADMIN_TOKEN: '' }, offline: true }), 'auth.admin')!.status).toBe('fail');
    expect(byId(await runDoctor({ db, env: { ...baseEnv, DOSSIER_ADMIN_TOKEN: 'short' }, offline: true }), 'auth.admin')!.status).toBe('fail');
    expect(byId(await runDoctor({ db, env: baseEnv, offline: true }), 'auth.admin')!.status).toBe('pass');
  });

  it('auth.access: fails when Access sign-in is on without its settings', async () => {
    const env = { ...baseEnv, DOSSIER_AUTH: 'cloudflare-access' };
    expect(byId(await runDoctor({ db, env, offline: true }), 'auth.access')).toMatchObject({ status: 'fail', message: expect.stringContaining('DOSSIER_CF_TEAM_DOMAIN') });
    const ok = await runDoctor({ db, env: { ...env, DOSSIER_CF_TEAM_DOMAIN: 'team.cloudflareaccess.com', DOSSIER_CF_AUD: 'aud' }, offline: true });
    expect(byId(ok, 'auth.access')!.status).toBe('pass');
  });

  it('env.public_url: warns when unset', async () => {
    expect(byId(await runDoctor({ db, env: { ...baseEnv, DOSSIER_PUBLIC_URL: '' }, offline: true }), 'env.public_url')!.status).toBe('warn');
    expect(byId(await runDoctor({ db, env: baseEnv, offline: true }), 'env.public_url')!.status).toBe('pass');
  });

  it('site.<id>.exists: fails for an unknown site', async () => {
    expect(byId(await runDoctor({ db, env: baseEnv, siteId: 'ghost', offline: true }), 'site.ghost.exists')).toMatchObject({ status: 'fail', fix: expect.stringContaining('site apply') });
    expect(byId(await runDoctor({ db, env: baseEnv, siteId: 'blog', offline: true }), 'site.blog.exists')!.status).toBe('pass');
  });

  it('site.<id>.hosts: fails for a browser site without hosts', async () => {
    const checks = await runDoctor({ db, env: baseEnv, offline: true });
    expect(byId(checks, 'site.nohosts.hosts')).toMatchObject({ status: 'fail', fix: expect.stringContaining('--add-host') });
    expect(byId(checks, 'site.blog.hosts')!.status).toBe('pass');
  });

  it('site.<id>.settings: warns about stored values the runtime ignores', async () => {
    await db.query(`UPDATE sites SET settings = settings || '{"persist":"forever","timezne":"UTC"}'::jsonb WHERE id = 'full'`);
    invalidateSites(db);
    try {
      const c = byId(await runDoctor({ db, env: baseEnv, siteId: 'full', offline: true }), 'site.full.settings')!;
      expect(c.status).toBe('warn');
      expect(c.message).toMatch(/persist: must be one of/);
      expect(c.message).toMatch(/unknown key "timezne" \(did you mean "timezone"\?\)/);
    } finally {
      await db.query(`UPDATE sites SET settings = settings - 'timezne' || '{"persist":"localStorage"}'::jsonb WHERE id = 'full'`);
      invalidateSites(db);
    }
    expect(byId(await runDoctor({ db, env: baseEnv, siteId: 'full', offline: true }), 'site.full.settings')!.status).toBe('pass');
  });

  it('site.<id>.server_key: info when unused, fail when the site receives backend messages, pass when set', async () => {
    expect(byId(await runDoctor({ db, env: baseEnv, siteId: 'blog', offline: true }), 'site.blog.server_key')!.status).toBe('info');
    await db.query(`INSERT INTO messages (id, site_id, kind, sender) VALUES ('doctor-msg-1', 'blog', 'form', 'form')`);
    expect(byId(await runDoctor({ db, env: baseEnv, siteId: 'blog', offline: true }), 'site.blog.server_key')!.status).toBe('fail');
    await issueServerKey(db, 'blog');
    invalidateSites(db);
    expect(byId(await runDoctor({ db, env: baseEnv, siteId: 'blog', offline: true }), 'site.blog.server_key')!.status).toBe('pass');
  });

  it('reports privacy mode, modules and retention', async () => {
    const checks = await runDoctor({ db, env: baseEnv, siteId: 'blog', offline: true });
    expect(byId(checks, 'site.blog.privacy')).toMatchObject({ status: 'info', data: { persist: 'none', ip_storage: 'truncated', cookieless_by_default: true } });
    expect(byId(checks, 'site.blog.modules')!.data).toMatchObject({ preset: null, inbox: true, outreach: true, metrics: false, in_use: { outreach_sends: false } });
    expect(byId(checks, 'retention')!.data).toMatchObject({ retention_human_days: 365 });
  });

  it('collector.*: probes the deployed collector, CORS per host and the page CSP', async () => {
    const fake = (opts: { script?: boolean; cors?: boolean; csp?: string }): typeof fetch =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://dossier.example/api/collect' && (init?.method ?? 'GET') === 'GET') {
          return new Response('x', { status: opts.script ? 200 : 404, headers: { 'content-type': opts.script ? 'application/javascript' : 'text/html' } });
        }
        if (init?.method === 'OPTIONS') {
          const origin = (init.headers as Record<string, string>).origin!;
          return new Response(null, { status: opts.cors ? 204 : 403, headers: opts.cors ? { 'access-control-allow-origin': origin } : {} });
        }
        return new Response('<html>', { status: 200, headers: opts.csp ? { 'content-security-policy': opts.csp } : {} });
      }) as typeof fetch;

    const down = await runDoctor({ db, env: baseEnv, siteId: 'blog', fetch: fake({}) });
    expect(byId(down, 'collector.script')!.status).toBe('fail');

    const bad = await runDoctor({ db, env: baseEnv, siteId: 'blog', fetch: fake({ script: true, cors: false, csp: "default-src 'self'" }) });
    expect(byId(bad, 'collector.script')!.status).toBe('pass');
    expect(byId(bad, 'site.blog.origin.blog.example')).toMatchObject({ status: 'fail', fix: expect.stringContaining('blog.example') });
    expect(byId(bad, 'site.blog.csp.blog.example')).toMatchObject({ status: 'fail', message: expect.stringContaining('script-src and connect-src') });

    const good = await runDoctor({ db, env: baseEnv, siteId: 'blog', fetch: fake({ script: true, cors: true, csp: "default-src 'self'; script-src 'self' https://dossier.example; connect-src 'self' https://dossier.example" }) });
    expect(good.filter((c) => c.status === 'fail')).toEqual([]);
  });

  it('collector.*: probes the port a host carries, and the exact pages given with --page-url', async () => {
    await createSite(db, { id: 'local', hosts: ['localhost:3000'], settings: { persist: 'none' } });
    invalidateSites(db);
    const seen: Array<{ url: string; origin?: string }> = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://dossier.example/api/collect' && (init?.method ?? 'GET') === 'GET') return new Response('x', { status: 200, headers: { 'content-type': 'application/javascript' } });
      if (init?.method === 'OPTIONS') {
        const origin = (init.headers as Record<string, string>).origin!;
        seen.push({ url, origin });
        return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin } });
      }
      seen.push({ url });
      return new Response('<html>', { status: 200, headers: { 'content-security-policy': "default-src 'self'" } });
    }) as typeof fetch;

    const byHost = await runDoctor({ db, env: baseEnv, siteId: 'local', fetch: fake });
    expect(seen).toEqual([{ url: 'https://dossier.example/api/collect', origin: 'http://localhost:3000' }, { url: 'http://localhost:3000/' }]);
    expect(byId(byHost, 'site.local.csp.localhost:3000')).toMatchObject({ status: 'fail', message: expect.stringContaining('http://localhost:3000/') });

    seen.length = 0;
    const byPage = await runDoctor({ db, env: baseEnv, siteId: 'local', fetch: fake, pageUrls: ['http://localhost:3000/contact', 'http://localhost:4000/'] });
    expect(seen).toEqual([{ url: 'https://dossier.example/api/collect', origin: 'http://localhost:3000' }, { url: 'http://localhost:3000/contact' }]);
    expect(byId(byPage, 'site.local.origin.localhost:3000')!.status).toBe('pass');
    expect(byId(byPage, 'page_url.localhost:4000')).toMatchObject({ status: 'fail', fix: expect.stringContaining('"localhost:4000"') });
  });

  it('site.<id>.upgrade.privacy: lists the 0.6 privacy changes that apply to a native site', async () => {
    const checks = await runDoctor({ db, env: baseEnv, siteId: 'blog', offline: true });
    expect(byId(checks, 'site.blog.upgrade.privacy')).toMatchObject({
      status: 'info',
      message: expect.stringContaining('persist=none now forces native analytics to be cookieless'),
    });
    const changes = (byId(checks, 'site.blog.upgrade.privacy')!.data as { changes: string[] }).changes;
    expect(changes.some((c) => c.startsWith('GPC and DNT'))).toBe(true);
  });

  it('cspProblems: reads default-src as the fallback and accepts host sources', () => {
    expect(cspProblems("default-src 'self'", 'https://a.example', 'https://a.example')).toEqual([]);
    expect(cspProblems("default-src 'self'", 'https://a.example', 'https://d.example')).toEqual(['script-src', 'connect-src']);
    expect(cspProblems("default-src 'self' d.example", 'https://a.example', 'https://d.example')).toEqual([]);
    expect(cspProblems("script-src https://*.example; connect-src 'self'", 'https://a.example', 'https://d.example')).toEqual(['connect-src']);
    expect(cspProblems('img-src *', 'https://a.example', 'https://d.example')).toEqual([]);
  });
});

describe('dossier verify', () => {
  it('cookieless site: stores server-derived ids and a truncated IP, then purges the visit', async () => {
    const r = await runVerify({ db, siteId: 'blog', url: null });
    const status = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(status).toMatchObject({
      'verify.accepted': 'pass',
      'verify.stored': 'pass',
      'verify.site': 'pass',
      'verify.ids': 'pass',
      'verify.identity': 'pass',
      'verify.ip': 'pass',
      'verify.raw_ip': 'pass',
      'verify.purged': 'pass',
    });
    expect(r.vid).toMatch(/^cl_/);
    const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM sessions WHERE sid = $1`, [r.sid]);
    expect(rows[0]!.n).toBe(0);
  });

  it('stored-id site with full IP storage: keeps the browser ids and the IP', async () => {
    const r = await runVerify({ db, siteId: 'full', url: null });
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.vid).toMatch(/^dvf_v_/);
    expect(r.checks.find((c) => c.id === 'verify.raw_ip')).toBeUndefined();
  });

  it('--keep leaves the visit in place', async () => {
    const r = await runVerify({ db, siteId: 'blog', url: null, keep: true });
    expect(r.checks.find((c) => c.id === 'verify.purged')!.status).toBe('skip');
    const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM sessions WHERE sid = $1`, [r.sid]);
    expect(rows[0]!.n).toBe(1);
  });

  it('fails with a fix for an unknown site and for a site that refuses the origin', async () => {
    expect((await runVerify({ db, siteId: 'ghost', url: null })).checks[0]).toMatchObject({ id: 'verify.site', status: 'fail' });
    const hostless = await runVerify({ db, siteId: 'nohosts', url: null });
    expect(hostless.checks[0]).toMatchObject({ id: 'verify.hosts', status: 'fail', fix: expect.stringContaining('--add-host') });
    // A deployment that does not list the host answers 403.
    const refused = await runVerify({ db, siteId: 'blog', url: 'https://dossier.example/api/collect', fetch: (async () => new Response('Forbidden', { status: 403 })) as typeof fetch });
    expect(refused.checks[0]).toMatchObject({ id: 'verify.accepted', status: 'fail', fix: expect.stringContaining('add the host') });
  });

  it('over HTTP: fails when the collector accepts but stores nothing (another database)', async () => {
    const fake = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const r = await runVerify({ db, siteId: 'blog', url: 'https://dossier.example/api/collect', fetch: fake, waitMs: 0 });
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([
      ['verify.accepted', 'pass'],
      ['verify.stored', 'fail'],
    ]);
    expect(r.checks[1]!.fix).toMatch(/different database/);
  });

  it('over HTTP: catches a stored visit that breaks the privacy promise', async () => {
    // A collector that ignored the cookieless rules: client ids, full IP, an identity link.
    const leaky = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      await db.query(`INSERT INTO visitors (vid, site_id, first_ip, last_ip) VALUES ($1, 'blog', '198.51.100.7', '198.51.100.7')`, [body.vid]);
      await db.query(`INSERT INTO sessions (sid, vid, site_id, ip, cookieless, started_at, page) VALUES ($1, $2, 'blog', '198.51.100.7', false, NOW(), $3)`, [body.sid, body.vid, body.page]);
      await db.query(`INSERT INTO identity_edges (a, b, kind, site_id) VALUES ($1, 'ipua:x', 'ipua', 'blog')`, [`vid:${body.vid}`]).catch(() => {});
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const r = await runVerify({ db, siteId: 'blog', url: 'https://dossier.example/api/collect', fetch: leaky, waitMs: 0 });
    const status = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(status).toMatchObject({ 'verify.stored': 'pass', 'verify.ids': 'fail', 'verify.ip': 'fail', 'verify.purged': 'pass' });
  });
});
