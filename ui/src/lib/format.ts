const DAY = 86_400_000;

export const now = () => Date.now();

export function ago(iso: string | null | undefined, ref = now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.round((ref - t) / 1000);
  if (s < -60) return until(iso, ref);
  if (s < 0) return 'just now';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  const d = Math.floor(s / 86_400);
  if (d === 1) return 'yesterday';
  if (d < 7) return `${d}d ago`;
  return day(iso);
}

export function until(iso: string, ref = now()): string {
  const a = new Date(ref);
  a.setHours(0, 0, 0, 0);
  const b = new Date(iso);
  b.setHours(0, 0, 0, 0);
  const d = Math.round((b.getTime() - a.getTime()) / DAY);
  if (d <= 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d < 7) return `in ${d} days`;
  return day(iso);
}

export function day(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

export function dayTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return `${day(iso)}, ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}

export function weekday(t: number): string {
  return new Date(t).toLocaleDateString('en-US', { weekday: 'long' });
}

export function secs(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  if (n < 1) return '<1s';
  if (n < 60) return `${Math.round(n)}s`;
  const m = Math.floor(n / 60);
  const r = Math.round(n % 60);
  return m < 60 ? (r ? `${m}m ${r}s` : `${m}m`) : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const pct = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '–' : `${Math.round(x * 100)}%`);
export const int = (n: number) => n.toLocaleString('en-US');
export const plural = (n: number, one: string, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;

/** Business days after `t` (Mon to Fri). */
export function addBusinessDays(t: number, n: number): number {
  const d = new Date(t);
  let left = n;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return d.getTime();
}

export function slug(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .replace(/\b(the|of|inc|llc|co)\b/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-|-$/g, '');
}

export const firstName = (name: string | null | undefined) => (name ?? '').trim().split(/\s+/)[0] || '';

/** "attio:wave_1_outreach_dec_2026" -> "Wave 1 outreach Dec 2026". */
export function waveLabel(manifest: string): string {
  const raw = manifest.replace(/^[a-z]+:/, '').replace(/\.csv$/i, '');
  const s = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const out = s.replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, (m) => m[0]!.toUpperCase() + m.slice(1).toLowerCase());
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** Pretty page label from a path. */
export function pageLabel(path: string): string {
  if (path === '/') return 'Home';
  const last = path.replace(/\/$/, '').split('/').pop() ?? path;
  return last.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}
