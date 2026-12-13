import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Check } from '../src/cli/common.js';
import { runDoctor } from '../src/cli/doctor.js';
import { runVerify } from '../src/cli/verify.js';
import { relayTestPage, VERIFY_SOURCE } from '../src/cli/verify-modules.js';
import { createRelay } from '../src/relay.js';
import { createCollectHandler } from '../src/server/collect.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { defineMetrics, setBoards } from '../src/server/metrics/config.js';
import { migrate } from '../src/server/migrations.js';
import { issueReadToken } from '../src/server/read-token.js';
import { createSite, getSite, invalidateSites, issueServerKey, updateSite } from '../src/server/sites.js';

/** Doctor and verify for the optional modules: relay sites and the metrics module. */

let db: Db;
const env = { DATABASE_URL: 'postgres://unused', DOSSIER_ADMIN_TOKEN: 'doctor-admin-token-0123456789', DOSSIER_PUBLIC_URL: 'https://dossier.example' };
const keys: Record<string, string> = {};

beforeAll(async () => {
  process.env.DOSSIER_PTR = '0';
  delete process.env.IPINFO_TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'relay', hosts: ['www.relay.example'], settings: { ingest: 'relay', paths: { allow: ['/', '/pricing', '/blog/**'] } } });
  await createSite(db, { id: 'relay-open', settings: { ingest: 'relay' } });
  await createSite(db, { id: 'app', hosts: ['app.example'], settings: { persist: 'none' } });
  await createSite(db, { id: 'plain', hosts: ['plain.example'] });
  for (const id of ['relay', 'relay-open', 'app']) keys[id] = await issueServerKey(db, id);
  await defineMetrics(db, 'app', {
    version: 1,
    metrics: { signups: { dims: { plan: { values: ['free', 'team'] } } }, private_count: { k: 3 } },
    signal_kinds: { deploy: { label: 'Deploy' } },
  });
  await setBoards(db, 'app', { version: 1, boards: [{ id: 'main', label: 'Main', panels: [{ type: 'stacked', metric: 'signups', by: 'plan' }] }] });
});
afterAll(async () => db.close());
beforeEach(() => {
  clearSaltCache();
  invalidateSites(db);
});

const byId = (checks: Check[], id: string) => checks.find((c) => c.id === id);
const doctor = (siteId: string) => runDoctor({ db, siteId, env, offline: true });

describe('doctor: relay sites', () => {
  it('relay.paths: warns without a path policy, passes with one', async () => {
    expect(byId(await doctor('relay-open'), 'site.relay-open.relay.paths')).toMatchObject({ status: 'warn', fix: expect.stringContaining('"/p*" plus "/p*/**"') });
    expect(byId(await doctor('relay'), 'site.relay.relay.paths')!.status).toBe('pass');
  });

  it('relay.read_token: info without a read token, pass with one', async () => {
    expect(byId(await doctor('relay'), 'site.relay.relay.read_token')).toMatchObject({ status: 'info', fix: 'dossier site token relay --read --label host-dashboard' });
    await issueReadToken(db, 'relay', 'host-dashboard');
    expect(byId(await doctor('relay'), 'site.relay.relay.read_token')!.status).toBe('pass');
  });

  it('relay.hosts: info without hosts (internal referrers), pass with them', async () => {
    expect(byId(await doctor('relay-open'), 'site.relay-open.relay.hosts')!.status).toBe('info');
    expect(byId(await doctor('relay'), 'site.relay.relay.hosts')!.status).toBe('pass');
  });

  it('no relay or metrics checks on a plain site', async () => {
    const ids = (await doctor('plain')).map((c) => c.id);
    expect(ids.some((id) => id.includes('.relay.') || id.includes('.metrics.'))).toBe(false);
  });
});

describe('doctor: metrics module', () => {
  it('metrics.freshness: warns for metrics never received, passes once points arrive', async () => {
    const checks = await doctor('app');
    expect(byId(checks, 'site.app.metrics.freshness')).toMatchObject({ status: 'warn', data: { never: ['signups', 'private_count'], stale: [] } });
    expect(byId(checks, 'site.app.modules')!.data).toMatchObject({ metrics: true });
    await db.query(`INSERT INTO metric_sources (site_id, metric, source, last_received_at) VALUES ('app','signups','default',NOW()), ('app','private_count','default',NOW())`);
    expect(byId(await doctor('app'), 'site.app.metrics.freshness')!.status).toBe('pass');
    await db.query(`DELETE FROM metric_sources WHERE site_id = 'app'`);
  });

  it('metrics.signal_templates: warns when k > 0 metrics meet kinds without title templates', async () => {
    expect(byId(await doctor('app'), 'site.app.metrics.signal_templates')).toMatchObject({ status: 'warn', message: expect.stringContaining('deploy') });
  });

  it('metrics.boards: passes when boards match the registry, fails when a metric was removed', async () => {
    expect(byId(await doctor('app'), 'site.app.metrics.boards')!.status).toBe('pass');
    const site = (await getSite(db, 'app'))!;
    // A registry rewrite that drops a metric a board still shows (the write path does not re-check boards).
    await updateSite(db, 'app', { settings: { metrics: { version: 1, metrics: { private_count: site.settings.metrics!.metrics.private_count } } } });
    expect(byId(await doctor('app'), 'site.app.metrics.boards')).toMatchObject({ status: 'fail', message: expect.stringContaining('signups') });
    await updateSite(db, 'app', { settings: { metrics: site.settings.metrics } });
  });

  it('settings: a document from a newer Dossier is kept, not reported as ignored', async () => {
    await db.query(`UPDATE sites SET settings = settings || '{"boards": {"version": 2, "boards": [], "layout": "grid"}}'::jsonb WHERE id = 'plain'`);
    expect(byId(await doctor('plain'), 'site.plain.settings')!.status).toBe('pass');
    await db.query(`UPDATE sites SET settings = settings - 'boards' WHERE id = 'plain'`);
  });
});

describe('verify: relay sites', () => {
  it('sends the visit through the relay SDK and checks the stored row: cookieless ids, no IP, purged', async () => {
    const r = await runVerify({ db, siteId: 'relay', url: null, serverKey: keys.relay });
    const status = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(status).toMatchObject({
      'verify.server_key': 'pass',
      'verify.accepted': 'pass',
      'verify.stored': 'pass',
      'verify.site': 'pass',
      'verify.ids': 'pass',
      'verify.identity': 'pass',
      'verify.ip': 'pass',
      'verify.raw_ip': 'pass',
      'verify.purged': 'pass',
    });
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.page).toMatch(/^\/blog\/dossier-verify-/);
    expect(r.vid).toMatch(/^cl_/);
  });

  it('skips the visit without a key and fails with a key of another site', async () => {
    const none = await runVerify({ db, siteId: 'relay', url: null });
    expect(byId(none.checks, 'verify.server_key')).toMatchObject({ status: 'skip', fix: expect.stringContaining('DOSSIER_SERVER_KEY') });
    expect(byId(none.checks, 'verify.ingest')!.status).toBe('skip');
    const wrong = await runVerify({ db, siteId: 'relay', url: null, serverKey: keys.app });
    expect(byId(wrong.checks, 'verify.server_key')).toMatchObject({ status: 'fail', message: expect.stringContaining('"app"') });
    const unknown = await runVerify({ db, siteId: 'relay', url: null, serverKey: `dsk_${'x'.repeat(43)}` });
    expect(byId(unknown.checks, 'verify.server_key')!.status).toBe('fail');
  });

  it('over HTTP: reports the collector refusing the relay', async () => {
    const refusing = (async () => new Response('', { status: 500 })) as typeof fetch;
    const r = await runVerify({ db, siteId: 'relay', url: 'https://collector.example/api/collect', serverKey: keys.relay, fetch: refusing, waitMs: 0 });
    expect(byId(r.checks, 'verify.accepted')).toMatchObject({ status: 'fail', message: expect.stringContaining('http') });
  });

  it('the minimal relay body in docs/relay.md is accepted and stored', async () => {
    const doc = readFileSync(new URL('../docs/relay.md', import.meta.url), 'utf8');
    const block = /<!-- minimal-body -->\s*```js\n([\s\S]*?)```/.exec(doc)?.[1];
    expect(block).toBeTruthy();
    const json = /const body = JSON\.stringify\((\{[\s\S]*?\})\);/.exec(block!)?.[1];
    const body = Function(`return (${json});`)() as { page: string };
    const handler = createCollectHandler({ db });
    const relay = createRelay({
      url: 'https://dossier.example/api/collect',
      serverKey: keys.relay,
      site: 'relay',
      dailySalt: () => Buffer.alloc(32, 7),
      paths: { allow: ['/', '/pricing', '/blog/**'] },
      fetch: ((u: string | URL | Request, init?: RequestInit) => handler(new Request(String(u), init))) as typeof fetch,
    });
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    expect(await relay.forward(JSON.stringify(body), { ip: '192.0.2.10', userAgent: ua })).toEqual({ sent: true });
    const { rows } = await db.query<{ n: number; vid: string }>(
      `SELECT count(*)::int AS n, min(s.vid) AS vid FROM events e JOIN sessions s ON s.sid = e.sid WHERE e.site_id = 'relay' AND e.type = 'visit' AND e.page = $1`,
      [body.page],
    );
    expect(rows[0]!.n).toBe(1);
    expect(rows[0]!.vid).toMatch(/^cl_/);
  });

  it('relayTestPage: picks a page the path policy accepts', async () => {
    const site = (await getSite(db, 'relay'))!;
    expect(relayTestPage(site, 'n1')).toBe('/blog/dossier-verify-n1');
    expect(relayTestPage({ ...site, settings: { ...site.settings, paths: { allow: ['/'] } } }, 'n1')).toBe('/');
    expect(relayTestPage({ ...site, settings: { ...site.settings, paths: { allow: ['/a/*/b'], deny: ['/a/*/b'] } } }, 'n1')).toBeNull();
    expect(relayTestPage({ ...site, settings: { ...site.settings, paths: undefined } }, 'n1')).toBe('/dossier-verify-n1');
  });
});

describe('verify: metrics module', () => {
  it('sends one test point under its own source, reads it back and deletes it', async () => {
    const r = await runVerify({ db, siteId: 'app', url: null, serverKey: keys.app });
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(byId(r.checks, 'verify.metrics.accepted')).toMatchObject({ status: 'pass', message: expect.stringContaining('signups') });
    expect(byId(r.checks, 'verify.metrics.stored')!.status).toBe('pass');
    expect(byId(r.checks, 'verify.metrics.purged')!.status).toBe('pass');
    const { rows } = await db.query(`SELECT 1 FROM metric_points WHERE source = $1 UNION ALL SELECT 1 FROM metric_sources WHERE source = $1`, [VERIFY_SOURCE]);
    expect(rows).toEqual([]);
  });

  it('--keep leaves the point; without a key the point is skipped', async () => {
    const kept = await runVerify({ db, siteId: 'app', url: null, serverKey: keys.app, keep: true });
    expect(byId(kept.checks, 'verify.metrics.purged')!.status).toBe('skip');
    const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM metric_points WHERE source = $1`, [VERIFY_SOURCE]);
    expect(rows[0]!.n).toBe(1);
    await db.query(`DELETE FROM metric_points WHERE source = $1`, [VERIFY_SOURCE]);
    await db.query(`DELETE FROM metric_sources WHERE source = $1`, [VERIFY_SOURCE]);
    const nokey = await runVerify({ db, siteId: 'app', url: null });
    expect(byId(nokey.checks, 'verify.metrics')!.status).toBe('skip');
    expect(byId(nokey.checks, 'verify.stored')!.status).toBe('pass');
  });

  it('over HTTP: a collector without the registry (another database) fails with a fix', async () => {
    const other = await createPgliteDb();
    await migrate(other);
    await createSite(other, { id: 'app', hosts: ['app.example'], settings: { persist: 'none' } });
    const handler = createCollectHandler({ db: other });
    const remote = (async (u: string | URL | Request, init?: RequestInit) => handler(new Request(String(u), init), { ip: '192.0.2.9' })) as typeof fetch;
    try {
      const r = await runVerify({ db, siteId: 'app', url: 'https://collector.example/api/collect', serverKey: keys.app, fetch: remote, waitMs: 0 });
      // The other database has no key for the site either: the point is refused.
      expect(byId(r.checks, 'verify.metrics.accepted')).toMatchObject({ status: 'fail' });
      expect(byId(r.checks, 'verify.metrics.accepted')!.fix).toBeTruthy();
    } finally {
      await other.close();
    }
  });
});
