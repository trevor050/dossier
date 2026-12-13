import type { Db } from '../db.js';
import { HttpError, json, logError, readJson, type RequestContext } from '../http.js';
import { assertSchemaReady, SchemaNotReadyError } from '../migrations.js';
import { RateLimiter } from '../security.js';
import { siteForServerKey, type Site } from '../sites.js';
import type { Result } from '../validate.js';
import { truncate } from './math.js';
import { dimsKey, NAME_RE, SEVERITIES, VALUE_RE, type MetricRegistry, type Severity, type SignalKinds } from './registry.js';

/**
 * Host-pushed aggregates (docs/metrics.md), authenticated by the site's server key:
 *
 *   POST <collector>?kind=metrics  { "mode": "set" | "add", "points": [{ metric, at, value, dims }] }
 *   POST <collector>?kind=signals  { at?, kind, severity, title, count?, link?, key? }  or  { "signals": [...] }
 *
 * A request is validated whole and stored whole (all or nothing). `set` (default) replaces the
 * bucket's value, so a producer can recompute and resend; `add` increments it. Points only for
 * registered metrics with exactly their registered dims; values never free text.
 */

export const METRIC_LIMITS = {
  bodyBytes: 256 * 1024,
  points: 1000,
  signals: 100,
  /** Distinct cells (dimension combinations) per metric and bucket. */
  cellsPerBucket: 500,
  maxValue: 1e15,
  /** How far back a point or signal may be dated. */
  maxAgeDays: 3 * 366,
  requestsPerMinute: 300,
} as const;

const FUTURE_MS = 5 * 60_000;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type MetricMode = 'set' | 'add';
export type MetricPoint = { metric: string; bucket: number; dims: Record<string, string>; key: string; value: number };

function parseAt(v: unknown, now: number, required: boolean): number | string {
  if (v === undefined || v === null) return required ? 'at is required (ISO 8601 date)' : now;
  const t = typeof v === 'string' || typeof v === 'number' ? new Date(v).getTime() : NaN;
  if (!Number.isFinite(t)) return 'at must be an ISO 8601 date';
  if (t > now + FUTURE_MS) return 'at is in the future';
  if (t < now - METRIC_LIMITS.maxAgeDays * 86_400_000) return `at must be within the last ${METRIC_LIMITS.maxAgeDays} days`;
  return t;
}

/** Validate a metrics body against the site's registry. Duplicate cells in one body: `set` keeps the last, `add` adds them. */
export function parseMetricPoints(body: unknown, registry: MetricRegistry, tz: string, now = Date.now()): Result<{ mode: MetricMode; points: MetricPoint[] }> {
  if (!isObj(body) || !Array.isArray(body.points)) return { ok: false, error: 'body must be {"mode": "set" | "add", "points": [...]}' };
  const mode = body.mode ?? 'set';
  if (mode !== 'set' && mode !== 'add') return { ok: false, error: 'mode must be "set" or "add"' };
  if (!body.points.length) return { ok: false, error: 'points is empty' };
  if (body.points.length > METRIC_LIMITS.points) return { ok: false, error: `at most ${METRIC_LIMITS.points} points per request` };
  const merged = new Map<string, MetricPoint>();
  for (const [i, p] of body.points.entries()) {
    const bad = (why: string): Result<never> => ({ ok: false, error: `points[${i}]: ${why}` });
    if (!isObj(p)) return bad('must be an object');
    if (typeof p.metric !== 'string' || !NAME_RE.test(p.metric)) return bad('metric must name a registered metric');
    const def = Object.hasOwn(registry, p.metric) ? registry[p.metric] : undefined;
    if (!def) return bad(`metric "${p.metric}" is not registered for this site (dossier metrics define)`);
    const at = parseAt(p.at, now, true);
    if (typeof at === 'string') return bad(at);
    if (typeof p.value !== 'number' || !Number.isFinite(p.value)) return bad('value must be a finite number');
    if (Math.abs(p.value) > METRIC_LIMITS.maxValue) return bad(`value must be within ±${METRIC_LIMITS.maxValue}`);
    if (def.k > 0 && p.value < 0) return bad(`${p.metric} counts people or things (k = ${def.k}); value must not be negative`);
    const dims: Record<string, string> = {};
    const given = p.dims === undefined || p.dims === null ? {} : p.dims;
    if (!isObj(given)) return bad('dims must be an object');
    for (const [name, value] of Object.entries(given)) {
      const dd = Object.hasOwn(def.dims, name) ? def.dims[name] : undefined;
      if (!dd) return bad(`dims.${name} is not a dimension of ${p.metric}${Object.keys(def.dims).length ? ` (dims: ${Object.keys(def.dims).join(', ')})` : ' (it has none)'}`);
      if (typeof value !== 'string') return bad(`dims.${name} must be a string`);
      if (dd.values ? !dd.values.includes(value) : !VALUE_RE.test(value)) {
        return bad(dd.values ? `dims.${name} must be one of ${dd.values.join(', ')}` : `dims.${name} must be 1-64 characters of a-z 0-9 _ . : -`);
      }
      dims[name] = value;
    }
    for (const name of Object.keys(def.dims)) if (!(name in dims)) return bad(`dims.${name} is required (every point names every dimension of its metric)`);
    const bucket = truncate(at, def.grain, tz);
    const key = dimsKey(dims);
    const id = `${p.metric}\u0000${bucket}\u0000${key}`;
    const prev = merged.get(id);
    merged.set(id, { metric: p.metric, bucket, dims, key, value: mode === 'add' && prev ? prev.value + p.value : p.value });
  }
  return { ok: true, value: { mode, points: [...merged.values()] } };
}

/** Store validated points in one statement. Refuses (400) a batch that would push a bucket past the cell cap. */
export async function storeMetricPoints(db: Db, siteId: string, mode: MetricMode, points: MetricPoint[]): Promise<{ points: number }> {
  if (!points.length) return { points: 0 };
  const groups = new Map<string, { metric: string; bucket: number; keys: Set<string> }>();
  for (const p of points) {
    const g = `${p.metric}\u0000${p.bucket}`;
    const e = groups.get(g) ?? { metric: p.metric, bucket: p.bucket, keys: new Set<string>() };
    e.keys.add(p.key);
    groups.set(g, e);
  }
  const list = [...groups.values()];
  const { rows } = await db.query<{ metric: string; bucket: Date | string; n: number }>(
    `SELECT m.metric, m.bucket, count(*)::int AS n FROM metric_points m
       JOIN unnest($2::text[], $3::timestamptz[]) AS g(metric, bucket) ON g.metric = m.metric AND g.bucket = m.bucket
      WHERE m.site_id = $1 AND NOT (m.dims_key = ANY($4::text[]))
      GROUP BY m.metric, m.bucket`,
    [siteId, list.map((g) => g.metric), list.map((g) => new Date(g.bucket).toISOString()), [...new Set(points.map((p) => p.key))]],
  );
  for (const r of rows) {
    const g = groups.get(`${r.metric}\u0000${new Date(r.bucket).getTime()}`);
    if (g && r.n + g.keys.size > METRIC_LIMITS.cellsPerBucket) {
      throw new HttpError(400, `${r.metric}: more than ${METRIC_LIMITS.cellsPerBucket} dimension combinations in one bucket`);
    }
  }
  for (const g of list) {
    if (g.keys.size > METRIC_LIMITS.cellsPerBucket) throw new HttpError(400, `${g.metric}: more than ${METRIC_LIMITS.cellsPerBucket} dimension combinations in one bucket`);
  }
  const update = mode === 'add' ? 'metric_points.value + EXCLUDED.value' : 'EXCLUDED.value';
  await db.query(
    `INSERT INTO metric_points (site_id, metric, bucket, dims_key, dims, value)
     SELECT $1, metric, bucket, dims_key, dims::jsonb, value
       FROM unnest($2::text[], $3::timestamptz[], $4::text[], $5::text[], $6::float8[]) AS u(metric, bucket, dims_key, dims, value)
     ON CONFLICT (site_id, metric, bucket, dims_key) DO UPDATE SET value = ${update}, updated_at = NOW()`,
    [
      siteId,
      points.map((p) => p.metric),
      points.map((p) => new Date(p.bucket).toISOString()),
      points.map((p) => p.key),
      points.map((p) => JSON.stringify(p.dims)),
      points.map((p) => p.value),
    ],
  );
  return { points: points.length };
}

export type SignalInput = { at: number; kind: string; severity: Severity; title: string; count: number | null; link: string | null; key: string | null };

/** Validate signals (one object or `{ "signals": [...] }`) against the site's registered kinds. */
export function parseSignals(body: unknown, kinds: SignalKinds, now = Date.now()): Result<SignalInput[]> {
  if (!isObj(body)) return { ok: false, error: 'body must be a signal object or {"signals": [...]}' };
  const list = Array.isArray(body.signals) ? body.signals : [body];
  if (!list.length) return { ok: false, error: 'signals is empty' };
  if (list.length > METRIC_LIMITS.signals) return { ok: false, error: `at most ${METRIC_LIMITS.signals} signals per request` };
  const out: SignalInput[] = [];
  for (const [i, s] of list.entries()) {
    const bad = (why: string): Result<never> => ({ ok: false, error: Array.isArray(body.signals) ? `signals[${i}]: ${why}` : why });
    if (!isObj(s)) return bad('must be an object');
    if (typeof s.kind !== 'string' || !Object.hasOwn(kinds, s.kind)) return bad(`kind must be a registered signal kind (${Object.keys(kinds).join(', ')})`);
    const at = parseAt(s.at, now, false);
    if (typeof at === 'string') return bad(at);
    const severity = s.severity ?? 'info';
    if (!(SEVERITIES as readonly unknown[]).includes(severity)) return bad(`severity must be one of ${SEVERITIES.join(', ')}`);
    if (typeof s.title !== 'string') return bad('title is required');
    const title = s.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title) return bad('title is required');
    if ([...title].length > 120) return bad('title must be at most 120 characters');
    let count: number | null = null;
    if (s.count !== undefined && s.count !== null) {
      if (typeof s.count !== 'number' || !Number.isInteger(s.count) || s.count < 1 || s.count > 1e9) return bad('count must be a whole number from 1');
      count = s.count;
    }
    let link: string | null = null;
    if (s.link !== undefined && s.link !== null && s.link !== '') {
      if (typeof s.link !== 'string' || s.link.length > 500 || !/^https?:\/\/[^\s"'<>]+$/i.test(s.link)) return bad('link must be an http(s) URL (500 characters at most)');
      link = s.link;
    }
    let key: string | null = null;
    if (s.key !== undefined && s.key !== null) {
      if (typeof s.key !== 'string' || !KEY_RE.test(s.key)) return bad('key must be 1-128 characters of A-Z a-z 0-9 _ . : -');
      key = s.key;
    }
    out.push({ at, kind: s.kind, severity: severity as Severity, title, count, link, key });
  }
  return { ok: true, value: out };
}

/** Insert signals; one with a `key` replaces the earlier signal of the same kind and key (idempotent producers). */
export async function storeSignals(db: Db, siteId: string, signals: SignalInput[]): Promise<number[]> {
  const ids: number[] = [];
  for (const s of signals) {
    const params = [siteId, new Date(s.at).toISOString(), s.kind, s.severity, s.title, s.count, s.link, s.key];
    const { rows } = await db.query<{ id: string | number }>(
      s.key
        ? `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8)
           ON CONFLICT (site_id, kind, key) WHERE key IS NOT NULL
           DO UPDATE SET at = EXCLUDED.at, severity = EXCLUDED.severity, title = EXCLUDED.title, count = EXCLUDED.count, link = EXCLUDED.link
           RETURNING id`
        : `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8) RETURNING id`,
      params,
    );
    ids.push(Number(rows[0]!.id));
  }
  return ids;
}

/** Module switches: a site without a registry (or kinds, or boards) has no metrics module. */
export const metricsOn = (site: Site) => Object.keys(site.settings.metrics ?? {}).length > 0;
export const signalsOn = (site: Site) => Object.keys(site.settings.signal_kinds ?? {}).length > 0;
export const boardsOn = (site: Site) => (site.settings.boards?.length ?? 0) > 0;
export const moduleOn = (site: Site) => metricsOn(site) || signalsOn(site) || boardsOn(site);

const limiter = new RateLimiter(METRIC_LIMITS.requestsPerMinute, 60_000);

/** `?kind=metrics` and `?kind=signals`. The server key decides the site; a site without the module answers 404. */
export async function ingestMetrics(req: Request, db: Db | null, kind: 'metrics' | 'signals', _ctx?: RequestContext): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, { status: 405, headers: { allow: 'POST' } });
  const auth = req.headers.get('authorization') ?? '';
  const key = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
  if (!key) return json({ error: 'missing server key' }, { status: 401 });
  if (!db) return json({ error: 'no_database' }, { status: 503 });
  try {
    await assertSchemaReady(db);
    const site = await siteForServerKey(db, key);
    if (!site) return json({ error: 'invalid server key' }, { status: 401 });
    const named = new URL(req.url, 'http://localhost').searchParams.get('site');
    if (named && named !== site.id) return json({ error: 'key does not belong to this site' }, { status: 403 });
    if (kind === 'metrics' ? !metricsOn(site) : !signalsOn(site)) {
      return json({ error: kind === 'metrics' ? 'no metric registry for this site' : 'no signal kinds for this site' }, { status: 404 });
    }
    if (!limiter.take(`${kind}|${site.id}`)) return json({ error: 'too many requests' }, { status: 429 });
    const body = await readJson(req, METRIC_LIMITS.bodyBytes);
    if (kind === 'metrics') {
      const parsed = parseMetricPoints(body, site.settings.metrics!, site.settings.timezone || 'UTC');
      if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
      const stored = await storeMetricPoints(db, site.id, parsed.value.mode, parsed.value.points);
      return json({ ok: true, site: site.id, mode: parsed.value.mode, ...stored });
    }
    const parsed = parseSignals(body, site.settings.signal_kinds!);
    if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
    return json({ ok: true, site: site.id, signals: await storeSignals(db, site.id, parsed.value) });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
    if (err instanceof SchemaNotReadyError) return json({ error: 'schema', message: err.message }, { status: 503 });
    logError(`collect:${kind}`, err);
    return json({ error: 'internal_error' }, { status: 500 });
  }
}
