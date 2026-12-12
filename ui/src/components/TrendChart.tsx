import { useId, useMemo, useState } from 'react';
import { day, plural } from '../lib/format';

type Series = { hourly: boolean; keys: string[]; visits: Array<number | null>; conversions: Array<number | null>; prev: number[] | null };

/** "2026-12-12T14" -> "2 PM"; "2026-12-12" -> "Dec 12". Keys are already local to the site's time zone. */
function bucketLabel(key: string, hourly: boolean) {
  if (!hourly) return day(key + 'T12:00:00');
  const h = Number(key.slice(11, 13));
  return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * Visits per bucket against the previous period. Bars are this period (conversions stacked in the
 * accent), the dashed step line is the previous period, so "ahead of yesterday" reads at a glance.
 */
export function TrendChart({ series, prevLabel, height = 120 }: { series: Series; prevLabel: string; height?: number }) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  const { keys, visits, conversions, prev, hourly } = series;
  const n = keys.length;
  const max = useMemo(() => Math.max(1, ...visits.map((v) => v ?? 0), ...(prev ?? [])), [visits, prev]);
  const nice = niceMax(max);
  const W = 100;
  const H = height;
  const plotH = H - 22;
  const gap = n > 60 ? 0.15 : 0.5;
  const bw = Math.max(0.4, W / n - gap);
  const y = (v: number) => plotH - (v / nice) * plotH;
  const step = prev
    ? prev.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * W) / n},${y(v)} L${((i + 1) * W) / n},${y(v)}`).join(' ')
    : null;
  const ticks = hourly ? [0, 6, 12, 18, n - 1].filter((i) => i < n) : n > 1 ? [0, Math.floor((n - 1) / 2), n - 1] : [0];
  const total = visits.reduce<number>((a, v) => a + (v ?? 0), 0);
  const h = hover != null ? hover : null;

  return (
    <figure className="m-0" aria-labelledby={`${id}-t`}>
      <figcaption id={`${id}-t`} className="sr-only">
        {hourly ? 'Visits per hour' : 'Visits per day'}, compared with {prevLabel}
      </figcaption>
      <div className="relative" style={{ height: H }}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" onPointerLeave={() => setHover(null)} role="img" aria-label={`${plural(total, 'visit')} this period`}>
          <line x1={0} x2={W} y1={plotH} y2={plotH} stroke="var(--color-rule-2)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          <line x1={0} x2={W} y1={y(max)} y2={y(max)} stroke="var(--color-rule)" strokeDasharray="2 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          {visits.map((v, i) => {
            const x = (i * W) / n + gap / 2;
            if (v == null) return null;
            const bh = v ? Math.max(2, (v / nice) * plotH) : 0;
            const c = conversions[i] ?? 0;
            const ch = c ? Math.max(2, (Math.min(c, v) / nice) * plotH) : 0;
            return (
              <g key={keys[i]}>
                <rect x={x} y={plotH - bh} width={bw} height={bh} rx={Math.min(bw / 2, 0.8)} fill={hover === i ? 'var(--color-accent-2)' : 'var(--color-bar)'} />
                {ch > 0 && <rect x={x} y={plotH - ch} width={bw} height={ch} fill="var(--color-viz-conv)" stroke="var(--color-paper)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
              </g>
            );
          })}
          {step && <path d={step} fill="none" stroke="var(--color-ink-2)" strokeOpacity={0.55} strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />}
          {keys.map((k, i) => (
            <rect
              key={k}
              x={(i * W) / n}
              y={0}
              width={W / n}
              height={H}
              fill="transparent"
              tabIndex={0}
              role="img"
              aria-label={`${bucketLabel(k, hourly)}: ${visits[i] == null ? 'not yet' : plural(visits[i]!, 'visit')}${prev ? `, ${prevLabel} ${prev[i] ?? 0}` : ''}`}
              className="outline-none focus-visible:fill-[var(--color-accent-wash)]"
              onPointerEnter={() => setHover(i)}
              onPointerDown={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            />
          ))}
        </svg>
        <span className="num pointer-events-none absolute left-0 text-xs text-muted" style={{ top: `${Math.max(0, y(max) - 16)}px` }}>
          {max}
        </span>
        <div className="pointer-events-none absolute right-0 bottom-0 left-0 text-xs text-muted">
          {ticks.map((i) => (
            <span key={i} className="num absolute whitespace-nowrap -translate-x-1/2 first:translate-x-0 last:-translate-x-full" style={{ left: `${((i + (i === 0 ? 0 : i === n - 1 ? 1 : 0.5)) / n) * 100}%` }}>
              {keys[i] ? bucketLabel(keys[i]!, hourly) : ''}
            </span>
          ))}
        </div>
        {h != null && keys[h] && (
          <div
            className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-[var(--radius-input)] border border-rule bg-cotton px-2.5 py-1.5 text-xs whitespace-nowrap shadow-[var(--shadow-pop)]"
            style={{ left: `clamp(70px, ${((h + 0.5) / n) * 100}%, calc(100% - 70px))` }}
          >
            <div className="font-medium">{bucketLabel(keys[h]!, hourly)}</div>
            <div className="text-muted">
              {visits[h] == null ? 'Not yet' : plural(visits[h]!, 'visit')}
              {conversions[h] ? `, ${plural(conversions[h]!, 'conversion')}` : ''}
            </div>
            {prev && <div className="text-muted">{prevLabel}: {plural(prev[h] ?? 0, 'visit')}</div>}
          </div>
        )}
      </div>
      {prev && (
        <div className="mt-3 flex items-center gap-4 text-xs text-muted">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-[2px] bg-[var(--color-bar)]" aria-hidden />
            {hourly ? 'Today' : 'This period'}
          </span>
          <span className="flex items-center gap-1.5">
            <svg width="16" height="4" aria-hidden>
              <line x1="0" x2="16" y1="2" y2="2" stroke="var(--color-ink-2)" strokeOpacity={0.55} strokeWidth={1.5} strokeDasharray="4 3" />
            </svg>
            {prevLabel[0]!.toUpperCase() + prevLabel.slice(1)}
          </span>
        </div>
      )}
    </figure>
  );
}

function niceMax(v: number) {
  if (v <= 5) return Math.max(2, v) * 1.15;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return (m <= 1.2 ? 1.2 : m <= 1.5 ? 1.5 : m <= 2 ? 2 : m <= 3 ? 3 : m <= 5 ? 5 : 10) * p * 1.05;
}
