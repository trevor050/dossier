import { useId, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, ChevronRight } from 'lucide-react';
import type { Metric, Pulse } from '../lib/pulse';
import { clockHour, localLabel, useDrilldown, weekdays } from '../lib/pulse';
import { int, plural, secs } from '../lib/format';
import type { Range } from '../lib/types';

const metrics: Array<[Metric, string, string]> = [
  ['views', 'Page views', 'Page loads and in-app navigations.'],
  ['visits', 'Visits', 'Sessions, grouped by their start time.'],
  [
    'people',
    'People',
    'Distinct visitor IDs. Anonymous IDs rotate daily, so a person can count more than once.',
  ],
  ['engaged', 'Engaged', 'Visits with at least 10 seconds of attention or two page views.'],
  ['conversions', 'Converted', 'Visits with a goal, email or phone link click. Each visit counts once.'],
];

function Change({ value, previous }: { value: number; previous: number }) {
  const change = value - previous;
  if (!previous && !value) return null;
  const Icon = change < 0 ? ArrowDownRight : ArrowUpRight;
  return (
    <span
      className="delta"
      data-direction={Math.sign(change)}
      title={int(previous) + ' in the previous period'}
    >
      {change !== 0 && <Icon size={12} aria-hidden />}
      {previous ? Math.round((Math.abs(change) * 100) / previous) + '%' : '+' + int(value)}
    </span>
  );
}

function ceiling(n: number) {
  const unit = Math.pow(10, Math.floor(Math.log10(Math.max(1, n / 3))));
  return n <= 4 ? Math.max(2, n) : Math.ceil(n / (unit * 3)) * unit * 3;
}

export function ActivityChart({ data, range }: { data: Pulse; range: Range }) {
  const visitsUrl = useDrilldown();
  const [metric, select] = useState<Metric>('views');
  const [hover, setHover] = useState<number | null>(null);
  const [compare, setCompare] = useState(true);
  const [bar, setBar] = useState(false);
  const id = useId();
  const title = metrics.find((m) => m[0] === metric)!;
  // Omit the period before installation instead of drawing a long false zero.
  const rows = data.series.filter((b) => b.visits != null);
  const n = rows.length;
  const prior = compare && !!data.previous;
  const max = ceiling(
    Math.max(1, ...rows.map((b) => Math.max(b[metric] ?? 0, prior ? (b.previous?.[metric] ?? 0) : 0))),
  );
  const width = 1000,
    height = 178,
    step = width / Math.max(1, n);
  const x = (i: number) => (i + 0.5) * step;
  const y = (value: number) => height - (value / max) * height;
  const points = rows.map((b, i) => x(i) + ',' + y(b[metric] ?? 0));
  const area =
    n > 1 ? 'M' + x(0) + ',' + height + ' L' + points.join(' L') + ' L' + x(n - 1) + ',' + height + ' Z' : '';
  const ticks = Array.from({ length: Math.min(6, n) }, (_, i) =>
    Math.round((i * (n - 1)) / Math.max(1, Math.min(6, n) - 1)),
  );
  const at = hover == null ? undefined : rows[hover];
  const unit = data.hourly ? 'hour' : 'day';
  const selected = title[1].toLowerCase();
  const scale = max <= 4 ? max : 3;
  return (
    <section className="activity" aria-label="Activity over time">
      <div className="metrics">
        {metrics.map(([key, label, help]) => (
          <button
            type="button"
            key={key}
            aria-pressed={metric === key}
            onClick={() => select(key)}
            title={help}
          >
            <span className="metric-name">{label}</span>
            <span className="metric-number num">
              {int(data.current[key])}
              {data.previous && <Change value={data.current[key]} previous={data.previous[key]} />}
            </span>
          </button>
        ))}
      </div>
      <div className="chart-bar">
        <span className="flex items-center gap-2">
          <i className="sample-line" />
          {title[1]} by {unit}
        </span>
        {data.previous && (
          <button type="button" aria-pressed={compare} onClick={() => setCompare(!compare)} className="compare">
            <i className="sample-line dashed" />
            {data.hourly ? 'Yesterday' : 'Previous period'}
          </button>
        )}
        <button type="button" onClick={() => setBar(!bar)} className="ml-auto text-muted hover:text-ink">
          {bar ? 'Line chart' : 'Bar chart'}
        </button>
      </div>
      <figure className="plot" aria-label={title[1] + ' by ' + unit}>
        {Array.from({ length: scale + 1 }, (_, i) => (
          <div key={i} className="gridline" style={{ top: (i / scale) * 100 + '%' }}>
            <span className="num">{int(max - (max / scale) * i)}</span>
          </div>
        ))}
        <svg className="plot-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="var(--color-bar)" stopOpacity=".28" />
              <stop offset="100%" stopColor="var(--color-bar)" stopOpacity=".012" />
            </linearGradient>
          </defs>
          {prior && (
            <path
              d={rows
                .map((b, i) =>
                  b.previous ? (rows[i - 1]?.previous ? 'L' : 'M') + x(i) + ',' + y(b.previous[metric]) : '',
                )
                .join(' ')}
              fill="none"
              stroke="var(--color-faint)"
              strokeDasharray="4 5"
              vectorEffect="non-scaling-stroke"
              strokeWidth="1.5"
            />
          )}
          {bar || n === 1 ? (
            rows.map((b, i) => (
              <rect
                key={b.key}
                x={x(i) - Math.min(28, step * 0.37)}
                width={Math.min(56, step * 0.74)}
                y={y(b[metric] ?? 0)}
                height={height - y(b[metric] ?? 0)}
                fill="var(--color-bar)"
              />
            ))
          ) : (
            <>
              <path d={area} fill={`url(#${id})`} />
              <polyline
                points={points.join(' ')}
                stroke="var(--color-bar)"
                strokeWidth="2.4"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                fill="none"
              />
            </>
          )}
        </svg>
        {ticks.map((i, j) => (
          <span
            key={i}
            className="plot-tick num"
            data-mid={(j !== 0 && j !== Math.floor(ticks.length / 2) && j !== ticks.length - 1) || undefined}
            style={{
              left: x(i) / 10 + '%',
              transform: `translateX(-${n === 1 ? 50 : j === 0 ? 0 : j === ticks.length - 1 ? 100 : 50}%)`,
            }}
          >
            {localLabel(rows[i]!.key)}
          </span>
        ))}
        <div className="hit-range" onPointerLeave={() => setHover(null)}>
          {rows.map((b, i) => {
            const pos = (y(b[metric] ?? 0) / height) * 100 + '%';
            return (
              <a
                key={b.key}
                className="chart-hit"
                data-active={hover === i || undefined}
                href={visitsUrl(range, { bucket: b.key })}
                onPointerEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                aria-label={`${b.key}, ${b[metric]} ${selected}, see visits`}
                tabIndex={i === (hover ?? n - 1) ? 0 : -1}
                onKeyDown={(e) => {
                  const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                  if (move) {
                    e.preventDefault();
                    (e.currentTarget.parentElement?.children[i + move] as HTMLElement | undefined)?.focus();
                  }
                }}
              >
                {!bar && (n <= 14 || hover === i || i === n - 1) && (
                  <span className="chart-dot" style={{ top: pos }} />
                )}
              </a>
            );
          })}
        </div>
        {at && hover != null && (
          <div className="plot-tip" style={{ left: `clamp(81px, ${x(hover) / 10}%, calc(100% - 81px))` }}>
            <strong>
              {localLabel(at.key)} · {int(at[metric] ?? 0)} {selected}
            </strong>
            {prior && at.previous && <div>Previous {int(at.previous[metric])}</div>}
            <div className="flex items-center">
              See {plural(at.visits ?? 0, 'visit')} <ChevronRight size={12} />
            </div>
          </div>
        )}
      </figure>
      <div className="chart-note">
        <span>{title[2]}</span>
        <span>
          {data.current.seconds != null
            ? secs(data.current.seconds) + ' median attention'
            : 'Timing unavailable'}
        </span>
      </div>
    </section>
  );
}

export function VisitHours({ data, range }: { data: Pulse; range: Range }) {
  const visitsUrl = useDrilldown();
  const [point, inspect] = useState<[number, number] | null>(null);
  const peak = Math.max(1, ...data.hours.flat());
  const columns = data.hours.map((hours, i) => hours.map((count, h) => ({ count, i, h }))).flat();
  const peakHour = columns.find((c) => c.count === peak);
  const current = point ? { i: point[0], h: point[1], count: data.hours[point[0]]![point[1]]! } : peakHour;
  return (
    <section className="pulse-block">
      <h2>When people visit</h2>
      <p className="subline">
        {data.tz.replaceAll('_', ' ')} ·{' '}
        {current
          ? `${weekdays[current.i]} at ${clockHour(current.h)}, ${plural(current.count, 'visit')}`
          : 'Visit start times'}
      </p>
      <div className="heat-grid" onPointerLeave={() => inspect(null)}>
        {data.hours.map((hours, i) => (
          <div className="hour-row" key={i}>
            <span>{weekdays[i]}</span>
            {hours.map((v, h) => {
              const label = `${weekdays[i]} at ${clockHour(h)}, ${plural(v, 'visit')}`;
              const props = {
                title: label,
                'aria-label': label,
                onPointerEnter: () => inspect([i, h]),
                onFocus: () => inspect([i, h]),
                onBlur: () => inspect(null),
              };
              return v ? (
                <a
                  {...props}
                  key={h}
                  style={{
                    background: `color-mix(in srgb, var(--color-bar) ${22 + 78 * Math.sqrt(v / peak)}%, var(--color-paper))`,
                  }}
                  href={visitsUrl(range, { weekday: String(i), hour: String(h) })}
                />
              ) : (
                <i key={h} {...props} />
              );
            })}
          </div>
        ))}
        <div className="axis-hours">
          {[0, 6, 12, 18, 23].map((h) => (
            <span key={h}>{clockHour(h)}</span>
          ))}
        </div>
      </div>
    </section>
  );
}
