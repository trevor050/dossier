import type { Db } from '../db.js';
import { getSite, invalidateSites, updateSite, type Site } from '../sites.js';
import {
  DOC_VERSION,
  MetricConfigError,
  boardsOf,
  kindsOf,
  parseBoardsDoc,
  parseMetricsFile,
  parseSignalKindsFile,
  registryOf,
  type Board,
  type MetricRegistry,
  type SignalKinds,
} from './registry.js';

/**
 * Writing the module's settings (CLI `dossier metrics|signals|boards`). Strict: a bad file is
 * refused with the path of the first problem, and boards are checked against the registry.
 */

async function siteOrThrow(db: Db, siteId: string): Promise<Site> {
  invalidateSites(db);
  const site = await getSite(db, siteId);
  if (!site) throw new MetricConfigError(`no site "${siteId}"`);
  return site;
}

/** Boards that would break with this registry and kinds (empty = fine). */
export function boardProblems(boards: Board[], metrics: MetricRegistry, kinds: SignalKinds): string[] {
  if (!boards.length) return [];
  try {
    parseBoardsDoc({ version: DOC_VERSION, boards }, 'read', metrics, kinds);
    return [];
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
}

/**
 * Pin each metric's time zone and grain. A new metric takes the site's time zone unless the file
 * names one; an existing metric keeps its zone and grain (stored buckets were cut with them), and
 * a file that tries to change either is refused: define a new metric instead.
 */
function pin(next: MetricRegistry, current: MetricRegistry, siteTz: string): MetricRegistry {
  for (const [name, def] of Object.entries(next)) {
    const old = current[name];
    if (old) {
      const zone = old.timezone ?? siteTz;
      if (def.timezone && def.timezone !== zone) {
        throw new MetricConfigError(`metrics.${name}.timezone: is ${zone} and cannot change (stored days were cut in it); define a new metric for ${def.timezone}`);
      }
      if (def.grain !== old.grain) {
        throw new MetricConfigError(`metrics.${name}.grain: is ${old.grain} and cannot change (stored buckets were cut with it); define a new metric`);
      }
      def.timezone = zone;
    } else {
      def.timezone ??= siteTz;
    }
  }
  return next;
}

export type DefineResult = { metrics: number; signal_kinds: number; warnings: string[] };

/** Replace the site's registry and/or signal kinds (whichever the file has). `dryRun` validates only. */
export async function defineMetrics(db: Db, siteId: string, raw: unknown, opts: { dryRun?: boolean } = {}): Promise<DefineResult> {
  const site = await siteOrThrow(db, siteId);
  const file = parseMetricsFile(raw);
  const metrics = file.metrics === undefined ? registryOf(site) : pin(file.metrics, registryOf(site), site.settings.timezone || 'UTC');
  const kinds = file.signal_kinds === undefined ? kindsOf(site) : file.signal_kinds;
  const warnings = boardProblems(boardsOf(site), metrics, kinds).map((p) => `existing boards no longer validate: ${p}`);
  if (!opts.dryRun) {
    await updateSite(db, site.id, {
      settings: {
        // A define replaces the document (the file is the whole registry); it is written as this version.
        ...(file.metrics !== undefined ? { metrics: Object.keys(metrics).length ? { version: DOC_VERSION, metrics } : null } : {}),
        ...(file.signal_kinds !== undefined ? { signal_kinds: Object.keys(kinds).length ? { version: DOC_VERSION, kinds } : null } : {}),
      },
    });
  }
  return { metrics: Object.keys(metrics).length, signal_kinds: Object.keys(kinds).length, warnings };
}

export async function defineSignalKinds(db: Db, siteId: string, raw: unknown, opts: { dryRun?: boolean } = {}): Promise<DefineResult> {
  const kinds = parseSignalKindsFile(raw);
  return defineMetrics(db, siteId, { version: DOC_VERSION, signal_kinds: kinds }, opts);
}

/** Replace the site's boards, validated against its registry and signal kinds. An empty list removes them. */
export async function setBoards(db: Db, siteId: string, raw: unknown, opts: { dryRun?: boolean } = {}): Promise<{ boards: number; panels: number }> {
  const site = await siteOrThrow(db, siteId);
  const doc = parseBoardsDoc(raw, 'write', registryOf(site), kindsOf(site));
  if (!opts.dryRun) await updateSite(db, site.id, { settings: { boards: doc.boards.length ? doc : null } });
  return { boards: doc.boards.length, panels: doc.boards.reduce((n, b) => n + b.panels.length, 0) };
}

/** Delete stored points of one metric (optionally only before a date). Returns the number of rows removed. */
export async function deleteMetricPoints(db: Db, siteId: string, metric: string, before?: Date): Promise<number> {
  const { rows } = await db.query(
    `DELETE FROM metric_points WHERE site_id = $1 AND metric = $2 AND ($3::timestamptz IS NULL OR bucket < $3::timestamptz) RETURNING 1`,
    [siteId, metric, before ? before.toISOString() : null],
  );
  if (!before) await db.query(`DELETE FROM metric_sources WHERE site_id = $1 AND metric = $2`, [siteId, metric]);
  return rows.length;
}

export async function deleteSignals(db: Db, siteId: string, opts: { kind?: string; before?: Date } = {}): Promise<number> {
  const { rows } = await db.query(
    `DELETE FROM signals WHERE site_id = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::timestamptz IS NULL OR at < $3::timestamptz) RETURNING 1`,
    [siteId, opts.kind ?? null, opts.before ? opts.before.toISOString() : null],
  );
  return rows.length;
}
