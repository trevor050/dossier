import { dayKey, dayStart, hourKey, localTimeOf } from '../analytics/range.js';
import type { Agg, MetricDef, MetricGrain } from './registry.js';

/**
 * Metric arithmetic, pure and tested (test/metrics.test.ts).
 *
 * Stored points are one value per (grain bucket, cell, source), where a cell is one combination of
 * dimension values. Storage adds sources up. Reading happens in three steps:
 *
 *   1. Cells -> grain-bucket totals. Within one grain bucket, cells are always added up (a gauge
 *      split by role adds up to the gauge's total, so dimensions must partition what is measured).
 *   2. Grain buckets -> display buckets (days, or hours for "today"). Sum metrics add up; gauges are
 *      never summed across time: a display bucket holds the last (default), average or maximum of
 *      its grain buckets.
 *   3. Display buckets -> one number for the range (stat panels, breakdown rows, alerts):
 *      sum metrics: sum | avg (per display bucket with data) | max | last;
 *      gauges: last (the latest grain bucket with data) | avg | max over grain buckets with data.
 *
 * Missing is not zero: a grain bucket has data when any point of the metric was stored for it (any
 * cell; a cell absent from a bucket that has data counts as 0 there). A display bucket without data
 * is null, and a range without data is null, for sums as for gauges. Producers send an explicit 0
 * for a quiet bucket, so a silent (dead) producer shows as a gap instead of a quiet day.
 *
 * Contributors (k-suppression). Each point of a k metric carries how many distinct people or things
 * are behind it. Within one grain bucket contributors add up across cells and sources (the producer
 * contract: cells partition them). Across grain buckets, distinct counts do not add up (one person
 * active in five hours is still one person), so a figure built from several grain buckets counts:
 *   - sum metrics: the most contributors of any one of its buckets (a lower bound of the distinct
 *     people behind the sum);
 *   - gauges: the fewest contributors of any of its snapshots (every snapshot behind the figure had
 *     at least that many).
 */

export const DAY_MS = 86_400_000;

/** The instant `at` truncated to the metric's grain in time zone `tz` (local hours and days). */
export function truncate(at: number, grain: MetricGrain, tz: string): number {
  const day = dayKey(at, tz);
  if (grain === 'day') return dayStart(day, tz).getTime();
  // Local wall-clock time of `at` written as UTC, minus the part past the hour, is the hour's start.
  const wall = Date.parse(`${day}T${localTimeOf(new Date(at), tz)}Z`);
  return at - (wall - Date.parse(`${hourKey(at, tz)}:00:00Z`));
}

/** Display bucket key of a grain bucket: `YYYY-MM-DD` or `YYYY-MM-DDTHH`, local to `tz`. */
export function displayKey(bucket: number, hourly: boolean, tz: string): string {
  return hourly ? hourKey(bucket, tz) : dayKey(bucket, tz);
}

/**
 * One row from storage: a grain bucket, the value of the `by` dimension ('' without `by`), the
 * cells' sum and their contributors (0 when the metric has no k).
 */
export type Cell = { bucket: number; v: string; value: number; c?: number };

export type Fold = {
  /** Per value (`''` = all values together): one number per display key, null without data. */
  series: Map<string, Array<number | null>>;
  /** Per value: contributors behind each display bucket's figure. */
  seriesC: Map<string, number[]>;
  /** Per value: the range figure (see step 3). Null when the range has no data. */
  range: Map<string, number | null>;
  /** Per value: contributors behind the range figure. */
  rangeC: Map<string, number>;
  /** Grain buckets that have any data, ascending. */
  grains: number[];
  /** Grain buckets each display bucket's figure is built from (the same for every value). */
  keyGrains: number[][];
  /** Grain buckets the range figures are built from, when the same for every value (null: they differ per value). */
  rangeGrains: number[] | null;
  /** Contributors behind `values` added together over grain buckets `gs`. */
  groupC(values: readonly string[], gs: readonly number[]): number;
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
  // value -> grain bucket -> { total, contributors } (step 1; storage already summed the other dims).
  const byValue = new Map<string, Map<number, { x: number; c: number }>>();
  const grainSet = new Set<number>();
  for (const c of cells) {
    if (!index.has(keyOf(c.bucket))) continue;
    // Any stored point makes its grain bucket one with data (absent cells are 0 there).
    grainSet.add(c.bucket);
    if (!wanted.has(c.v)) continue;
    const m = byValue.get(c.v) ?? new Map<number, { x: number; c: number }>();
    const e = m.get(c.bucket) ?? { x: 0, c: 0 };
    e.x += c.value;
    e.c += c.c ?? 0;
    m.set(c.bucket, e);
    byValue.set(c.v, m);
  }
  const grains = [...grainSet].sort((x, y) => x - y);
  const grainsByKey: number[][] = keys.map(() => []);
  for (const g of grains) grainsByKey[index.get(keyOf(g))!]!.push(g);
  const keyGrains = grainsByKey.map((gs) => (gauge && a === 'last' ? gs.slice(-1) : gs));
  const combineC = (cs: number[]) => (!cs.length ? 0 : gauge ? Math.min(...cs) : Math.max(...cs));
  const at = (v: string, g: number) => byValue.get(v)?.get(g)?.x ?? 0;
  const cAt = (v: string, g: number) => byValue.get(v)?.get(g)?.c ?? 0;
  const groupC = (vs: readonly string[], gs: readonly number[]) => combineC(gs.map((g) => sum(vs.map((v) => cAt(v, g)))));
  const reduce = (xs: number[]) => (a === 'avg' ? sum(xs) / xs.length : a === 'max' ? Math.max(...xs) : a === 'last' ? xs[xs.length - 1]! : sum(xs));

  const present = keys.map((_, i) => i).filter((i) => grainsByKey[i]!.length > 0);
  const lastPresent = present.length ? present[present.length - 1]! : -1;
  let rangeGrains: number[] | null;
  if (gauge) rangeGrains = a === 'last' ? grains.slice(-1) : grains;
  else if (a === 'last') rangeGrains = lastPresent >= 0 ? keyGrains[lastPresent]! : [];
  else if (a === 'max') rangeGrains = null;
  else rangeGrains = grains;

  const series = new Map<string, Array<number | null>>();
  const seriesC = new Map<string, number[]>();
  const range = new Map<string, number | null>();
  const rangeC = new Map<string, number>();
  for (const v of values) {
    const row = keys.map((_, i) => {
      const gs = grainsByKey[i]!;
      if (!gs.length) return null;
      const xs = gs.map((g) => at(v, g));
      return gauge ? (a === 'avg' ? sum(xs) / xs.length : a === 'max' ? Math.max(...xs) : xs[xs.length - 1]!) : sum(xs);
    });
    series.set(v, row);
    seriesC.set(v, keyGrains.map((gs) => groupC([v], gs)));
    if (!present.length) {
      range.set(v, null);
      rangeC.set(v, 0);
      continue;
    }
    if (gauge) {
      range.set(v, reduce(grains.map((g) => at(v, g))) as number);
      rangeC.set(v, groupC([v], rangeGrains!));
      continue;
    }
    const xs = present.map((i) => row[i]!);
    const x = reduce(xs);
    range.set(v, x);
    if (rangeGrains) rangeC.set(v, groupC([v], rangeGrains));
    else rangeC.set(v, groupC([v], keyGrains[present[xs.indexOf(x)]!]!));
  }
  return { series, seriesC, range, rangeC, grains, keyGrains, rangeGrains, groupC };
}

/**
 * k-suppression for one published vector of figures (the cells of a breakdown, or the buckets of a
 * series whose total is also published), by the contributors behind each figure.
 *
 * 1. Every figure with fewer than k contributors is hidden (an empty figure, 0 with 0
 *    contributors, stays: it reveals nobody).
 * 2. Complementary suppression: while the hidden group has exactly one figure, or the people behind
 *    the group (`groupC`, which knows how the figures combine) are fewer than k, the visible
 *    non-empty figure with the fewest contributors is hidden too. So the folded group is shown only
 *    as one figure that covers at least two figures and at least k contributors, and
 *    `total - visible figures` (which equals it) can never single out a figure below k.
 * 3. If no such group can be formed, the folded figure and the total are withheld (null).
 */
export type Suppressed = { shown: Array<number | null>; folded: number | null; foldedCount: number; total: number | null };

export function suppress(values: number[], contributors: number[], k: number, groupC: (hidden: boolean[]) => number): Suppressed {
  const total = sum(values);
  if (k <= 0) return { shown: values.slice(), folded: null, foldedCount: 0, total };
  const empty = values.map((v, i) => v === 0 && (contributors[i] ?? 0) === 0);
  const hidden = values.map((_, i) => !empty[i] && (contributors[i] ?? 0) < k);
  const count = () => hidden.filter(Boolean).length;
  while (count() > 0 && (count() === 1 || groupC(hidden) < k)) {
    let pick = -1;
    for (let i = 0; i < values.length; i++) {
      if (hidden[i] || empty[i]) continue;
      if (pick < 0 || contributors[i]! < contributors[pick]! || (contributors[i] === contributors[pick] && values[i]! < values[pick]!)) pick = i;
    }
    if (pick < 0) break;
    hidden[pick] = true;
  }
  const n = count();
  const shown = values.map((v, i) => (hidden[i] ? null : v));
  if (!n) return { shown, folded: null, foldedCount: 0, total };
  const groupOk = n >= 2 && groupC(hidden) >= k;
  const folded = sum(values.filter((_, i) => hidden[i]));
  return { shown, folded: groupOk ? folded : null, foldedCount: n, total: groupOk ? total : null };
}

/** A single published figure (no breakdown, not part of a published sum): hidden below k contributors. */
export function suppressOne(value: number | null, contributors: number, k: number): number | null {
  if (value === null || k <= 0) return value;
  if (value === 0 && contributors === 0) return 0;
  return contributors < k ? null : value;
}
