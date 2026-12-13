import type { Db } from '../db.js';
import { getSite, invalidateSites, updateSite, type Site } from '../sites.js';
import { MetricConfigError, parseBoards, parseRegistry, parseSignalKinds, type Board, type MetricRegistry, type SignalKinds } from './registry.js';

/**
 * Writing the module's settings (CLI `dossier metrics|signals|boards`). Strict: a bad file is
 * refused with the path of the first problem, and boards are checked against the registry.
 */

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A metrics file is either the registry itself or `{ "metrics": {...}, "signal_kinds": {...} }`. */
export function splitMetricsFile(raw: unknown): { metrics?: unknown; signal_kinds?: unknown } {
  if (isObj(raw) && Object.keys(raw).length && Object.keys(raw).every((k) => k === 'metrics' || k === 'signal_kinds') && (raw.metrics === undefined || isObj(raw.metrics))) {
    return { metrics: raw.metrics, signal_kinds: raw.signal_kinds };
  }
  return { metrics: raw };
}

async function siteOrThrow(db: Db, siteId: string): Promise<Site> {
  invalidateSites(db);
  const site = await getSite(db, siteId);
  if (!site) throw new MetricConfigError(`no site "${siteId}"`);
  return site;
}

/** Boards that would break with this registry and kinds (empty = fine). */
export function boardProblems(boards: Board[] | undefined, metrics: MetricRegistry, kinds: SignalKinds): string[] {
  if (!boards?.length) return [];
  try {
    parseBoards(boards, metrics, kinds);
    return [];
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
}

export type DefineResult = { metrics: number; signal_kinds: number; warnings: string[] };

/** Replace the site's registry (and signal kinds, when the file has them). `dryRun` validates only. */
export async function defineMetrics(db: Db, siteId: string, raw: unknown, opts: { dryRun?: boolean } = {}): Promise<DefineResult> {
  const site = await siteOrThrow(db, siteId);
  const parts = splitMetricsFile(raw);
  const metrics = parts.metrics === undefined ? (site.settings.metrics ?? {}) : parseRegistry(parts.metrics);
  const kinds = parts.signal_kinds === undefined ? (site.settings.signal_kinds ?? {}) : parseSignalKinds(parts.signal_kinds);
  const warnings = boardProblems(site.settings.boards, metrics, kinds).map((p) => `existing boards no longer validate: ${p}`);
  if (!opts.dryRun) {
    await updateSite(db, site.id, {
      settings: {
        ...(parts.metrics !== undefined ? { metrics: Object.keys(metrics).length ? metrics : null } : {}),
        ...(parts.signal_kinds !== undefined ? { signal_kinds: Object.keys(kinds).length ? kinds : null } : {}),
      },
    });
  }
  return { metrics: Object.keys(metrics).length, signal_kinds: Object.keys(kinds).length, warnings };
}

export async function defineSignalKinds(db: Db, siteId: string, raw: unknown, opts: { dryRun?: boolean } = {}): Promise<DefineResult> {
  return defineMetrics(db, siteId, { signal_kinds: raw }, opts);
}

/** Replace the site's boards, validated against its registry and signal kinds. An empty list removes them. */
export async function setBoards(db: Db, siteId: string, raw: unknown, opts: { dryRun?: boolean } = {}): Promise<{ boards: number; panels: number }> {
  const site = await siteOrThrow(db, siteId);
  const empty = Array.isArray(raw) ? raw.length === 0 : isObj(raw) && Array.isArray(raw.boards) && raw.boards.length === 0;
  const boards = empty ? [] : parseBoards(raw, site.settings.metrics ?? {}, site.settings.signal_kinds ?? {});
  if (!opts.dryRun) await updateSite(db, site.id, { settings: { boards: boards.length ? boards : null } });
  return { boards: boards.length, panels: boards.reduce((n, b) => n + b.panels.length, 0) };
}

/** Delete stored points of one metric (optionally only before a date). Returns the number of rows removed. */
export async function deleteMetricPoints(db: Db, siteId: string, metric: string, before?: Date): Promise<number> {
  const { rows } = await db.query(
    `DELETE FROM metric_points WHERE site_id = $1 AND metric = $2 AND ($3::timestamptz IS NULL OR bucket < $3::timestamptz) RETURNING 1`,
    [siteId, metric, before ? before.toISOString() : null],
  );
  return rows.length;
}

export async function deleteSignals(db: Db, siteId: string, opts: { kind?: string; before?: Date } = {}): Promise<number> {
  const { rows } = await db.query(
    `DELETE FROM signals WHERE site_id = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::timestamptz IS NULL OR at < $3::timestamptz) RETURNING 1`,
    [siteId, opts.kind ?? null, opts.before ? opts.before.toISOString() : null],
  );
  return rows.length;
}
