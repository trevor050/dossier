import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { VERSION } from '../version.js';
import { createAdminHandler } from './admin/handler.js';
import { startAlerts } from './alerts/index.js';
import { createCollectHandler } from './collect.js';
import type { Db } from './db.js';
import { json, type Handler } from './http.js';
import { log } from './log.js';
import { appliedMigrations, assertSchemaReady, LATEST_MIGRATION, PrereleaseSchemaError } from './migrations.js';
import { toNodeListener } from './node.js';
import { getSettings, pruneExpired } from './retention.js';

export type HealthOptions = { db: Db | null; isShuttingDown?: () => boolean };

/**
 * `GET .../health`: 200 when the database answers and the schema is current, 503
 * otherwise (or while shutting down, so a load balancer stops sending traffic).
 */
export function createHealthHandler(opts: HealthOptions): Handler {
  return async () => {
    const body: Record<string, unknown> = { ok: false, version: VERSION };
    if (opts.isShuttingDown?.()) return json({ ...body, status: 'shutting_down' }, { status: 503 });
    if (!opts.db) return json({ ...body, status: 'no_database' }, { status: 503 });
    try {
      // Reach the database first, so an outage is never reported as pending migrations.
      await opts.db.query('SELECT 1');
    } catch {
      return json({ ...body, status: 'database_unreachable' }, { status: 503 });
    }
    try {
      const ids = await appliedMigrations(opts.db);
      const schema = ids.length ? Math.max(...ids) : 0;
      if (schema < LATEST_MIGRATION) return json({ ...body, status: 'migrations_pending', schema, expected: LATEST_MIGRATION }, { status: 503 });
      try {
        await assertSchemaReady(opts.db);
      } catch (err) {
        if (err instanceof PrereleaseSchemaError) return json({ ...body, status: 'prerelease_schema', message: err.message }, { status: 503 });
        throw err;
      }
      return json({ ok: true, version: VERSION, status: 'ok', schema });
    } catch {
      return json({ ...body, status: 'database_unreachable' }, { status: 503 });
    }
  };
}

export type ServeOptions = {
  db: Db;
  port: number;
  host?: string;
  demo?: boolean;
  /** HTML served at `/` (the sample site). */
  sampleHtml?: string | null;
  trustProxy?: boolean | string;
  /** Proxies appending to X-Forwarded-For in front of the server (DOSSIER_TRUST_PROXY_HOPS). Default 1. */
  trustedHops?: number;
  /** Minutes between retention runs; 0 disables. */
  retentionMinutes?: number;
  /** How long shutdown waits for in-flight requests and notifications. */
  shutdownTimeoutMs?: number;
  /** Log one line per request (method, path, status, ms; never IPs or bodies). */
  logRequests?: boolean;
  /** Run the alert rules sweeper (default true; DOSSIER_ALERTS=off also disables it). */
  alerts?: boolean;
};

export type RunningServer = {
  server: Server;
  url: string;
  /** Stop accepting, finish in-flight work, close the database. Idempotent. */
  close(reason?: string): Promise<void>;
};

/**
 * Route a request path to a handler by its last segment, so the server works under any
 * prefix a reverse proxy uses: `/api/collect`, `/a/collect` and `/collect` all reach
 * the collector; `/x/admin` the dashboard; `/x/health` the health check.
 */
export function routeFor(pathname: string): 'collect' | 'admin' | 'health' | 'root' | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/') return 'root';
  const last = path.slice(path.lastIndexOf('/') + 1);
  if (last === 'collect') return 'collect';
  if (last === 'admin') return 'admin';
  if (last === 'health' || last === 'healthz') return 'health';
  return null;
}

/** Run the collector, dashboard and health check as one Node HTTP server. */
export function startServer(opts: ServeOptions): Promise<RunningServer> {
  const pending = new Set<Promise<unknown>>();
  const waitUntil = (p: Promise<unknown>) => {
    pending.add(p);
    void p.catch(() => {}).finally(() => pending.delete(p));
  };
  let shuttingDown = false;
  const listenerOpts = { trustProxy: opts.trustProxy ?? false, trustedHops: opts.trustedHops ?? 1, waitUntil };
  const collect = toNodeListener(createCollectHandler({ db: opts.db }), listenerOpts);
  const admin = toNodeListener(createAdminHandler({ db: opts.db, demo: opts.demo === true }), listenerOpts);
  const health = toNodeListener(createHealthHandler({ db: opts.db, isShuttingDown: () => shuttingDown }), listenerOpts);

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const started = performance.now();
    if (opts.logRequests) {
      res.on('finish', () => {
        log('info', 'request', {
          method: req.method,
          path: (req.url ?? '/').split('?')[0],
          status: res.statusCode,
          ms: Math.round(performance.now() - started),
        });
      });
    }
    const pathname = (req.url ?? '/').split('?')[0]!;
    switch (routeFor(pathname)) {
      case 'collect':
        return void collect(req, res);
      case 'admin':
        return void admin(req, res);
      case 'health':
        return void health(req, res);
      case 'root':
        if (opts.sampleHtml) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return void res.end(opts.sampleHtml);
        }
        res.writeHead(302, { location: '/api/admin' });
        return void res.end();
      default:
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return void res.end('Not found');
    }
  };

  const server = createServer(handle);
  // Behind a load balancer or tunnel, idle keep-alive sockets must outlive the proxy's.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  let retentionTimer: ReturnType<typeof setInterval> | undefined;
  let firstRun: ReturnType<typeof setTimeout> | undefined;
  let pruning = false;
  const prune = async () => {
    if (pruning || shuttingDown) return;
    pruning = true;
    try {
      const settings = await getSettings(opts.db);
      const total: Record<string, number> = {};
      // Bounded batches so one run never holds the database for long; repeat while there is more.
      for (let round = 0; round < 20; round++) {
        const result = await pruneExpired(opts.db, settings, 2000);
        for (const [k, v] of Object.entries(result)) total[k] = (total[k] ?? 0) + v;
        if (result.sessions < 2000 && result.replay_chunks < 10_000 && result.server_events < 2000) break;
      }
      if (Object.values(total).some((n) => n > 0)) log('info', 'retention', total);
    } catch (err) {
      log('error', err instanceof Error ? err.message : String(err), { scope: 'retention' });
    } finally {
      pruning = false;
    }
  };
  const alerts = opts.alerts === false ? null : startAlerts(opts.db);
  const minutes = opts.retentionMinutes ?? 60;
  if (minutes > 0) {
    firstRun = setTimeout(() => void prune(), 60_000);
    firstRun.unref();
    retentionTimer = setInterval(() => void prune(), minutes * 60_000);
    retentionTimer.unref();
  }

  let closing: Promise<void> | null = null;
  const close = (reason = 'shutdown') => {
    if (closing) return closing;
    shuttingDown = true;
    closing = (async () => {
      log('info', 'shutting down', { reason });
      clearInterval(retentionTimer);
      clearTimeout(firstRun);
      alerts?.stop();
      const timeout = opts.shutdownTimeoutMs ?? 10_000;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const timer = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), timeout).unref());
      if ((await Promise.race([closed, timer])) === 'timeout') {
        log('warn', 'requests still running at shutdown timeout; closing them', { timeout_ms: timeout });
        server.closeAllConnections();
      }
      while (pending.size) {
        if ((await Promise.race([Promise.allSettled([...pending]), timer])) === 'timeout') break;
      }
      // A wedged pool must not keep the process alive past the shutdown budget.
      if ((await Promise.race([opts.db.close().catch(() => {}), timer])) === 'timeout') {
        log('warn', 'database pool did not close before the shutdown timeout');
      }
      log('info', 'stopped');
    })();
    return closing;
  };

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      resolve({ server, url: `http://${opts.host && opts.host !== '0.0.0.0' && opts.host !== '::' ? opts.host : 'localhost'}:${port}`, close });
    });
  });
}
