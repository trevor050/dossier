import { useId, useMemo, useState } from 'react';
import { day, plural } from '../lib/format';

type Point = { key: string; value: number; sub?: number };
type Marker = { key: string; label: string; selected?: boolean };

/**
 * One series of daily counts. Small numbers read best as bars with a direct value on hover,
 * a single max gridline, and send days marked on the axis so visits line up with outreach.
 */
export function DailyBars({ data, markers = [], unit = 'visit', subUnit, height = 132, title }: { data: Point[]; markers?: Marker[]; unit?: string; subUnit?: string; height?: number; title: string }) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  const max = useMemo(() => Math.max(1, ...data.map((d) => d.value)), [data]);
  const nice = niceMax(max);
  const n = data.length;
  const W = 100;
  const gap = n > 60 ? 0.15 : 0.6;
  const bw = Math.max(0.4, W / n - gap);
  const H = height;
  const plotH = H - 22;
  const markSet = new Map(markers.map((m) => [m.key, m.label]));
  const h = hover != null ? data[hover] : null;
  const ticks = n > 1 ? [0, Math.floor((n - 1) / 2), n - 1] : [0];

  return (
    <figure className="m-0" aria-labelledby={`${id}-t`}>
      <figcaption id={`${id}-t`} className="sr-only">
        {title}
      </figcaption>
      <div className="relative" style={{ height: H }}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full overflow-visible"
          onPointerLeave={() => setHover(null)}
          role="img"
          aria-label={`${title}. Highest day: ${plural(max, unit)}.`}
        >
          <line x1={0} x2={W} y1={plotH} y2={plotH} stroke="var(--color-rule-2)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          <line x1={0} x2={W} y1={plotH * (1 - max / nice)} y2={plotH * (1 - max / nice)} stroke="var(--color-rule)" strokeDasharray="2 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          {data.map((d, i) => {
            const x = (i * W) / n + gap / 2;
            const bh = d.value ? Math.max(2, (d.value / nice) * plotH) : 0;
            const sh = d.sub ? Math.max(2, (d.sub / nice) * plotH) : 0;
            const marked = markSet.has(d.key);
            const selected = markers.some((m) => m.key === d.key && m.selected);
            return (
              <g key={d.key}>
                {marked && <line x1={x + bw / 2} x2={x + bw / 2} y1={0} y2={plotH} stroke={selected ? 'var(--color-ink)' : 'var(--color-ink-2)'} strokeWidth={selected ? 2 : 1} strokeDasharray={selected ? undefined : '3 3'} strokeOpacity={selected || !markers.some((m) => m.selected) ? 0.8 : 0.35} vectorEffect="non-scaling-stroke" />}
                <rect x={x} y={plotH - bh} width={bw} height={bh} rx={Math.min(bw / 2, 0.8)} fill={hover === i ? 'var(--color-accent-2)' : 'var(--color-bar)'} />
                {sh > 0 && <rect x={x} y={plotH - sh} width={bw} height={sh} fill="var(--color-viz-conv)" stroke="var(--color-paper)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
                <rect
                  x={(i * W) / n}
                  y={0}
                  width={W / n}
                  height={H}
                  fill="transparent"
                  tabIndex={0}
                  role="img"
                  aria-label={`${day(d.key + 'T12:00:00')}: ${plural(d.value, unit)}${subUnit && d.sub ? `, ${plural(d.sub, subUnit)}` : ''}${marked ? `, ${markSet.get(d.key)}` : ''}`}
                  className="outline-none focus-visible:fill-[var(--color-accent-wash)]"
                  onPointerEnter={() => setHover(i)}
                  onPointerDown={() => setHover(i)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                />
              </g>
            );
          })}
        </svg>
        <span className="num pointer-events-none absolute top-0 left-0 text-xs text-muted" style={{ top: `${Math.max(0, plotH * (1 - max / nice) - 16)}px` }}>
          {max}
        </span>
        <div className="pointer-events-none absolute right-0 bottom-0 left-0 flex justify-between text-xs text-muted">
          {ticks.map((i) => (
            <span key={i} className="num">
              {data[i] ? day(data[i]!.key + 'T12:00:00') : ''}
            </span>
          ))}
        </div>
        {h && hover != null && (
          <div
            className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-[var(--radius-input)] border border-rule bg-cotton px-2.5 py-1.5 text-xs whitespace-nowrap shadow-[var(--shadow-pop)]"
            style={{ left: `clamp(60px, ${((hover + 0.5) / n) * 100}%, calc(100% - 60px))` }}
          >
            <div className="font-medium">{day(h.key + 'T12:00:00')}</div>
            <div className="text-muted">
              {plural(h.value, unit)}
              {subUnit && h.sub ? `, ${plural(h.sub, subUnit)}` : ''}
            </div>
            {markSet.get(h.key) && <div className="text-accent-2">{markSet.get(h.key)}</div>}
          </div>
        )}
      </div>
    </figure>
  );
}

function niceMax(v: number) {
  if (v <= 5) return 5;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return (m <= 1.2 ? 1.2 : m <= 1.5 ? 1.5 : m <= 2 ? 2 : m <= 3 ? 3 : m <= 5 ? 5 : 10) * p * 1.05;
}
