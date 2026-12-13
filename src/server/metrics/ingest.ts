import { createHash } from 'node:crypto';
import { inTransaction, type Db } from '../db.js';
import { HttpError, json, logError, readJson, type RequestContext } from '../http.js';
import { assertSchemaReady, SchemaNotReadyError } from '../migrations.js';
import { RateLimiter } from '../security.js';
import { siteForServerKey, type Site } from '../sites.js';
import type { Result } from '../validate.js';
import { truncate } from './math.js';
import { boardsOf, dimsKey, kindsOf, metricZone, NAME_RE, registryOf, SEVERITIES, VALUE_RE, type MetricDef, type MetricRegistry, type Severity, type SignalKinds } from './registry.js';

/**
 * Host-pushed aggregates (docs/metrics.md), authenticated by the site's server key:
 *
 *   POST <collector>?kind=metrics  { "mode": "set" | "add", "source"?: "...", "points": [{ metric, at, value, dims, contributors? }] }
 *   POST <collector>?kind=signals  { at?, kind, severity?, title, count?, link?, key?, state? }  or  { "signals": [...] }
 *
 * A request is validated whole and stored whole (all or nothing, one transaction). Every point is
 * stored under its producer `source` (default "default"): `set` replaces that source's value for the
 * cell, so a producer can recompute and resend, and several producers each own their partial; reads
 * add sources up. `add` increments and must carry an `Idempotency-Key` header: a retried batch with
 * the same key and body is a no-op (200, duplicate), the same key with another body is refused
 * (422). Metrics with k > 0 take only `set` and every point names its `contributors`.
 */

export const METRIC_LIMITS = {
  bodyBytes: 256 * 1024,
  points: 1000,
  signals: 100,
  /** Stored rows (cells x sources) per metric and bucket. */
  cellsPerBucket: 500,
  maxValue: 1e15,
  maxContributors: 1e9,
  /** How far back a point or signal may be dated. */
  maxAgeDays: 3 * 366,
  requestsPerMinute: 300,
  /** How long an Idempotency-Key is remembered. */
  idempotencyDays: 7,
} as const;

const FUTURE_MS = 5 * 60_000;
export const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type MetricMode = 'set' | 'add';
export type MetricPoint = { metric: string; bucket: number; dims: Record<string, string>; key: string; value: number; contributors: number | null };
export type MetricBatch = { mode: MetricMode; source: string; points: MetricPoint[] };

function parseAt(v: unknown, now: number, required: boolean): number | string {
  if (v === undefined || v === null) return required ? 'at is required (ISO 8601 date)' : now;
  const t = typeof v === 'string' || typeof v === 'number' ? new Date(v).getTime() : NaN;
  if (!Number.isFinite(t)) return 'at must be an ISO 8601 date';
  if (t > now + FUTURE_MS) return 'at is in the future';
  if (t < now - METRIC_LIMITS.maxAgeDays * 86_400_000) return `at must be within the last ${METRIC_LIMITS.maxAgeDays} days`;
  return t;
}

/**
 * Validate a metrics body against the site's registry. `zone` gives each metric's pinned time zone
 * (daily buckets are cut there). Duplicate cells in one body: `set` keeps the last, `add` adds them.
 */
export function parseMetricPoints(body: unknown, registry: MetricRegistry, zone: (def: MetricDef) => string, now = Date.now()): Result<MetricBatch> {
  if (!isObj(body) || !Array.isArray(body.points)) return { ok: false, error: 'body must be {"mode": "set" | "add", "points": [...]}' };
  const mode = body.mode ?? 'set';
  if (mode !== 'set' && mode !== 'add') return { ok: false, error: 'mode must be "set" or "add"' };
  const source = body.source ?? 'default';
  if (typeof source !== 'string' || !VALUE_RE.test(source)) return { ok: false, error: 'source must be 1-64 characters of a-z 0-9 _ . : -' };
  if (!body.points.length) return { ok: false, error: 'points is empty' };
  if (body.points.length > METRIC_LIMITS.points) return { ok: false, error: `at most ${METRIC_LIMITS.points} points per request` };
  const merged = new Map<string, MetricPoint>();
  for (const [i, p] of body.points.entries()) {
    const bad = (why: string): Result<never> => ({ ok: false, error: `points[${i}]: ${why}` });
    if (!isObj(p)) return bad('must be an object');
    if (typeof p.metric !== 'string' || !NAME_RE.test(p.metric)) return bad('metric must name a registered metric');
    const def = Object.hasOwn(registry, p.metric) ? registry[p.metric] : undefined;
    if (!def) return bad(`metric "${p.metric}" is not registered for this site (dossier metrics define)`);
    if (def.k > 0 && mode === 'add') {
      return bad(`${p.metric} has k = ${def.k}: send the cell's current value and contributors with mode "set" (contributors cannot be added up)`);
    }
    const at = parseAt(p.at, now, true);
    if (typeof at === 'string') return bad(at);
    if (typeof p.value !== 'number' || !Number.isFinite(p.value)) return bad('value must be a finite number');
    if (Math.abs(p.value) > METRIC_LIMITS.maxValue) return bad(`value must be within ±${METRIC_LIMITS.maxValue}`);
    let contributors: number | null = null;
    if (p.contributors !== undefined && p.contributors !== null) {
      if (typeof p.contributors !== 'number' || !Number.isInteger(p.contributors) || p.contributors < 0 || p.contributors > METRIC_LIMITS.maxContributors) {
        return bad('contributors must be a whole number from 0');
      }
      contributors = p.contributors;
    }
    if (def.k > 0) {
      if (contributors === null) return bad(`contributors is required: ${p.metric} has k = ${def.k} (how many distinct people or things are behind this value)`);
      if (contributors === 0 && p.value !== 0) return bad('contributors must be at least 1 when value is not 0');
    }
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
    const bucket = truncate(at, def.grain, zone(def));
    const key = dimsKey(dims);
    const id = `${p.metric}\u0000${bucket}\u0000${key}`;
    const prev = merged.get(id);
    if (mode === 'add' && prev) {
      prev.value += p.value;
      prev.contributors = prev.contributors !== null && contributors !== null ? prev.contributors + contributors : null;
    } else {
      merged.set(id, { metric: p.metric, bucket, dims, key, value: p.value, contributors });
    }
  }
  return { ok: true, value: { mode, source, points: [...merged.values()] } };
}

/** Hash identifying a batch body for Idempotency-Key checks. */
export const batchHash = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export type StoreResult = { points: number; duplicate?: true };

/**
 * Store a validated batch in one transaction: the Idempotency-Key claim (if any), the points and the
 * sources' `last_received_at`. Refuses (400) a batch that would push a bucket past the cell cap and
 * (422) a reused key whose body differs.
 */
export async function storeMetricPoints(db: Db, siteId: string, batch: MetricBatch, idempotency?: { key: string; hash: string }): Promise<StoreResult> {
  const { mode, source, points } = batch;
  if (!points.length) return { points: 0 };
  return inTransaction(db, async (tx) => {
    if (idempotency) {
      await tx.query(`DELETE FROM metric_batches WHERE site_id = $1 AND created_at < NOW() - make_interval(days => $2::int)`, [siteId, METRIC_LIMITS.idempotencyDays]);
      const claimed = await tx.query(
        `INSERT INTO metric_batches (site_id, idem_key, body_hash) VALUES ($1, $2, $3) ON CONFLICT (site_id, idem_key) DO NOTHING RETURNING idem_key`,
        [siteId, idempotency.key, idempotency.hash],
      );
      if (!claimed.rows.length) {
        const { rows } = await tx.query<{ body_hash: string }>(`SELECT body_hash FROM metric_batches WHERE site_id = $1 AND idem_key = $2`, [siteId, idempotency.key]);
        if (rows[0]?.body_hash === idempotency.hash) return { points: 0, duplicate: true as const };
        throw new HttpError(422, 'Idempotency-Key was already used for a different batch');
      }
    }
    const groups = new Map<string, { metric: string; bucket: number; keys: Set<string> }>();
    for (const p of points) {
      const g = `${p.metric}\u0000${p.bucket}`;
      const e = groups.get(g) ?? { metric: p.metric, bucket: p.bucket, keys: new Set<string>() };
      e.keys.add(p.key);
      groups.set(g, e);
    }
    const list = [...groups.values()];
    for (const g of list) {
      if (g.keys.size > METRIC_LIMITS.cellsPerBucket) throw new HttpError(400, `${g.metric}: more than ${METRIC_LIMITS.cellsPerBucket} dimension combinations in one bucket`);
    }
    const { rows } = await tx.query<{ metric: string; bucket: Date | string; n: number }>(
      `SELECT m.metric, m.bucket, count(*)::int AS n FROM metric_points m
         JOIN unnest($2::text[], $3::timestamptz[]) AS g(metric, bucket) ON g.metric = m.metric AND g.bucket = m.bucket
        WHERE m.site_id = $1 AND NOT (m.source = $4 AND m.dims_key = ANY($5::text[]))
        GROUP BY m.metric, m.bucket`,
      [siteId, list.map((g) => g.metric), list.map((g) => new Date(g.bucket).toISOString()), source, [...new Set(points.map((p) => p.key))]],
    );
    for (const r of rows) {
      const g = groups.get(`${r.metric}\u0000${new Date(r.bucket).getTime()}`);
      if (g && r.n + g.keys.size > METRIC_LIMITS.cellsPerBucket) {
        throw new HttpError(400, `${r.metric}: more than ${METRIC_LIMITS.cellsPerBucket} stored cells (dimension combinations x sources) in one bucket`);
      }
    }
    const update =
      mode === 'add'
        ? `value = metric_points.value + EXCLUDED.value,
           contributors = CASE WHEN metric_points.contributors IS NULL OR EXCLUDED.contributors IS NULL THEN NULL ELSE metric_points.contributors + EXCLUDED.contributors END`
        : 'value = EXCLUDED.value, contributors = EXCLUDED.contributors';
    await tx.query(
      `INSERT INTO metric_points (site_id, metric, bucket, dims_key, source, dims, value, contributors)
       SELECT $1, metric, bucket, dims_key, $2, dims::jsonb, value, contributors
         FROM unnest($3::text[], $4::timestamptz[], $5::text[], $6::text[], $7::numeric[], $8::int[]) AS u(metric, bucket, dims_key, dims, value, contributors)
       ON CONFLICT (site_id, metric, bucket, dims_key, source) DO UPDATE SET ${update}, updated_at = NOW()`,
      [
        siteId,
        source,
        points.map((p) => p.metric),
        points.map((p) => new Date(p.bucket).toISOString()),
        points.map((p) => p.key),
        points.map((p) => JSON.stringify(p.dims)),
        points.map((p) => String(p.value)),
        points.map((p) => p.contributors),
      ],
    );
    await tx.query(
      `INSERT INTO metric_sources (site_id, metric, source, last_received_at)
       SELECT $1, metric, $2, NOW() FROM unnest($3::text[]) AS u(metric)
       ON CONFLICT (site_id, metric, source) DO UPDATE SET last_received_at = EXCLUDED.last_received_at`,
      [siteId, source, [...new Set(points.map((p) => p.metric))]],
    );
    return { points: points.length };
  });
}

export type SignalState = 'open' | 'resolved';
export type SignalInput = {
  at: number;
  kind: string;
  /** Null only on a resolve that keeps the condition's severity. */
  severity: Severity | null;
  /** Null only on a resolve that keeps the condition's title. */
  title: string | null;
  count: number | null;
  link: string | null;
  key: string | null;
  state: SignalState | null;
};

/**
 * Validate signals (one object or `{ "signals": [...] }`) against the site's registered kinds.
 * A signal with `state` is a condition: `open` starts (or re-opens) the record of (kind, key),
 * `resolved` ends it. `state` needs a `key`; a resolve may leave out title and severity.
 */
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
    let state: SignalState | null = null;
    if (s.state !== undefined && s.state !== null) {
      if (s.state !== 'open' && s.state !== 'resolved') return bad('state must be "open" or "resolved"');
      state = s.state;
    }
    let key: string | null = null;
    if (s.key !== undefined && s.key !== null) {
      if (typeof s.key !== 'string' || !KEY_RE.test(s.key)) return bad('key must be 1-128 characters of A-Z a-z 0-9 _ . : -');
      key = s.key;
    }
    if (state && !key) return bad('state needs a key (the condition it opens or resolves)');
    const resolving = state === 'resolved';
    let severity: Severity | null = resolving ? null : 'info';
    if (s.severity !== undefined && s.severity !== null) {
      if (!(SEVERITIES as readonly unknown[]).includes(s.severity)) return bad(`severity must be one of ${SEVERITIES.join(', ')}`);
      severity = s.severity as Severity;
    }
    let title: string | null = null;
    if (s.title !== undefined && s.title !== null) {
      if (typeof s.title !== 'string') return bad('title must be a string');
      title = s.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() || null;
      if (title && [...title].length > 120) return bad('title must be at most 120 characters');
    }
    if (!title && !resolving) return bad('title is required');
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
    out.push({ at, kind: s.kind, severity, title, count, link, key, state });
  }
  return { ok: true, value: out };
}

/**
 * Store signals in one transaction. Without `state`: a plain marker; with a `key` it replaces the
 * earlier signal of the same kind and key (idempotent producers). With `state`, one record per
 * (site, kind, key):
 *   open      new record (opened at `at`); a resolved record re-opens (reopens + 1, opened at `at`);
 *             an open one only takes the new title, severity, count and link (opened time kept).
 *   resolved  an open record resolves at `at` (never before it opened); a resolved one is unchanged
 *             except for details sent; no record yet = a condition stored already resolved.
 */
export async function storeSignals(db: Db, siteId: string, signals: SignalInput[]): Promise<number[]> {
  return inTransaction(db, async (tx) => {
    const ids: number[] = [];
    for (const s of signals) {
      const at = new Date(s.at).toISOString();
      let sql: string;
      if (s.state === 'open') {
        sql = `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key, state) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8, 'open')
               ON CONFLICT (site_id, kind, key) WHERE key IS NOT NULL DO UPDATE SET
                 reopens = signals.reopens + CASE WHEN signals.state = 'resolved' THEN 1 ELSE 0 END,
                 at = CASE WHEN signals.state = 'open' THEN signals.at ELSE EXCLUDED.at END,
                 state = 'open', resolved_at = NULL,
                 severity = EXCLUDED.severity, title = EXCLUDED.title, count = EXCLUDED.count, link = EXCLUDED.link, updated_at = NOW()
               RETURNING id`;
      } else if (s.state === 'resolved') {
        sql = `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key, state, resolved_at)
               VALUES ($1, $2, $3, COALESCE($4, 'info'), COALESCE($5, $8), $6::int, $7, $8, 'resolved', $2)
               ON CONFLICT (site_id, kind, key) WHERE key IS NOT NULL DO UPDATE SET
                 resolved_at = CASE WHEN signals.state = 'resolved' THEN signals.resolved_at ELSE GREATEST(signals.at, EXCLUDED.at) END,
                 state = 'resolved',
                 severity = COALESCE($4, signals.severity), title = COALESCE($5, signals.title),
                 count = COALESCE(EXCLUDED.count, signals.count), link = COALESCE(EXCLUDED.link, signals.link), updated_at = NOW()
               RETURNING id`;
      } else if (s.key) {
        sql = `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8)
               ON CONFLICT (site_id, kind, key) WHERE key IS NOT NULL
               DO UPDATE SET at = EXCLUDED.at, severity = EXCLUDED.severity, title = EXCLUDED.title, count = EXCLUDED.count, link = EXCLUDED.link, updated_at = NOW()
               RETURNING id`;
      } else {
        sql = `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8) RETURNING id`;
      }
      const { rows } = await tx.query<{ id: string | number }>(sql, [siteId, at, s.kind, s.severity, s.title, s.count, s.link, s.key]);
      ids.push(Number(rows[0]!.id));
    }
    return ids;
  });
}

/** Module switches: a site without a registry (or kinds, or boards) has no metrics module. */
export const metricsOn = (site: Site) => Object.keys(registryOf(site)).length > 0;
export const signalsOn = (site: Site) => Object.keys(kindsOf(site)).length > 0;
export const boardsOn = (site: Site) => boardsOf(site).length > 0;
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
      const parsed = parseMetricPoints(body, registryOf(site), (def) => metricZone(def, site));
      if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
      const idem = req.headers.get('idempotency-key');
      if (idem !== null && !KEY_RE.test(idem)) return json({ error: 'Idempotency-Key must be 1-128 characters of A-Z a-z 0-9 _ . : -' }, { status: 400 });
      if (parsed.value.mode === 'add' && idem === null) {
        return json({ error: 'mode "add" needs an Idempotency-Key header (one per batch; a retry sends the same key) so a retried batch is not counted twice' }, { status: 400 });
      }
      const stored = await storeMetricPoints(db, site.id, parsed.value, idem === null ? undefined : { key: idem, hash: batchHash(body) });
      return json({ ok: true, site: site.id, mode: parsed.value.mode, source: parsed.value.source, ...stored });
    }
    const parsed = parseSignals(body, kindsOf(site));
    if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
    return json({ ok: true, site: site.id, signals: await storeSignals(db, site.id, parsed.value) });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
    if (err instanceof SchemaNotReadyError) return json({ error: 'schema', message: err.message }, { status: 503 });
    logError(`collect:${kind}`, err);
    return json({ error: 'internal_error' }, { status: 500 });
  }
}
