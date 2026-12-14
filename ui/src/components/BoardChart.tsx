import { useState } from 'react';
import { localLabel } from '../lib/pulse';
import { fmt, type Signal, type Thresholds, type Unit } from '../lib/boards';

export type ChartSeries = { id: string; label: string; color: string; values: Array<number | null>; hatch?: boolean };
/** A condition (stateful signal) drawn as a band from the bucket it opened in to the one it resolved in. */
export type ChartSpan = { id: number; from: number; to: number; open: boolean; severity: string; label: string };

type Props = {
  mode: 'line' | 'bar' | 'stacked';
  keys: string[];
  series: ChartSeries[];
  /** Previous period totals, aligned by position. */
  previous?: Array<number | null> | null;
  /** Totals per bucket (tooltip); defaults to the sum of the series. */
  totals?: Array<number | null>;
  thresholds?: Thresholds;
  unit: Unit;
  /** Signals per bucket key. */
  markers?: Map<string, Signal[]>;
  spans?: ChartSpan[];
  /** Buckets without any stored point: drawn as gaps and named "No data". */
  missing?: boolean[];
  label: string;
};

function ceiling(n: number) {
  if (n <= 0) return 1;
  const unit = Math.pow(10, Math.floor(Math.log10(n / 3)));
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  for (const s of steps) if (s * unit * 3 >= n) return s * unit * 3;
  return n;
}

const sum = (xs: Array<number | null>) => (xs.some((x) => x != null) ? xs.reduce<number>((a, x) => a + (x ?? 0), 0) : null);

/**
 * Time chart for board panels, on the same plot anatomy as the analytics activity chart (.plot,
 * gridlines, ticks, hover columns): lines or bars per bucket, an optional dashed previous period,
 * quiet threshold rules and signal markers along the baseline.
 */
export function BoardChart({ mode, keys, series, previous, totals, thresholds, unit, markers, spans, missing, label }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const n = keys.length;
  const stacked = mode === 'stacked';
  const tot = keys.map((_, i) => totals?.[i] ?? sum(series.map((s) => s.values[i] ?? null)));
  const peaks = keys.map((_, i) => (stacked ? (tot[i] ?? 0) : Math.max(0, ...series.map((s) => s.values[i] ?? 0))));
  const dataMax = Math.max(0, ...peaks, ...(previous ?? []).map((x) => x ?? 0));
  const limits = [thresholds?.warn, thresholds?.critical].filter((x): x is number => x != null && x > 0);
  // A threshold far above the data would flatten the chart; draw only those near the data.
  const shown = limits.filter((x) => x <= Math.max(dataMax * 2, 1));
  const max = ceiling(Math.max(dataMax, ...shown) * 1.04);
  const width = 1000;
  const height = 200;
  const step = width / Math.max(1, n);
  const x = (i: number) => (i + 0.5) * step;
  const y = (v: number) => height - (Math.max(0, v) / max) * height;
  const path = (values: Array<number | null>) =>
    values.map((v, i) => (v == null ? '' : (values[i - 1] == null ? 'M' : 'L') + x(i) + ',' + y(v))).join(' ');
  const ticks = Array.from({ length: Math.min(6, n) }, (_, i) => Math.round((i * (n - 1)) / Math.max(1, Math.min(6, n) - 1)));
  const scale = 3;
  const bars = mode !== 'line' || n === 1;
  const at = hover == null ? null : hover;
  return (
    <figure className="plot board-plot" aria-label={label}>
      {Array.from({ length: scale + 1 }, (_, i) => (
        <div key={i} className="gridline" style={{ top: (i / scale) * 100 + '%' }}>
          <span className="num">{fmt(max - (max / scale) * i, unit, true)}</span>
        </div>
      ))}
      {shown.map((v) => (
        <div
          key={v}
          className="threshold"
          data-level={v === thresholds?.critical ? 'critical' : 'warn'}
          style={{ top: (y(v) / height) * 100 + '%' }}
        >
          <span>{(v === thresholds?.critical ? 'Critical ' : 'Warn ') + fmt(v, unit, true)}</span>
        </div>
      ))}
      {missing?.some(Boolean) && (
        <div className="gaps" aria-hidden>
          {keys.map((k, i) => (missing[i] ? <i key={k} style={{ left: (i / n) * 100 + '%', width: 100 / n + '%' }} /> : null))}
        </div>
      )}
      {spans && spans.length > 0 && (
        <div className="spans" aria-hidden>
          {spans.map((s) => (
            <i
              key={s.id}
              data-severity={s.severity}
              data-open={s.open || undefined}
              style={{ left: (s.from / n) * 100 + '%', width: ((s.to - s.from + 1) / n) * 100 + '%' }}
            />
          ))}
        </div>
      )}
      {bars && (
        <div className="bar-cols" aria-hidden>
          {keys.map((k, i) => (
            <div key={k} className="bar-col" data-active={hover === i || undefined}>
              <div className="bar-stack" style={{ height: ((stacked ? (tot[i] ?? 0) : Math.max(0, series[0]?.values[i] ?? 0)) / max) * 100 + '%' }}>
                {(stacked ? series : series.slice(0, 1)).map((s) => {
                  const v = s.values[i] ?? 0;
                  const whole = stacked ? (tot[i] ?? 0) : v;
                  return v > 0 ? (
                    <i
                      key={s.id}
                      className={s.hatch ? 'hatch' : undefined}
                      style={{ flexGrow: whole ? v / whole : 0, background: s.hatch ? undefined : s.color }}
                    />
                  ) : null;
                })}
              </div>
            </div>
          ))}
        </div>
      )}
      <svg className="plot-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
        {previous && previous.some((v) => v != null) && (
          <path d={path(previous)} fill="none" stroke="var(--color-faint)" strokeDasharray="4 5" vectorEffect="non-scaling-stroke" strokeWidth="1.5" />
        )}
        {!bars &&
          series.map((s) => (
            <path
              key={s.id}
              d={path(s.values)}
              fill="none"
              stroke={s.color}
              strokeWidth="2"
              strokeDasharray={s.hatch ? '2 4' : undefined}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
      </svg>
      {markers && markers.size > 0 && (
        <div className="markers" aria-hidden>
          {keys.map((k, i) => {
            const m = markers.get(k);
            return m ? <i key={k} data-severity={m.some((s) => s.severity === 'critical') ? 'critical' : m.some((s) => s.severity === 'warn') ? 'warn' : 'info'} style={{ left: x(i) / 10 + '%' }} /> : null;
          })}
        </div>
      )}
      {ticks.map((i, j) => (
        <span
          key={i}
          className="plot-tick num"
          data-mid={(j !== 0 && j !== Math.floor(ticks.length / 2) && j !== ticks.length - 1) || undefined}
          style={{ left: x(i) / 10 + '%', transform: `translateX(-${n === 1 ? 50 : j === 0 ? 0 : j === ticks.length - 1 ? 100 : 50}%)` }}
        >
          {localLabel(keys[i]!)}
        </span>
      ))}
      <div className="hit-range" onPointerLeave={() => setHover(null)}>
        {keys.map((k, i) => (
          <span
            key={k}
            className="chart-hit"
            role="img"
            data-active={hover === i || undefined}
            tabIndex={i === (hover ?? n - 1) ? 0 : -1}
            aria-label={`${localLabel(k)}: ${tot[i] == null ? (missing?.[i] ? 'no data' : 'withheld') : fmt(tot[i], unit)}`}
            onPointerEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
            onKeyDown={(e) => {
              const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
              if (move) {
                e.preventDefault();
                (e.currentTarget.parentElement?.children[i + move] as HTMLElement | undefined)?.focus();
              }
            }}
          >
            {!bars &&
              (n <= 14 || hover === i) &&
              series.map((s) =>
                s.values[i] == null ? null : (
                  <span key={s.id} className="chart-dot" style={{ top: (y(s.values[i]!) / height) * 100 + '%', background: s.color }} />
                ),
              )}
          </span>
        ))}
      </div>
      {at != null && (
        <div className="plot-tip board-tip" style={{ left: `clamp(90px, ${x(at) / 10}%, calc(100% - 90px))` }}>
          <strong>
            {localLabel(keys[at]!)}
            {(series.length > 1 || stacked) && ' · ' + fmt(tot[at], unit)}
          </strong>
          {series.length > 1 || stacked
            ? series
                .filter((s) => s.values[at] != null)
                .slice(0, 8)
                .map((s) => (
                  <span key={s.id} className="tip-row">
                    <i className={s.hatch ? 'hatch' : undefined} style={{ background: s.hatch ? undefined : s.color }} />
                    {s.label}
                    <b>{fmt(s.values[at], unit)}</b>
                  </span>
                ))
            : <span className="tip-row"><b>{tot[at] == null ? (missing?.[at] ? 'No data' : 'Withheld') : fmt(tot[at], unit)}</b></span>}
          {(series.length > 1 || stacked) && missing?.[at] && <span className="tip-row">No data</span>}
          {previous && previous[at] != null && <span className="tip-row">Previous {fmt(previous[at], unit)}</span>}
          {markers?.get(keys[at]!)?.slice(0, 3).map((s) => (
            <span key={s.id} className="tip-signal">
              {s.label}: {s.title}
            </span>
          ))}
          {spans
            ?.filter((s) => s.from <= at && at <= s.to)
            .slice(0, 3)
            .map((s) => (
              <span key={'c' + s.id} className="tip-signal" data-severity={s.severity}>
                {s.label}
              </span>
            ))}
        </div>
      )}
    </figure>
  );
}

/** Small trend line under a stat. */
export function Spark({ values, color = 'var(--color-bar)' }: { values: Array<number | null>; color?: string }) {
  const n = values.length;
  if (n < 2) return null;
  const nums = values.filter((v): v is number => v != null);
  if (!nums.length) return null;
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  const y = (v: number) => 30 - (hi === lo ? 15 : ((v - lo) / (hi - lo)) * 28 + 1);
  const d = values.map((v, i) => (v == null ? '' : (values[i - 1] == null ? 'M' : 'L') + (i / (n - 1)) * 100 + ',' + y(v))).join(' ');
  return (
    <svg className="spark" viewBox="0 0 100 31" preserveAspectRatio="none" aria-hidden>
      <path d={d} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}
