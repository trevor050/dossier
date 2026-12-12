import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { nodeClientIp, parseTrustProxy } from '../src/server/node.js';
import { createHealthHandler, routeFor, startServer, type RunningServer } from '../src/server/serve.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

describe('routing', () => {
  it('routes by the last path segment, so any mount prefix works', () => {
    expect(routeFor('/api/collect')).toBe('collect');
    expect(routeFor('/a/collect')).toBe('collect');
    expect(routeFor('/collect/')).toBe('collect');
    expect(routeFor('/api/admin')).toBe('admin');
    expect(routeFor('/stats/admin')).toBe('admin');
    expect(routeFor('/api/health')).toBe('health');
    expect(routeFor('/healthz')).toBe('health');
    expect(routeFor('/')).toBe('root');
    expect(routeFor('/api/collector')).toBeNull();
  });
});

describe('trust proxy', () => {
  const fake = (headers: Record<string, string>, remote = '10.0.0.5') => ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

  it('parses flag values', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy(true)).toBe(true);
    expect(parseTrustProxy('1')).toBe(true);
    expect(parseTrustProxy('CF-Connecting-IP')).toBe('cf-connecting-ip');
    expect(() => parseTrustProxy('bad header!')).toThrow();
  });

  it('reads the configured header and falls back to the socket', () => {
    expect(nodeClientIp(fake({ 'cf-connecting-ip': '203.0.113.9' }), 'cf-connecting-ip')).toBe('203.0.113.9');
    // X-Forwarded-For is read from the right: the nearest proxy appended the real client.
    expect(nodeClientIp(fake({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }), 'x-forwarded-for')).toBe('203.0.113.9');
    expect(nodeClientIp(fake({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.0.0.1' }), 'x-forwarded-for', 2)).toBe('203.0.113.9');
    expect(nodeClientIp(fake({}), 'cf-connecting-ip')).toBe('10.0.0.5');
    expect(nodeClientIp(fake({ 'cf-connecting-ip': '203.0.113.9' }), false)).toBe('10.0.0.5');
    expect(nodeClientIp(fake({ 'x-real-ip': '203.0.113.8', 'x-forwarded-for': '6.6.6.6' }), true)).toBe('203.0.113.8');
    expect(nodeClientIp(fake({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }), true)).toBe('203.0.113.9');
  });
});

describe('health', () => {
  it('reports pending migrations and an unreachable database', async () => {
    const fresh = await createPgliteDb();
    try {
      const res = await createHealthHandler({ db: fresh })(new Request('http://x/api/health'));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ ok: false, status: 'migrations_pending' });
      await migrate(fresh);
      const ok = await createHealthHandler({ db: fresh })(new Request('http://x/api/health'));
      expect(ok.status).toBe(200);
      const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
      expect(await ok.json()).toMatchObject({ ok: true, status: 'ok', version: pkg.version });
      expect((await createHealthHandler({ db: null })(new Request('http://x/'))).status).toBe(503);
      expect((await createHealthHandler({ db: fresh, isShuttingDown: () => true })(new Request('http://x/'))).status).toBe(503);
    } finally {
      await fresh.close();
    }
  });
});

describe('startServer', () => {
  let db: Db;
  let running: RunningServer;

  beforeAll(async () => {
    process.env.DOSSIER_PTR = '0';
    process.env.DOSSIER_ALLOWED_HOSTS = 'site.example';
    db = await createPgliteDb();
    await migrate(db);
    running = await startServer({ db, port: 0, host: '127.0.0.1', trustProxy: 'cf-connecting-ip', retentionMinutes: 0 });
  });
  afterAll(async () => {
    delete process.env.DOSSIER_ALLOWED_HOSTS;
    await running.close('test');
  });

  it('serves health, the tracker and the dashboard under any prefix', async () => {
    const health = await fetch(`${running.url}/api/health`);
    expect(health.status).toBe(200);
    const tracker = await fetch(`${running.url}/a/collect`);
    expect(tracker.status).toBe(200);
    expect(tracker.headers.get('content-type')).toContain('javascript');
    const dash = await fetch(`${running.url}/stats/admin`);
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain('<div id="app">');
    expect((await fetch(`${running.url}/nope`)).status).toBe(404);
  });

  it('takes the client IP from the trusted header', async () => {
    const res = await fetch(`${running.url}/a/collect`, {
      method: 'POST',
      headers: { origin: 'https://site.example', 'cf-connecting-ip': '203.0.113.42', 'user-agent': UA },
      body: JSON.stringify({ vid: 'served-visitor', sid: 'served-session', page: '/', events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0 }] }),
    });
    expect(res.status).toBe(204);
    const { rows } = await db.query<{ ip: string }>(`SELECT ip FROM sessions WHERE sid = 'served-session'`);
    expect(rows).toEqual([{ ip: '203.0.113.42' }]);
  });

  it('shuts down gracefully: stops listening and closes the database', async () => {
    const other = await createPgliteDb();
    await migrate(other);
    const s = await startServer({ db: other, port: 0, host: '127.0.0.1', retentionMinutes: 0 });
    expect((await fetch(`${s.url}/api/health`)).status).toBe(200);
    await Promise.all([s.close('test'), s.close('again')]);
    await expect(fetch(`${s.url}/api/health`)).rejects.toThrow();
    await expect(other.query('SELECT 1')).rejects.toThrow();
  });
});
