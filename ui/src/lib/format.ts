const DAY = 86_400_000;

export const now = () => Date.now();

/** All day math in the site's timezone, not the viewer's (site setting `timezone`). */
export let TZ: string = import.meta.env.VITE_TZ || 'UTC';

export function configureTimezone(tz:string) { try { new Intl.DateTimeFormat('en-US',{timeZone:tz}); TZ=tz; } catch { /* invalid server setting */ } }

const ymd = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });
/** Calendar day number in the site timezone. */
const dayNum = (t: number) => Math.round(Date.parse(ymd(t)) / DAY);

export function ago(iso: string | null | undefined, ref = now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.round((ref - t) / 1000);
  if (s < -60) return until(iso, ref);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  const d = dayNum(ref) - dayNum(t);
  if (d <= 0) return `${Math.floor(s / 3600)}h ago`;
  if (d === 1) return 'yesterday';
  if (d < 7) return `${d}d ago`;
  return day(iso);
}

export function until(iso: string, ref = now()): string {
  const d = dayNum(Date.parse(iso)) - dayNum(ref);
  if (d <= 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d < 7) return `in ${d} days`;
  return day(iso);
}

export function day(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  const sameYear = ymd(t).slice(0, 4) === ymd(Date.now()).slice(0, 4);
  return new Date(t).toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

export function dayTime(iso: string | null | undefined): string {
  if (!iso) return '';
  return `${day(iso)}, ${new Date(iso).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' })}`;
}

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
}

export function weekday(t: number): string {
  return new Date(t).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long' });
}

/** Repairs click labels recorded before the tracker separated block text ("Our teamThe people" -> "Our team The people"). */
export function cleanLabel(s: string): string {
  return s.replace(/(\b[a-z]{2,})([A-Z][a-z])/g, '$1 $2').replace(/\s+/g, ' ').trim();
}

/** "Email: abc1234" -> the link's label when Dossier knows the code, else "Email link (unknown code abc1234)". */
export function sourceLabel(label: string, codes: Map<string, string>): string {
  const m = label.match(/^(Email|Link|Campaign): ([A-Za-z0-9_-]{4,24})$/);
  if (!m) return label;
  const known = codes.get(m[2]!.toLowerCase());
  return known ? `${m[1] === 'Email' ? 'Email link' : 'Link'}: ${known}` : `${m[1] === 'Email' ? 'Email link' : 'Link'} (unknown code ${m[2]})`;
}

export function secs(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1) return '<1s';
  if (n < 60) return `${Math.round(n)}s`;
  const m = Math.floor(n / 60);
  const r = Math.round(n % 60);
  return m < 60 ? (r ? `${m}m ${r}s` : `${m}m`) : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const pct = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '' : `${Math.round(x * 100)}%`);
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
  return last.split(/%23/i).map(part => part.replace(/[-_]+/g, ' ').replace(/^\w/, c => c.toUpperCase())).join(' › ');
}

/** The next calendar midnight in the site timezone, including DST transitions. */
export function tomorrow():number {
  const key=ymd(Date.now());
  const next=new Date(Date.parse(key+'T00:00:00Z')+DAY).toISOString().slice(0,10);
  const guess=Date.parse(next+'T00:00:00Z');
  const offset=(at:number)=>{
    const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:TZ,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(at).map((x)=>[x.type,x.value]));
    return Date.UTC(+p.year!,+p.month!-1,+p.day!,+p.hour!,+p.minute!,+p.second!)-Math.floor(at/1000)*1000;
  };
  let at=guess-offset(guess);at=guess-offset(at);return at;
}
