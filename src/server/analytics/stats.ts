/** Small statistics helpers shared by the analytics views. */

export function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  // Nearest-rank, as web-vitals tooling reports p75.
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
  return s[i]!;
}

export const median = (values: number[]) => quantile(values, 0.5);

export function ratio(a: number, b: number | null | undefined): number | null {
  return b ? a / b : null;
}

export function countBy<T>(items: Iterable<T>, key: (t: T) => string | null | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const it of items) {
    const k = key(it);
    if (k != null) out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

export function groupBy<T>(items: Iterable<T>, key: (t: T) => string | null | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    if (k == null) continue;
    const list = out.get(k);
    if (list) list.push(it);
    else out.set(k, [it]);
  }
  return out;
}

export function top<T>(list: T[], by: (t: T) => number, limit: number): T[] {
  return [...list].sort((a, b) => by(b) - by(a)).slice(0, limit);
}

/** Web Vitals thresholds (good, poor) as published by web.dev. CLS is unitless, the rest ms. */
export const VITALS = {
  LCP: [2500, 4000],
  INP: [200, 500],
  CLS: [0.1, 0.25],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
} as const;
export type VitalName = keyof typeof VITALS;
export const VITAL_NAMES = Object.keys(VITALS) as VitalName[];

export function rating(metric: VitalName, v: number | null): 'good' | 'needs-improvement' | 'poor' | null {
  if (v == null) return null;
  const [good, poor] = VITALS[metric];
  return v <= good ? 'good' : v <= poor ? 'needs-improvement' : 'poor';
}
