import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { HttpError, json, logError, readJson, type RequestContext } from '../http.js';
import { assertSchemaReady, SchemaNotReadyError } from '../migrations.js';
import { RateLimiter } from '../security.js';
import { moduleOn, requestServerKey, siteForServerKey, type Site } from '../sites.js';
import type { Result } from '../validate.js';
import { format, parseValue, type Micro } from './decimal.js';
import { truncate } from './math.js';
import {
  boardsOf,
  dimsKey,
  kindsOf,
  metricZone,
  NAME_RE,
  registryOf,
  renderTitle,
  SEVERITIES,
  templatesRequired,
  VALUE_RE,
  type MetricDef,
  type MetricRegistry,
  type Severity,
  type SignalKinds,
} from './registry.js';

/**
 * Host-pushed aggregates (docs/metrics.md), authenticated by the site's server key:
 *
 *   POST <collector>?kind=metrics  { "mode": "set" | "add", "source"?: "...", "points": [{ metric, at, value, dims, contributors? }] }
 *   POST <collector>?kind=signals  { at?, kind, severity?, title | fields, count?, link?, key?, state? }  or  { "signals": [...] }
 *
 * A request is validated whole and stored whole (all or nothing, one transaction). Every point is
 * stored under its producer `source` (default "default"): `set` replaces that source's value for the
 * cell, so a producer can recompute and resend, and several producers each own their partial; reads
 * add sources up. `add` increments and must carry an `Idempotency-Key` header: a retried batch with
 * the same key and body is a no-op (200, duplicate), the same key with another body is refused
 * (422). Metrics with k > 0 take only `set` and every point names its `contributors`. Values are
 * numbers or decimal strings, kept exact (decimal.ts) up to 6 decimal places.
 *
 * Writes need a database adapter with transactions (`Db.transaction`): without one, the
 * Idempotency-Key claim and the points could be written apart, so ingest refuses instead.
 */

export const METRIC_LIMITS = {
  bodyBytes: 256 * 1024,
  points: 1000,
  signals: 100,
  /** Stored rows (cells x sources) per metric and bucket. */
  cellsPerBucket: 500,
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
export type MetricPoint = { metric: string; bucket: number; dims: Record<string, string>; key: string; value: Micro; contributors: number | null };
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
    const value = parseValue(p.value);
    if (typeof value === 'string') return bad(`value ${value}`);
    let contributors: number | null = null;
    if (p.contributors !== undefined && p.contributors !== null) {
      if (typeof p.contributors !== 'number' || !Number.isInteger(p.contributors) || p.contributors < 0 || p.contributors > METRIC_LIMITS.maxContributors) {
        return bad('contributors must be a whole number from 0');
      }
      contributors = p.contributors;
    }
    if (def.k > 0) {
      if (contributors === null) return bad(`contributors is required: ${p.metric} has k = ${def.k} (how many distinct people or things are behind this value)`);
      if (contributors === 0 && value !== 0n) return bad('contributors must be at least 1 when value is not 0');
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
      prev.value += value;
      prev.contributors = prev.contributors !== null && contributors !== null ? prev.contributors + contributors : null;
    } else {
      merged.set(id, { metric: p.metric, bucket, dims, key, value, contributors });
    }
  }
  return { ok: true, value: { mode, source, points: [...merged.values()] } };
}

/** Hash identifying a batch body for Idempotency-Key checks. */
export const batchHash = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export type StoreResult = { points: number; duplicate?: true };

/** Run `fn` in one transaction, or refuse: metric and signal writes are never split. */
function transactional<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  if (!db.transaction) {
    throw new HttpError(503, 'metrics and signals need a database adapter with transactions (Db.transaction): a batch and its Idempotency-Key are written together or not at all');
  }
  return db.transaction(fn);
}

/** Postgres SQLSTATE of a failed statement (pg and PGlite both expose `code`). */
const sqlState = (err: unknown) => (typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '');

/**
 * Store a validated batch in one transaction: the Idempotency-Key claim (if any), the points and the
 * sources' `last_received_at`. Refuses (400) a batch that would push a bucket past the cell cap,
 * (422) a reused key whose body differs and (422) an `add` that would take a stored cell beyond
 * what NUMERIC(24,6) holds (|value| < 10^18). Nothing is stored when it refuses.
 */
export async function storeMetricPoints(db: Db, siteId: string, batch: MetricBatch, idempotency?: { key: string; hash: string }): Promise<StoreResult> {
  const { mode, source, points } = batch;
  if (!points.length) return { points: 0 };
  try {
    return await transactional(db, async (tx) => {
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
      const groups = new Map<string, { metric: string; bucket: number; n: number }>();
      for (const p of points) {
        const g = `${p.metric}\u0000${p.bucket}`;
        const e = groups.get(g) ?? { metric: p.metric, bucket: p.bucket, n: 0 };
        e.n++;
        groups.set(g, e);
      }
      const list = [...groups.values()];
      for (const g of list) {
        if (g.n > METRIC_LIMITS.cellsPerBucket) throw new HttpError(400, `${g.metric}: more than ${METRIC_LIMITS.cellsPerBucket} dimension combinations in one bucket`);
      }
      // Count and write under a lock per (site, metric, bucket), taken in one order, so concurrent
      // batches cannot both pass the cap. The count is exact: stored rows of the bucket, plus the
      // batch's cells that are not stored yet (matched on the whole identity: bucket, cell, source).
      const lockKeys = [...new Set(list.map((g) => `dossier-metrics|${siteId}|${g.metric}|${g.bucket}`))].sort();
      await tx.query(`SELECT count(pg_advisory_xact_lock(hashtextextended(k, 0))) FROM (SELECT k FROM unnest($1::text[]) AS u(k) ORDER BY k) s`, [lockKeys]);
      const { rows } = await tx.query<{ metric: string; bucket: Date | string; n: number; overlap: number }>(
        `WITH b AS (SELECT * FROM unnest($2::text[], $3::timestamptz[], $4::text[]) AS u(metric, bucket, dims_key))
         SELECT m.metric, m.bucket, count(*)::int AS n,
                count(*) FILTER (WHERE m.source = $5 AND EXISTS (SELECT 1 FROM b WHERE b.metric = m.metric AND b.bucket = m.bucket AND b.dims_key = m.dims_key))::int AS overlap
           FROM metric_points m
          WHERE m.site_id = $1 AND (m.metric, m.bucket) IN (SELECT DISTINCT metric, bucket FROM b)
          GROUP BY m.metric, m.bucket`,
        [siteId, points.map((p) => p.metric), points.map((p) => new Date(p.bucket).toISOString()), points.map((p) => p.key), source],
      );
      for (const r of rows) {
        const g = groups.get(`${r.metric}\u0000${new Date(r.bucket).getTime()}`);
        if (g && r.n - r.overlap + g.n > METRIC_LIMITS.cellsPerBucket) {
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
          points.map((p) => format(p.value)),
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
  } catch (err) {
    // 22003 numeric_value_out_of_range: an add (or a merged batch) past NUMERIC(24,6).
    if (sqlState(err) === '22003') throw new HttpError(422, 'value out of range: a stored cell would reach ±10^18 (NUMERIC(24,6)); nothing was stored');
    throw err;
  }
}

export type SignalState = 'open' | 'resolved';
export type SignalInput = {
  at: number;
  kind: string;
  /** Null only on a resolve that keeps the condition's severity. */
  severity: Severity | null;
  /** Null only on a resolve that keeps the condition's title. */
  title: string | null;
  /** Registry-controlled title for a resolve of a condition Dossier has no record of (never the key). */
  fallback?: string;
  count: number | null;
  link: string | null;
  key: string | null;
  state: SignalState | null;
};

/**
 * Validate signals (one object or `{ "signals": [...] }`) against the site's registered kinds.
 * A signal with `state` is a condition: `open` starts (or re-opens) the record of (kind, key),
 * `resolved` ends it. `state` needs a `key`; a resolve may leave out title and severity.
 *
 * Titles: a kind with a `title` template takes `fields` (each a listed value or a number) and never
 * free text. With `templatesOnly` (sites with k-protected metrics) every kind must have a template;
 * elsewhere a kind without one takes a free `title`. A `key` is an identifier, never display text.
 * A keyed marker (key without state) needs `at`: a retry then names the same occurrence.
 */
export function parseSignals(body: unknown, kinds: SignalKinds, opts: { now?: number; templatesOnly?: boolean } = {}): Result<SignalInput[]> {
  const now = opts.now ?? Date.now();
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
    if (key && !state && (s.at === undefined || s.at === null)) {
      return bad('at is required with key: a keyed marker names one occurrence, so a retry must send the same at');
    }
    const resolving = state === 'resolved';
    let severity: Severity | null = resolving ? null : 'info';
    if (s.severity !== undefined && s.severity !== null) {
      if (!(SEVERITIES as readonly unknown[]).includes(s.severity)) return bad(`severity must be one of ${SEVERITIES.join(', ')}`);
      severity = s.severity as Severity;
    }
    const kd = kinds[s.kind]!;
    let title: string | null = null;
    if (kd.title) {
      if (s.title !== undefined && s.title !== null) return bad(`title: ${s.kind} builds its title from fields ("${kd.title}"); send "fields" instead`);
      const declared = kd.fields ?? {};
      if (s.fields !== undefined && s.fields !== null) {
        if (!isObj(s.fields)) return bad('fields must be an object');
        for (const f of Object.keys(s.fields)) if (!Object.hasOwn(declared, f)) return bad(`fields.${f} is not a field of ${s.kind} (${Object.keys(declared).join(', ') || 'none'})`);
        const values: Record<string, string | number> = {};
        for (const [f, fd] of Object.entries(declared)) {
          const v = s.fields[f];
          if (v === undefined || v === null) return bad(`fields.${f} is required`);
          if (fd.type === 'number') {
            if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e15) return bad(`fields.${f} must be a finite number`);
          } else if (typeof v !== 'string' || !fd.values!.includes(v)) {
            return bad(`fields.${f} must be one of ${fd.values!.join(', ')}`);
          }
          values[f] = v as string | number;
        }
        title = renderTitle(kd, values).slice(0, 200);
      } else if (!resolving) {
        if (Object.keys(declared).length) return bad(`fields is required (${Object.keys(declared).join(', ')})`);
        title = kd.title;
      }
    } else {
      if (s.fields !== undefined && s.fields !== null) return bad(`fields: ${s.kind} has no title template`);
      if (opts.templatesOnly && (!resolving || (s.title !== undefined && s.title !== null))) {
        return bad(`kind ${s.kind} needs a title template: this site has metrics with k > 0, so signal titles come from registered templates, never free text (docs/metrics.md)`);
      }
      if (s.title !== undefined && s.title !== null) {
        if (typeof s.title !== 'string') return bad('title must be a string');
        title = s.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() || null;
        if (title && [...title].length > 120) return bad('title must be at most 120 characters');
      }
      if (!title && !resolving) return bad('title is required');
    }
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
    // A template without placeholders is a fixed, registry-written title; otherwise the kind's label.
    const fallback = kd.title && !Object.keys(kd.fields ?? {}).length ? kd.title : (kd.label ?? s.kind);
    out.push({ at, kind: s.kind, severity, title, fallback, count, link, key, state });
  }
  return { ok: true, value: out };
}

type SignalRecord = { id: string | number; state: SignalState | null; at: Date | string; resolved_at: Date | string | null; reopens: number; severity: string; title: string; count: number | null; link: string | null };

const RECORD = 'id, state, at, resolved_at, reopens, severity, title, count, link';

const signalLock = (siteId: string, kind: string, key: string) => `dossier-signals|${siteId}|${kind}|${key}`;

/**
 * Store signals in one transaction. Without `state`: a plain marker; with a `key` it replaces the
 * earlier signal of the same kind and key (idempotent producers: an identical retry changes nothing).
 * A keyed marker older than the one shown never replaces it: a retry of an occurrence already
 * logged changes nothing, an occurrence not seen before is only logged as a transition.
 * With `state`, one record per (site, kind, key):
 *   open      new record (opened at `at`); a resolved record re-opens (reopens + 1, opened at `at`);
 *             an open one only takes the new title, severity, count and link (opened time kept).
 *   resolved  an open record resolves at `at` (never before it opened); a resolved one is unchanged
 *             except for details sent; no record yet = a condition stored already resolved, titled
 *             with the kind's registry fallback when the resolve has no title.
 * Every new marker, changed marker and change of state is also appended to `signal_transitions`
 * (immutable), so an alert evaluation sees each opening and resolve even when several happen
 * between two runs. Locks for every keyed signal are taken up front in sorted order (two requests
 * naming the same keys in different orders cannot deadlock); changes then apply in request order.
 */
export async function storeSignals(db: Db, siteId: string, signals: SignalInput[]): Promise<number[]> {
  return transactional(db, async (tx) => {
    const locks = [...new Set(signals.filter((s) => s.key).map((s) => signalLock(siteId, s.kind, s.key!)))].sort();
    for (const k of locks) await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [k]);
    const ids: number[] = [];
    const log = async (r: SignalRecord, s: SignalInput, state: SignalState | null, at: Date | string) => {
      await tx.query(
        `INSERT INTO signal_transitions (site_id, signal_id, kind, key, state, at, reopens, severity, title, count) VALUES ($1, $2, $3, $4, $5, $6, $7::int, $8, $9, $10::int)`,
        [siteId, r.id, s.kind, s.key, state, new Date(at).toISOString(), r.reopens, r.severity, r.title, r.count],
      );
    };
    for (const s of signals) {
      const at = new Date(s.at).toISOString();
      const params = [siteId, at, s.kind, s.severity, s.title, s.count, s.link, s.key];
      const cur = s.key
        ? (await tx.query<SignalRecord>(`SELECT ${RECORD} FROM signals WHERE site_id = $1 AND kind = $2 AND key = $3`, [siteId, s.kind, s.key])).rows[0]
        : undefined;
      if (!s.state) {
        if (cur && cur.state === null && +new Date(cur.at) === s.at && cur.severity === s.severity && cur.title === s.title && cur.count === s.count && cur.link === s.link) {
          ids.push(Number(cur.id)); // an identical retry of a keyed marker
          continue;
        }
        if (cur && cur.state === null && s.at < +new Date(cur.at)) {
          // An older occurrence arriving after a newer one: the marker keeps showing the newer one.
          // A retry of an occurrence already logged changes nothing; one not seen yet is logged.
          const known = await tx.query(`SELECT 1 FROM signal_transitions WHERE signal_id = $1 AND state IS NULL AND at = $2::timestamptz LIMIT 1`, [cur.id, at]);
          if (!known.rows.length) {
            await tx.query(
              `INSERT INTO signal_transitions (site_id, signal_id, kind, key, state, at, reopens, severity, title, count) VALUES ($1, $2, $3, $4, NULL, $5, $6::int, $7, $8, $9::int)`,
              [siteId, cur.id, s.kind, s.key, at, cur.reopens, s.severity, s.title, s.count],
            );
          }
          ids.push(Number(cur.id));
          continue;
        }
        const sql = s.key
          ? `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8)
             ON CONFLICT (site_id, kind, key) WHERE key IS NOT NULL
             DO UPDATE SET at = EXCLUDED.at, severity = EXCLUDED.severity, title = EXCLUDED.title, count = EXCLUDED.count, link = EXCLUDED.link, updated_at = NOW()
             RETURNING ${RECORD}`
          : `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8) RETURNING ${RECORD}`;
        const r = (await tx.query<SignalRecord>(sql, params)).rows[0]!;
        await log(r, s, null, at);
        ids.push(Number(r.id));
        continue;
      }
      let r: SignalRecord;
      if (!cur) {
        r = (
          await tx.query<SignalRecord>(
            s.state === 'open'
              ? `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key, state) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8, 'open') RETURNING ${RECORD}`
              : `INSERT INTO signals (site_id, at, kind, severity, title, count, link, key, state, resolved_at)
                 VALUES ($1, $2, $3, COALESCE($4, 'info'), COALESCE($5, $9), $6::int, $7, $8, 'resolved', $2) RETURNING ${RECORD}`,
            s.state === 'open' ? params : [...params, s.fallback ?? s.kind],
          )
        ).rows[0]!;
        await log(r, s, s.state, at);
      } else if (s.state === 'open') {
        const reopen = cur.state !== 'open';
        r = (
          await tx.query<SignalRecord>(
            `UPDATE signals SET state = 'open', resolved_at = NULL, at = CASE WHEN $9::boolean THEN $2::timestamptz ELSE at END,
                    reopens = reopens + CASE WHEN $9::boolean AND state = 'resolved' THEN 1 ELSE 0 END,
                    severity = $4, title = $5, count = $6::int, link = $7, updated_at = NOW()
              WHERE site_id = $1 AND kind = $3 AND key = $8 RETURNING ${RECORD}`,
            [...params, reopen],
          )
        ).rows[0]!;
        if (reopen) await log(r, s, 'open', at);
      } else {
        const resolving = cur.state !== 'resolved';
        r = (
          await tx.query<SignalRecord>(
            `UPDATE signals SET state = 'resolved',
                    resolved_at = CASE WHEN $9::boolean THEN GREATEST(at, $2::timestamptz) ELSE resolved_at END,
                    severity = COALESCE($4, severity), title = COALESCE($5, title), count = COALESCE($6::int, count), link = COALESCE($7, link), updated_at = NOW()
              WHERE site_id = $1 AND kind = $3 AND key = $8 RETURNING ${RECORD}`,
            [...params, resolving],
          )
        ).rows[0]!;
        if (resolving) await log(r, s, 'resolved', r.resolved_at!);
      }
      ids.push(Number(r.id));
    }
    return ids;
  });
}

/**
 * Module gates. `metricsModuleOn` is the site's `metrics` module (sites.ts `siteModules`: preset or
 * `modules`, and for a 0.5.1 site only once it defines something); off, every route and ingest
 * answers 404 and nothing is queried. The others also need something defined to read.
 */
export const metricsModuleOn = (site: Site) => moduleOn(site, 'metrics');
export const metricsOn = (site: Site) => metricsModuleOn(site) && Object.keys(registryOf(site)).length > 0;
export const signalsOn = (site: Site) => metricsModuleOn(site) && Object.keys(kindsOf(site)).length > 0;
export const boardsOn = (site: Site) => metricsModuleOn(site) && boardsOf(site).length > 0;

const limiter = new RateLimiter(METRIC_LIMITS.requestsPerMinute, 60_000);

/** `?kind=metrics` and `?kind=signals`. The server key decides the site; a site without the module answers 404. */
export async function ingestMetrics(req: Request, db: Db | null, kind: 'metrics' | 'signals', _ctx?: RequestContext): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, { status: 405, headers: { allow: 'POST' } });
  // X-Dossier-Key, else Authorization: Bearer (the shared rule: behind Cloud Run IAM the platform owns Authorization).
  const key = requestServerKey(req);
  if (!key) return json({ error: 'missing server key' }, { status: 401 });
  if (!db) return json({ error: 'no_database' }, { status: 503 });
  try {
    await assertSchemaReady(db);
    const site = await siteForServerKey(db, key);
    if (!site) return json({ error: 'invalid server key' }, { status: 401 });
    const named = new URL(req.url, 'http://localhost').searchParams.get('site');
    if (named && named !== site.id) return json({ error: 'key does not belong to this site' }, { status: 403 });
    if (!metricsModuleOn(site)) {
      return json({ error: 'not_found', module: 'metrics', hint: `The metrics module is off for site "${site.id}" (site settings preset/modules).` }, { status: 404 });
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
    const parsed = parseSignals(body, kindsOf(site), { templatesOnly: templatesRequired(site) });
    if (!parsed.ok) return json({ error: parsed.error }, { status: 400 });
    return json({ ok: true, site: site.id, signals: await storeSignals(db, site.id, parsed.value) });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
    if (err instanceof SchemaNotReadyError) return json({ error: 'schema', message: err.message }, { status: 503 });
    logError(`collect:${kind}`, err);
    return json({ error: 'internal_error' }, { status: 500 });
  }
}
