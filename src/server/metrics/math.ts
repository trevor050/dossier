import { dayKey, dayStart, hourKey, localTimeOf } from '../analytics/range.js';
import { divRound, maxMicro, sumMicro, type Micro } from './decimal.js';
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
 *
 * Values are exact micro-units (decimal.ts); averages round half away from zero to a micro-unit.
 */

export const DAY_MS = 86_400_000;
const MINUTE = 60_000;

/** Local wall-clock reading of `t` in `tz`, written as a UTC instant. */
const wall = (t: number, tz: string) => Date.parse(`${dayKey(t, tz)}T${localTimeOf(new Date(t), tz)}Z`);

/**
 * First whole minute in `(lo, hi]` (minutes) for which `inside` holds, given that it fails at `lo`
 * and holds from the answer up to `hi`.
 */
function firstInside(lo: number, hi: number, inside: (t: number) => boolean): number {
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (inside(mid * MINUTE)) hi = mid;
    else lo = mid;
  }
  return hi * MINUTE;
}

/**
 * The bucket of instant `at`: the first instant of the local hour or day containing it, in time
 * zone `tz`. Exact across offset changes:
 *   - a day that begins with a skipped midnight (America/Havana) starts at 01:00 local;
 *   - an hour cut short or lengthened by a 30-minute change (Australia/Lord_Howe) starts at the change;
 *   - a repeated hour (fall back) is two buckets, one per UTC offset.
 */
export function truncate(at: number, grain: MetricGrain, tz: string): number {
  if (grain === 'day') {
    const key = dayKey(at, tz);
    const c = dayStart(key, tz).getTime();
    if (c <= at && dayKey(c, tz) === key && dayKey(c - 1, tz) !== key) return c;
    // dayStart's estimate missed (an offset change at midnight): search the minutes before `at`.
    return firstInside(Math.floor((at - 50 * 3_600_000) / MINUTE), Math.floor(at / MINUTE), (t) => dayKey(t, tz) >= key);
  }
  const key = hourKey(at, tz);
  const offset = wall(at, tz) - at;
  const inside = (t: number) => hourKey(t, tz) === key && wall(t, tz) - t === offset;
  // Local wall-clock time minus the part past the hour is the hour's start, unless the offset changed inside the hour.
  const c = at - (wall(at, tz) - Date.parse(`${key}:00:00Z`));
  if (inside(c)) return c;
  return firstInside(Math.floor(c / MINUTE), Math.floor(at / MINUTE), inside);
}

/** Display bucket key of a grain bucket: `YYYY-MM-DD` or `YYYY-MM-DDTHH`, local to `tz`. */
export function displayKey(bucket: number, hourly: boolean, tz: string): string {
  return hourly ? hourKey(bucket, tz) : dayKey(bucket, tz);
}

/**
 * One row from storage: a grain bucket, the value of the `by` dimension ('' without `by`), the
 * cells' sum (micro-units) and their contributors (0 when the metric has no k).
 */
export type Cell = { bucket: number; v: string; value: Micro; c?: number };

export type Fold = {
  /** Per value (`''` = all values together): one number per display key, null without data. */
  series: Map<string, Array<Micro | null>>;
  /** Per value: contributors behind each display bucket's figure. */
  seriesC: Map<string, number[]>;
  /** Per value: the range figure (see step 3). Null when the range has no data. */
  range: Map<string, Micro | null>;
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

const sumN = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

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
  const byValue = new Map<string, Map<number, { x: Micro; c: number }>>();
  const grainSet = new Set<number>();
  for (const c of cells) {
    if (!index.has(keyOf(c.bucket))) continue;
    // Any stored point makes its grain bucket one with data (absent cells are 0 there).
    grainSet.add(c.bucket);
    if (!wanted.has(c.v)) continue;
    const m = byValue.get(c.v) ?? new Map<number, { x: Micro; c: number }>();
    const e = m.get(c.bucket) ?? { x: 0n, c: 0 };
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
  const at = (v: string, g: number) => byValue.get(v)?.get(g)?.x ?? 0n;
  const cAt = (v: string, g: number) => byValue.get(v)?.get(g)?.c ?? 0;
  const groupC = (vs: readonly string[], gs: readonly number[]) => combineC(gs.map((g) => sumN(vs.map((v) => cAt(v, g)))));
  const reduce = (xs: Micro[]): Micro => (a === 'avg' ? divRound(sumMicro(xs), xs.length) : a === 'max' ? maxMicro(xs) : a === 'last' ? xs[xs.length - 1]! : sumMicro(xs));

  const present = keys.map((_, i) => i).filter((i) => grainsByKey[i]!.length > 0);
  const lastPresent = present.length ? present[present.length - 1]! : -1;
  let rangeGrains: number[] | null;
  if (gauge) rangeGrains = a === 'last' ? grains.slice(-1) : grains;
  else if (a === 'last') rangeGrains = lastPresent >= 0 ? keyGrains[lastPresent]! : [];
  else if (a === 'max') rangeGrains = null;
  else rangeGrains = grains;

  const series = new Map<string, Array<Micro | null>>();
  const seriesC = new Map<string, number[]>();
  const range = new Map<string, Micro | null>();
  const rangeC = new Map<string, number>();
  for (const v of values) {
    const row = keys.map((_, i): Micro | null => {
      const gs = grainsByKey[i]!;
      if (!gs.length) return null;
      const xs = gs.map((g) => at(v, g));
      return gauge ? (a === 'avg' ? divRound(sumMicro(xs), xs.length) : a === 'max' ? maxMicro(xs) : xs[xs.length - 1]!) : sumMicro(xs);
    });
    series.set(v, row);
    seriesC.set(v, keyGrains.map((gs) => groupC([v], gs)));
    if (!present.length) {
      range.set(v, null);
      rangeC.set(v, 0);
      continue;
    }
    if (gauge) {
      range.set(v, reduce(grains.map((g) => at(v, g))));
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
 * 1. Every figure with fewer than k contributors is hidden, and so is every figure the caller
 *    already had to hide (`pre`: hidden elsewhere in the same response). An empty figure (0 with 0
 *    contributors) stays: it reveals nobody.
 * 2. Complementary suppression: while the hidden group has exactly one figure, or the people behind
 *    the group (`groupC`, which knows how the figures combine) are fewer than k, the visible
 *    non-empty figure with the fewest contributors is hidden too. So the folded group is shown only
 *    as one figure that covers at least two figures and at least k contributors, and
 *    `total - visible figures` (which equals it) can never single out a figure below k.
 * 3. If no such group can be formed, the folded figure and the total are withheld (null).
 */
export type Suppressed = { shown: Array<Micro | null>; folded: Micro | null; foldedCount: number; total: Micro | null };

export function suppress(values: Micro[], contributors: number[], k: number, groupC: (hidden: boolean[]) => number, pre?: readonly boolean[]): Suppressed {
  const total = sumMicro(values);
  if (k <= 0) return { shown: values.slice(), folded: null, foldedCount: 0, total };
  const empty = values.map((v, i) => v === 0n && (contributors[i] ?? 0) === 0 && !pre?.[i]);
  const hidden = values.map((_, i) => !empty[i] && ((contributors[i] ?? 0) < k || !!pre?.[i]));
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
  const folded = sumMicro(values.filter((_, i) => hidden[i]));
  return { shown, folded: groupOk ? folded : null, foldedCount: n, total: groupOk ? total : null };
}

/** A single published figure (no breakdown, not part of a published sum): hidden below k contributors. */
export function suppressOne(value: Micro | null, contributors: number, k: number): Micro | null {
  if (value === null || k <= 0) return value;
  if (value === 0n && contributors === 0) return 0n;
  return contributors < k ? null : value;
}
