/**
 * Date ranges in the site's time zone. "7 days" is today plus the six days before it,
 * starting at local midnight; the comparison period is the same length right before it.
 */

export type RangeKey = 'today' | '7d' | '30d' | '90d' | 'all';
export const RANGE_KEYS: RangeKey[] = ['today', '7d', '30d', '90d', 'all'];

export type Window = {
  range: RangeKey;
  tz: string;
  from: Date;
  to: Date;
  /** The prior period of the same length, or null when it starts before the first data (or for "all"). */
  prev: { from: Date; to: Date } | null;
  /** True for "today": trends are hourly. */
  hourly: boolean;
};

const DAY_MS = 86_400_000;
const offsetFormats = new Map<string, Intl.DateTimeFormat>();
const MAX_OFFSET_FORMATS = 128;

export function parseRange(v: string | null | undefined, days?: number | null): RangeKey {
  if (v && (RANGE_KEYS as string[]).includes(v)) return v as RangeKey;
  if (days != null && Number.isFinite(days)) {
    if (days <= 1) return 'today';
    if (days <= 7) return '7d';
    if (days <= 30) return '30d';
    if (days <= 90) return '90d';
    return 'all';
  }
  return '30d';
}

function offsetFormat(tz: string): Intl.DateTimeFormat {
  const cached = offsetFormats.get(tz);
  if (cached) return cached;
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  if (offsetFormats.size >= MAX_OFFSET_FORMATS) {
    offsetFormats.delete(offsetFormats.keys().next().value!);
  }
  offsetFormats.set(tz, format);
  return format;
}

/** The UTC offset (ms) of `tz` at instant `at`. */
function offsetAt(at: number, tz: string): number {
  const parts = Object.fromEntries(offsetFormat(tz).formatToParts(at).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** Local calendar day (YYYY-MM-DD) of an instant. */
export function dayKey(at: Date | number, tz: string): string {
  const t = typeof at === 'number' ? at : at.getTime();
  return new Date(t + offsetAt(t, tz)).toISOString().slice(0, 10);
}

/** Local hour bucket (YYYY-MM-DDTHH) of an instant. */
export function hourKey(at: Date | number, tz: string): string {
  const t = typeof at === 'number' ? at : at.getTime();
  return new Date(t + offsetAt(t, tz)).toISOString().slice(0, 13);
}

/** The instant of local midnight starting the day `key` (YYYY-MM-DD). */
export function dayStart(key: string, tz: string): Date {
  const guess = Date.parse(`${key}T00:00:00Z`);
  // Two passes settle DST transitions.
  let t = guess - offsetAt(guess, tz);
  t = guess - offsetAt(t, tz);
  return new Date(t);
}

/** Local time of day (HH:MM:SS.mmm) of an instant. */
export function localTimeOf(at: Date, tz: string): string {
  const t = at.getTime();
  return new Date(t + offsetAt(t, tz)).toISOString().slice(11, 23);
}

/**
 * The instant a local date and time happen in `tz`. A time that does not exist (skipped by
 * a spring-forward change) resolves with the offset in force before the change, so it lands
 * just after the gap; a repeated time (fall back) resolves to its first occurrence.
 */
export function wallClock(key: string, time: string, tz: string): Date {
  const guess = Date.parse(`${key}T${time}Z`);
  const a = guess - offsetAt(guess - DAY_MS / 2, tz);
  const b = guess - offsetAt(a, tz);
  // When the two disagree the time is skipped or repeated; take the earlier instant that maps back, else the first guess.
  const back = (t: number) => new Date(t + offsetAt(t, tz)).toISOString().slice(0, 23) === `${key}T${time}`;
  if (back(Math.min(a, b))) return new Date(Math.min(a, b));
  if (back(Math.max(a, b))) return new Date(Math.max(a, b));
  return new Date(a);
}

export function addDays(key: string, n: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function validTimezone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  try {
    offsetFormat(tz);
    return tz;
  } catch {
    return 'UTC';
  }
}

export function resolveWindow(range: RangeKey, tzIn: string | null | undefined, now: Date, firstData: Date | null): Window {
  const tz = validTimezone(tzIn);
  const today = dayKey(now, tz);
  if (range === 'all') {
    const from = firstData ? dayStart(dayKey(firstData, tz), tz) : new Date(now.getTime() - 3650 * DAY_MS);
    return { range, tz, from, to: now, prev: null, hourly: false };
  }
  const n = range === 'today' ? 1 : range === '7d' ? 7 : range === '30d' ? 30 : 90;
  const from = dayStart(addDays(today, -(n - 1)), tz);
  const prevFrom = dayStart(addDays(today, -(2 * n - 1)), tz);
  // The prior period ends at the same local wall-clock time on its last day as now does today,
  // so a DST change between the two does not shift the cutoff by an hour.
  const prevTo = wallClock(addDays(today, -n), localTimeOf(now, tz), tz);
  // Data that starts during the first day of the prior period still makes a fair comparison.
  const prev = firstData && firstData.getTime() < prevFrom.getTime() + DAY_MS ? { from: prevFrom, to: prevTo } : null;
  return { range, tz, from, to: now, prev, hourly: range === 'today' };
}

/** Every day key in the window (or hour key for hourly windows), in order. */
export function buckets(w: Window): string[] {
  const out: string[] = [];
  if (w.hourly) {
    for (let t = w.from.getTime(); t <= w.to.getTime(); t += 3_600_000) out.push(hourKey(t, w.tz));
    // After a fractional-hour DST change, the UTC steps can end before the final local hour.
    if (out.length) out.push(hourKey(w.to, w.tz));
    return [...new Set(out)];
  }
  const last = dayKey(w.to, w.tz);
  for (let k = dayKey(w.from, w.tz); k <= last && out.length < 4000; k = addDays(k, 1)) out.push(k);
  return out;
}
