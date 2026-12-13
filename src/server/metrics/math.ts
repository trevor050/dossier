import { dayKey, dayStart, hourKey, localTimeOf } from '../analytics/range.js';
import type { Agg, MetricDef, MetricGrain } from './registry.js';

/**
 * Metric arithmetic, pure and tested (test/metrics.test.ts).
 *
 * Stored points are one value per (grain bucket, cell), where a cell is one combination of
 * dimension values. Reading happens in three steps:
 *
 *   1. Cells -> grain-bucket totals. Within one grain bucket, cells are always added up (a gauge
 *      split by role adds up to the gauge's total, so dimensions must partition what is measured).
 *   2. Grain buckets -> display buckets (days, or hours for "today"). Sum metrics add up; gauges are
 *      never summed across time: a display bucket holds the last (default), average or maximum of
 *      its grain buckets that have data, and null when none has.
 *   3. Display buckets -> one number for the range (stat panels, breakdown rows, alerts):
 *      sum metrics: sum | avg (per display bucket, empty ones count as 0) | max | last;
 *      gauges: last (the latest grain bucket with data) | avg | max over grain buckets with data.
 */

export const DAY_MS = 86_400_000;

/** The instant `at` truncated to the metric's grain, in the site's time zone (local hours and days). */
export function truncate(at: number, grain: MetricGrain, tz: string): number {
  const day = dayKey(at, tz);
  if (grain === 'day') return dayStart(day, tz).getTime();
  // Local wall-clock time of `at` written as UTC, minus the part past the hour, is the hour's start.
  const wall = Date.parse(`${day}T${localTimeOf(new Date(at), tz)}Z`);
  return at - (wall - Date.parse(`${hourKey(at, tz)}:00:00Z`));
}

/** Display bucket key of a grain bucket: `YYYY-MM-DD` or `YYYY-MM-DDTHH`, local to the site. */
export function displayKey(bucket: number, hourly: boolean, tz: string): string {
  return hourly ? hourKey(bucket, tz) : dayKey(bucket, tz);
}

/** One row from storage: a grain bucket, the value of the `by` dimension ('' without `by`), and the cells' sum. */
export type Cell = { bucket: number; v: string; value: number };

export type Fold = {
  /** Per value (`''` = all values together): one number per display key. Sums use 0 for empty buckets, gauges null. */
  series: Map<string, Array<number | null>>;
  /** Per value: the range figure (see step 3). Null for a gauge without data. */
  range: Map<string, number | null>;
  /** Grain buckets that have any data, ascending. */
  grains: number[];
};

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/**
 * Steps 1-3 for one metric. Cells carry the group they count toward in `v` (the caller maps
 * dimension values to groups: '' for a plain total, or the top values plus an "other" group);
 * `values` lists the groups to report.
 */
export function fold(def: Pick<MetricDef, 'kind'>, cells: Cell[], keys: string[], keyOf: (bucket: number) => string, agg: Agg | undefined, values: string[]): Fold {
  const gauge = def.kind === 'gauge';
  const a: Agg = agg ?? (gauge ? 'last' : 'sum');
  const index = new Map(keys.map((k, i) => [k, i]));
  const wanted = new Set(values);
  // value -> grain bucket -> total (step 1; storage already summed the other dims).
  const byValue = new Map<string, Map<number, number>>();
  const grainSet = new Set<number>();
  for (const c of cells) {
    if (!index.has(keyOf(c.bucket))) continue;
    // Every bucket with data counts for gauges (a value absent from the latest snapshot is 0 there).
    grainSet.add(c.bucket);
    if (!wanted.has(c.v)) continue;
    const m = byValue.get(c.v) ?? new Map<number, number>();
    m.set(c.bucket, (m.get(c.bucket) ?? 0) + c.value);
    byValue.set(c.v, m);
  }
  const grains = [...grainSet].sort((x, y) => x - y);
  const grainsByKey = new Map<string, number[]>();
  for (const g of grains) {
    const k = keyOf(g);
    grainsByKey.set(k, [...(grainsByKey.get(k) ?? []), g]);
  }
  const series = new Map<string, Array<number | null>>();
  const range = new Map<string, number | null>();
  for (const v of values) {
    const m = byValue.get(v) ?? new Map<number, number>();
    const at = (g: number) => m.get(g) ?? 0;
    const row = keys.map((k) => {
      const gs = grainsByKey.get(k) ?? [];
      if (!gauge) return sum(gs.map(at));
      if (!gs.length) return null;
      const xs = gs.map(at);
      return a === 'avg' ? sum(xs) / xs.length : a === 'max' ? Math.max(...xs) : xs[xs.length - 1]!;
    });
    series.set(v, row);
    if (gauge) {
      const xs = grains.map(at);
      range.set(v, !xs.length ? null : a === 'avg' ? sum(xs) / xs.length : a === 'max' ? Math.max(...xs) : xs[xs.length - 1]!);
    } else {
      const xs = row.map((x) => x ?? 0);
      range.set(v, !xs.length ? 0 : a === 'avg' ? sum(xs) / xs.length : a === 'max' ? Math.max(...xs) : a === 'last' ? xs[xs.length - 1]! : sum(xs));
    }
  }
  return { series, range, grains };
}

/**
 * k-suppression for one published vector of counts (the cells of a breakdown, or the buckets of a
 * series whose total is also published).
 *
 * 1. Every cell with 0 < value < k is hidden.
 * 2. Complementary suppression: while the hidden group has exactly one cell, or adds up to less
 *    than k, the smallest visible non-zero cell is hidden too. So the folded group is shown only as
 *    one figure that covers at least two cells and at least k, and `total - visible cells` (which
 *    equals that figure) can never single out a cell below k.
 * 3. If no such group can be formed (everything is hidden and still below k), the folded figure and
 *    the total are withheld (null), unless the total is 0.
 */
export type Suppressed = { shown: Array<number | null>; folded: number | null; foldedCount: number; total: number | null };

export function suppress(values: number[], k: number): Suppressed {
  const total = sum(values);
  if (k <= 0) return { shown: values.slice(), folded: null, foldedCount: 0, total };
  const hidden = values.map((v) => v > 0 && v < k);
  const hiddenSum = () => sum(values.filter((_, i) => hidden[i]));
  const count = () => hidden.filter(Boolean).length;
  while (count() > 0 && (count() === 1 || hiddenSum() < k)) {
    let pick = -1;
    for (let i = 0; i < values.length; i++) if (!hidden[i] && values[i]! > 0 && (pick < 0 || values[i]! < values[pick]!)) pick = i;
    if (pick < 0) break;
    hidden[pick] = true;
  }
  const n = count();
  const groupOk = n >= 2 && hiddenSum() >= k;
  const shown = values.map((v, i) => (hidden[i] ? null : v));
  if (!n) return { shown, folded: null, foldedCount: 0, total };
  return { shown, folded: groupOk ? hiddenSum() : null, foldedCount: n, total: groupOk ? total : total === 0 ? 0 : null };
}

/** A single published count (a total with no breakdown): hidden when 0 < value < k. */
export function suppressOne(value: number | null, k: number): number | null {
  return value != null && k > 0 && value > 0 && value < k ? null : value;
}
