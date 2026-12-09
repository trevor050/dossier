import type { ComponentChildren, JSX, RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { link } from './state.js';

/**
 * Shared building blocks for the analytics views. Formats first, then layout pieces,
 * then data displays (tables that turn into cards on phones, charts, funnels, stories).
 */

// ---- formatting ----------------------------------------------------------------------

export const N = (n: number | null | undefined) => (n == null ? '–' : n.toLocaleString('en-US'));

export function pct(v: number | null | undefined, digits = 0): string {
  if (v == null || !Number.isFinite(v)) return '–';
  return `${(v * 100).toFixed(digits)}%`;
}

export function dur(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '–';
  const s = Math.max(0, seconds);
  if (s < 10) return `${s.toFixed(s < 1 ? 1 : s % 1 ? 1 : 0)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${tz}|${JSON.stringify(opts)}`;
  let f = fmtCache.get(key);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts });
    } catch {
      f = new Intl.DateTimeFormat('en-US', opts);
    }
    fmtCache.set(key, f);
  }
  return f;
}

export const dayLabel = (iso: string, tz: string) => fmt(tz, { month: 'short', day: 'numeric' }).format(new Date(iso));
export const timeLabel = (iso: string, tz: string) => fmt(tz, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
export const whenLabel = (iso: string, tz: string) => {
  const d = new Date(iso);
  const today = fmt(tz, { month: 'short', day: 'numeric' }).format(new Date());
  const day = fmt(tz, { month: 'short', day: 'numeric' }).format(d);
  return day === today ? timeLabel(iso, tz) : `${day}, ${timeLabel(iso, tz)}`;
};

export function relative(iso: string, now = Date.now()): string {
  const s = Math.round((now - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

export type WindowInfo = {
  range: string;
  tz: string;
  from: string;
  to: string;
  hourly: boolean;
  prev: { from: string; to: string } | null;
  first_data: string | null;
  truncated?: boolean;
};

/** "Dec 3 – Dec 9 · compared with Nov 26 – Dec 2 · times in New York". */
export function RangeLine({ w, extra }: { w: WindowInfo; extra?: ComponentChildren }) {
  const span = (a: string, b: string) => {
    const x = dayLabel(a, w.tz);
    const y = dayLabel(new Date(Date.parse(b) - 1).toISOString(), w.tz);
    return x === y ? x : `${x} – ${y}`;
  };
  const city = w.tz === 'UTC' ? 'UTC' : (w.tz.split('/').pop() ?? w.tz).replace(/_/g, ' ');
  return (
    <p class="span">
      {span(w.from, w.to)}
      {w.prev ? ` · compared with ${span(w.prev.from, w.prev.to)}` : w.range !== 'all' && w.first_data ? ` · no comparison: tracking began ${dayLabel(w.first_data, w.tz)}` : ''} · times in {city}
      {w.truncated && (
        <b class="partial" title="The range holds more visits or event details than one view loads (100,000 visits, 300,000 detail rows). Narrow the range for complete figures.">
          {' '}
          · partial: this range is too large to load in full
        </b>
      )}
      {extra}
    </p>
  );
}

// ---- layout -------------------------------------------------------------------------------

export function Section({ title, caption, actions, children, id }: { title: ComponentChildren; caption?: ComponentChildren; actions?: ComponentChildren; children: ComponentChildren; id?: string }) {
  return (
    <section class="sec" id={id}>
      <div class="sec-head">
        <h2>{title}</h2>
        {actions && <div class="sec-actions">{actions}</div>}
      </div>
      {caption && <p class="cap">{caption}</p>}
      {children}
    </section>
  );
}

/** A label with its definition on hover, focus or tap. */
export function Term({ label, help }: { label: ComponentChildren; help: string }) {
  return (
    <span class="term" tabIndex={0} data-tip={help} aria-label={typeof label === 'string' ? `${label}: ${help}` : help}>
      {label}
    </span>
  );
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

export function Loading() {
  return <div class="loading" aria-busy="true" aria-label="Loading" />;
}

export function Chips<T extends string>({ value, options, onPick, label }: { value: T; options: Array<[T, ComponentChildren]>; onPick: (v: T) => void; label: string }) {
  return (
    <div class="chips" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button type="button" aria-pressed={v === value} onClick={() => onPick(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** Change against the prior period: counts as relative %, rates as points. */
export function Delta({ cur, prev, kind = 'count', goodUp = true }: { cur: number | null; prev: number | null | undefined; kind?: 'count' | 'rate' | 'time'; goodUp?: boolean }) {
  if (cur == null || prev == null) return null;
  let text: string;
  let up: boolean;
  if (kind === 'rate') {
    const d = (cur - prev) * 100;
    if (Math.abs(d) < 0.5) return <span class="delta flat">±0 pts</span>;
    text = `${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(Math.abs(d) < 10 ? 1 : 0)} pts`;
    up = d > 0;
  } else {
    if (prev === 0) return cur ? <span class="delta flat">new</span> : null;
    const d = (cur - prev) / prev;
    if (Math.abs(d) < 0.005) return <span class="delta flat">±0%</span>;
    text = `${d > 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(0)}%`;
    up = d > 0;
  }
  return (
    <span class={`delta ${up === goodUp ? 'good' : 'bad'}`} title={`Prior period: ${kind === 'rate' ? pct(prev, 1) : kind === 'time' ? dur(prev) : N(prev)}`}>
      {text}
    </span>
  );
}

// ---- tables -----------------------------------------------------------------------------

export type Col<R> = {
  key: string;
  label: string;
  help?: string;
  num?: boolean;
  /** Draw a bar under the value, scaled to the column's max. */
  bar?: boolean;
  value?: (r: R) => number | string | null;
  render?: (r: R) => ComponentChildren;
  /** Hide this column in the phone card layout. */
  wide?: boolean;
  wrap?: boolean;
};

/**
 * Sortable table. Wide tables scroll inside their wrapper; with `cards` the rows become
 * stacked cards under 640 px. The first column is the row's title in card layout.
 */
export function Table<R>({
  rows,
  cols,
  sort: initialSort,
  limit = 10,
  rowHref,
  onRow,
  empty = 'Nothing in this range.',
  cards = true,
  selected,
}: {
  rows: R[];
  cols: Array<Col<R>>;
  sort?: string;
  limit?: number;
  rowHref?: (r: R) => string | null;
  onRow?: (r: R) => void;
  empty?: ComponentChildren;
  cards?: boolean;
  selected?: (r: R) => boolean;
}) {
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(initialSort ? { key: initialSort, dir: -1 } : null);
  const [all, setAll] = useState(false);
  if (!rows.length) return <Empty>{empty}</Empty>;
  const val = (c: Col<R>, r: R) => (c.value ? c.value(r) : ((r as Record<string, unknown>)[c.key] as number | string | null));
  let list = rows;
  if (sort) {
    const c = cols.find((x) => x.key === sort.key);
    if (c)
      list = [...rows].sort((a, b) => {
        const x = val(c, a);
        const y = val(c, b);
        if (x == null && y == null) return 0;
        if (x == null) return 1;
        if (y == null) return -1;
        return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * sort.dir;
      });
  }
  const max = new Map(cols.filter((c) => c.bar).map((c) => [c.key, Math.max(...rows.map((r) => Number(val(c, r)) || 0), 1)]));
  const shown = all ? list : list.slice(0, limit);
  const head = (c: Col<R>) => {
    const on = sort?.key === c.key;
    return (
      <th class={c.num ? 'num' : ''} aria-sort={on ? (sort!.dir === 1 ? 'ascending' : 'descending') : undefined}>
        <button type="button" class="th" onClick={() => setSort({ key: c.key, dir: on && sort!.dir === -1 ? 1 : -1 })}>
          {c.help ? <Term label={c.label} help={c.help} /> : c.label}
          {on && <span aria-hidden="true">{sort!.dir === -1 ? ' ↓' : ' ↑'}</span>}
        </button>
      </th>
    );
  };
  return (
    <>
      <div class="tw">
        <table class={`t ${cards ? 'cards' : ''}`}>
          <thead>
            <tr>{cols.map(head)}</tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const href = rowHref?.(r) ?? null;
              const go = href ? () => (location.hash = href) : onRow ? () => onRow(r) : undefined;
              return (
                <tr
                  class={`${go ? 'click' : ''} ${selected?.(r) ? 'sel' : ''}`}
                  onClick={go}
                  onKeyDown={go ? (e: KeyboardEvent) => (e.key === 'Enter' ? go() : undefined) : undefined}
                  tabIndex={go ? 0 : undefined}
                >
                  {cols.map((c, i) => {
                    const v = val(c, r);
                    const content = c.render ? c.render(r) : typeof v === 'number' ? N(v) : (v ?? '–');
                    return (
                      <td class={`${c.num ? 'num' : ''} ${c.wrap ? 'wrap' : ''} ${c.wide ? 'wide' : ''} ${i === 0 ? 'title' : ''}`} data-label={i === 0 ? undefined : c.label}>
                        {i === 0 && href ? <a href={href}>{content}</a> : content}
                        {c.bar && typeof v === 'number' && <i class="bar" style={{ width: `${(100 * v) / max.get(c.key)!}%` }} />}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > limit && (
        <button type="button" class="more" onClick={() => setAll((x) => !x)}>
          {all ? 'Show fewer' : `Show all ${N(rows.length)}`}
        </button>
      )}
    </>
  );
}

// ---- bars and funnels ------------------------------------------------------------------

/** A ranked list with proportional bars: label, bar, value. Lighter than a table for one measure. */
export function BarList<R>({
  rows,
  label,
  value,
  format = N,
  href,
  sub,
  limit = 8,
  empty = 'Nothing in this range.',
}: {
  rows: R[];
  label: (r: R) => ComponentChildren;
  value: (r: R) => number;
  format?: (n: number) => string;
  href?: (r: R) => string | null;
  sub?: (r: R) => ComponentChildren;
  limit?: number;
  empty?: ComponentChildren;
}) {
  const [all, setAll] = useState(false);
  if (!rows.length) return <Empty>{empty}</Empty>;
  const max = Math.max(...rows.map(value), 1);
  const shown = all ? rows : rows.slice(0, limit);
  return (
    <>
      <ul class="barlist">
        {shown.map((r) => {
          const h = href?.(r) ?? null;
          const inner = (
            <>
              <span class="bl-label">
                {label(r)}
                {sub && <span class="bl-sub">{sub(r)}</span>}
              </span>
              <span class="bl-val">{format(value(r))}</span>
              <i class="bl-bar" style={{ width: `${(100 * value(r)) / max}%` }} />
            </>
          );
          return <li>{h ? <a href={h}>{inner}</a> : <div>{inner}</div>}</li>;
        })}
      </ul>
      {rows.length > limit && (
        <button type="button" class="more" onClick={() => setAll((x) => !x)}>
          {all ? 'Show fewer' : `Show all ${N(rows.length)}`}
        </button>
      )}
    </>
  );
}

export function Funnel({ steps, total }: { steps: Array<{ label: string; visits: number; help?: string }>; total?: number }) {
  const top = total ?? steps[0]?.visits ?? 0;
  return (
    <ol class="funnel">
      {steps.map((s, i) => {
        const prev = i ? steps[i - 1]!.visits : null;
        return (
          <li>
            <span class="f-label">{s.help ? <Term label={s.label} help={s.help} /> : s.label}</span>
            <span class="f-bar">
              <i style={{ width: `${top ? (100 * s.visits) / top : 0}%` }} />
            </span>
            <span class="f-n">{N(s.visits)}</span>
            <span class="f-rate">{prev != null ? (prev ? `${pct(s.visits / prev)} of previous` : '–') : top ? '' : ''}</span>
          </li>
        );
      })}
    </ol>
  );
}

// ---- charts ---------------------------------------------------------------------------------

export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const niceMax = (v: number) => {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
};

export type Series = { key: string; label: string; color: string; bars?: boolean };

/**
 * Line chart with an optional bar series underneath (e.g. conversions), a hover/tap
 * readout, and the last point drawn as partial (dashed) when the period is still running.
 */
export function TrendChart({
  points,
  series,
  labelOf,
  fullLabelOf,
  partialLast = false,
  height = 200,
  labelUnit = 'day',
}: {
  points: Array<Record<string, number | string>>;
  series: Series[];
  labelOf: (p: Record<string, number | string>) => string;
  fullLabelOf?: (p: Record<string, number | string>) => string;
  partialLast?: boolean;
  height?: number;
  /** "day" or "hour": names the bar strip's unit. */
  labelUnit?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const lines = series.filter((s) => !s.bars);
  const barS = series.find((s) => s.bars);
  const padL = 34;
  const padR = 8;
  const padT = 8;
  const lineH = height;
  const barH = barS ? 64 : 0;
  const W = Math.max(0, width);
  const n = points.length;
  const x = (i: number) => padL + (n <= 1 ? (W - padL - padR) / 2 : (i * (W - padL - padR)) / (n - 1));
  const max = niceMax(Math.max(1, ...points.flatMap((p) => lines.map((s) => Number(p[s.key]) || 0))));
  const y = (v: number) => padT + (lineH - padT - 18) * (1 - v / max);
  const bmax = barS ? Math.max(1, ...points.map((p) => Number(p[barS.key]) || 0)) : 1;
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(W / 90))));
  const onMove = (e: PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const px = e.clientX - r.left;
    const i = n <= 1 ? 0 : Math.round(((px - padL) / (W - padL - padR)) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };
  const path = (key: string, upto: number) =>
    points
      .slice(0, upto + 1)
      .map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(Number(p[key]) || 0).toFixed(1)}`)
      .join('');
  const solidTo = partialLast && n > 1 ? n - 2 : n - 1;
  return (
    <div class="chart" ref={ref}>
      <div class="legend">
        {series.map((s) => (
          <span>
            <i style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
        {partialLast && <span class="dim">dashed: still in progress</span>}
      </div>
      {W > 0 && (
        <svg width={W} height={lineH + barH} onPointerMove={onMove} onPointerLeave={() => setHover(null)} role="img" aria-label={`Trend of ${series.map((s) => s.label).join(', ')}`}>
          {[0, 0.5, 1].map((f) => (
            <g>
              <line x1={padL} x2={W - padR} y1={y(max * f)} y2={y(max * f)} class="grid" />
              <text x={padL - 6} y={y(max * f) + 4} class="axis" text-anchor="end">
                {N(Math.round(max * f))}
              </text>
            </g>
          ))}
          {lines.map((s, li) => (
            <g>
              {li === 0 && <path d={`${path(s.key, n - 1)}L${x(n - 1)},${y(0)}L${x(0)},${y(0)}Z`} fill={s.color} opacity="0.08" />}
              <path d={path(s.key, solidTo)} fill="none" stroke={s.color} stroke-width="2" stroke-linejoin="round" />
              {solidTo < n - 1 && (
                <path
                  d={`M${x(n - 2)},${y(Number(points[n - 2]![s.key]) || 0)}L${x(n - 1)},${y(Number(points[n - 1]![s.key]) || 0)}`}
                  fill="none"
                  stroke={s.color}
                  stroke-width="2"
                  stroke-dasharray="4 4"
                />
              )}
            </g>
          ))}
          {points.map((p, i) =>
            (i % every === 0 && n - 1 - i >= every) || i === n - 1 ? (
              <text x={x(i)} y={lineH - 2} class="axis" text-anchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}>
                {labelOf(p)}
              </text>
            ) : null,
          )}
          {barS && (
            <g>
              <text x={padL} y={lineH + 18} class="axis">
                {barS.label} per {labelUnit}, up to {N(bmax)}
              </text>
              <line x1={padL} x2={W - padR} y1={lineH + barH} y2={lineH + barH} class="grid" />
            </g>
          )}
          {barS &&
            points.map((p, i) => {
              const v = Number(p[barS.key]) || 0;
              if (!v) return null;
              const h = Math.max(3, ((barH - 26) * v) / bmax);
              const bw = Math.max(3, Math.min(18, ((W - padL - padR) / Math.max(1, n)) * 0.6));
              return <rect x={x(i) - bw / 2} y={lineH + barH - h} width={bw} height={h} rx="2" fill={barS.color} />;
            })}
          {hover != null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={padT} y2={lineH + barH} class="cursor" />
              {lines.map((s) => (
                <circle cx={x(hover)} cy={y(Number(points[hover]![s.key]) || 0)} r="3.5" fill={s.color} />
              ))}
            </g>
          )}
        </svg>
      )}
      {hover != null && points[hover] && (
        <div class="readout" style={{ left: `${Math.min(Math.max(x(hover), 70), W - 70)}px` }}>
          <b>{(fullLabelOf ?? labelOf)(points[hover]!)}</b>
          {partialLast && hover === n - 1 && <span class="dim"> (so far)</span>}
          {series.map((s) => (
            <span>
              <i style={{ background: s.color }} />
              {s.label} {N(Number(points[hover]![s.key]) || 0)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- visits as stories ---------------------------------------------------------------------

export type StoryStep =
  | { kind: 'page'; ts: string; path: string; label: string; seconds: number | null; scroll: number | null }
  | { kind: 'event'; ts: string; type: string; label: string; detail: string | null; conversion: boolean };

export type StoryData = {
  sid: string;
  vid: string;
  start: string;
  last: string;
  engaged: number | null;
  who: { name: string | null; org: string | null; segment: string; segment_label: string; place: string | null; device: string; returning: boolean; bot: boolean; staff: boolean };
  source: { channel: string; source: string; label: string };
  steps: StoryStep[];
  conversions: string[];
};

/**
 * One visit as a sentence: where it came from, each page with the time and scroll it got,
 * actions in between, and how it ended. Pages link to their attention view.
 */
export function Story({ s, tz, compact = false }: { s: StoryData; tz: string; compact?: boolean }) {
  const pages = s.steps.filter((x) => x.kind === 'page').length;
  return (
    <article class={`story ${s.conversions.length ? 'converted' : ''}`}>
      <header>
        <a class="st-when" href={link({ t: 'session', sid: s.sid })} title="Open the full session">
          {whenLabel(s.start, tz)}
        </a>
        <span class="st-who">
          {s.who.name && <a href={link({ t: 'person', id: s.vid })}>{s.who.name}</a>}
          {s.who.org ? (
            <a class="st-org" href={link({ t: 'visits', org: s.who.org, group: null })}>
              {s.who.org}
            </a>
          ) : (
            <span class="dim">Unknown network</span>
          )}
          <span class={`seg-badge seg-${s.who.segment}`}>{s.who.segment_label}</span>
          {s.who.returning && <span class="tag-soft">returning</span>}
          {s.who.bot && <span class="tag-soft warn">bot</span>}
          {s.who.staff && <span class="tag-soft">team</span>}
        </span>
        {!compact && <span class="st-meta">{[s.who.place, s.who.device].filter(Boolean).join(' · ')}</span>}
      </header>
      <p class="st-line">
        <span class="st-src">{s.source.label}</span>
        {s.steps.map((x) =>
          x.kind === 'page' ? (
            <>
              <span class="arrow" aria-hidden="true">
                →
              </span>
              <a class="st-page" href={link({ t: 'attention', pg: x.path })} title={x.path}>
                {x.label}
                {(x.seconds != null || x.scroll != null) && (
                  <span class="st-num">
                    {x.seconds != null ? ` ${dur(x.seconds)}` : ''}
                    {x.scroll != null ? ` · ${Math.round(x.scroll)}%` : ''}
                  </span>
                )}
              </a>
            </>
          ) : (
            <>
              <span class="arrow" aria-hidden="true">
                →
              </span>
              <span class={`st-ev ${x.conversion ? 'conv' : ''}`} title={x.detail ?? undefined}>
                {x.label}
                {x.detail && <span class="st-num"> {x.detail}</span>}
              </span>
            </>
          ),
        )}
        <span class="arrow" aria-hidden="true">
          →
        </span>
        <span class="st-end">{s.conversions.length ? 'converted' : pages <= 1 && (s.engaged ?? 0) < 10 ? 'left quickly' : 'left'}</span>
      </p>
      {!compact && s.engaged != null && <p class="st-foot dim">{dur(s.engaged)} engaged in total</p>}
    </article>
  );
}

export function Html({ html, class: cls }: { html: string; class?: string }): JSX.Element {
  // Server-built sentences: every value is escaped server side, only <b> is used.
  return <span class={cls} dangerouslySetInnerHTML={{ __html: html }} />;
}
