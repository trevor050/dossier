import { int, secs } from './format';
import type { Kpis } from './types';

export type Delta = { text: string; dir: 'up' | 'down' | 'flat' };

/** Change against the previous period: absolute, plus a percentage once the base is big enough to mean something. */
export function delta(k: Kpis, p: Kpis | null, field: 'visits' | 'people' | 'pageviews' | 'median_engaged' | 'conversions'): Delta | null {
  if (!p) return null;
  const cur = k[field];
  const prev = p[field];
  if (cur == null || prev == null) return null;
  const diff = cur - prev;
  if (diff === 0) return { text: 'No change', dir: 'flat' };
  const abs = Math.abs(diff);
  const amount = field === 'median_engaged' ? secs(abs) : int(abs);
  const sign = diff > 0 ? '+' : '−';
  const pct = prev >= 5 ? ` (${sign}${Math.round((abs / prev) * 100)}%)` : '';
  return { text: `${sign}${amount}${pct}`, dir: diff > 0 ? 'up' : 'down' };
}
