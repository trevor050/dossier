import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, ExternalLink } from 'lucide-react';
import { ActivityChart, VisitHours } from '../components/ActivityChart';
import { BoardChart, Spark, type ChartSeries, type ChartSpan } from '../components/BoardChart';
import { Empty, ErrorNote, ListSkeleton, Skeleton, cx } from '../components/ui';
import { ApiError, get, SITE } from '../lib/api';
import {
  FEWER,
  PANEL_TYPES,
  OTHER,
  bucketOf,
  fmt,
  slotFor,
  thresholdState,
  useBoards,
  useBreakdown,
  useRegistry,
  useSeries,
  useSignals,
  type Panel,
  type Series,
  type Signal,
  type Thresholds,
  type Unit,
} from '../lib/boards';
import { ago, dayTime, int, pct } from '../lib/format';
import { dimensions, type Dimension, type Pulse } from '../lib/pulse';
import { patchQuery, useRoute } from '../lib/route';
import type { Range } from '../lib/types';
import { Engagement, Pages, Quality, Reach } from './Analytics';
import boardsCss from '../boards.css?inline';

// Embedded assets are all served from the admin path with a `next_asset` query, so Vite's preload
// helper cannot tell a split CSS file from a module (it checks the pathname). The board styles
// travel inside this lazy chunk instead and are added once. The embed has them in its shadow
// stylesheet (embed.css), never in the host's document.
if (!__DOSSIER_EMBED__ && typeof document !== 'undefined' && !document.getElementById('dossier-boards-css')) {
  const style = document.createElement('style');
  style.id = 'dossier-boards-css';
  style.textContent = boardsCss;
  document.head.append(style);
}

type Ctx = { range: Range; compare: boolean; signals: Signal[]; hasSignals: boolean };

/** Boards view (lazy chunk): only loaded when a site has boards and one is opened. */
export default function Boards({ id, range }: { id: string | undefined; range: Range }) {
  const route = useRoute();
  const boards = useBoards();
  const registry = useRegistry();
  const hasSignals = (registry.data?.signal_kinds.length ?? 0) > 0;
  const signals = useSignals(range, hasSignals);
  const compare = route.query.get('cmp') !== '0';
  if (boards.error)
    return boards.error instanceof ApiError && boards.error.status === 404 ? (
      <Empty title="No boards for this site">Define metrics and boards with the CLI to see them here.</Empty>
    ) : (
      <ErrorNote error={boards.error} retry={() => void boards.refetch()} />
    );
  if (!boards.data) return <ListSkeleton rows={6} />;
  const board = boards.data.boards.find((b) => b.id === id) ?? (id ? undefined : boards.data.boards[0]);
  if (!board)
    return (
      <Empty title="Board not found">
        It may have been renamed or removed. <a className="link" href="#/site/overview">Back to the overview</a>
      </Empty>
    );
  const ctx: Ctx = { range, compare, signals: signals.data?.signals ?? [], hasSignals };
  return (
    <div className="pulse boards">
      <div className="period">
        <div>{board.description && <span className="board-description">{board.description}</span>}</div>
        <div>
          <button type="button" className="compare" aria-pressed={compare} onClick={() => patchQuery({ cmp: compare ? '0' : null })}>
            <i className="sample-line dashed" />
            {range === 'today' ? 'Compare with yesterday' : 'Compare with previous period'}
          </button>
        </div>
      </div>
      <div className="board-grid">
        {board.panels.map((p, i) => (
          <PanelView key={board.id + i} panel={p} ctx={ctx} />
        ))}
      </div>
    </div>
  );
}

function spanOf(p: Panel): number {
  if (p.span) return p.span;
  if (p.type === 'analytics') return p.block === 'activity' ? 3 : 1;
  return p.type === 'line' || p.type === 'bar' || p.type === 'stacked' || p.type === 'table' ? 2 : 1;
}

function PanelView({ panel, ctx }: { panel: Panel; ctx: Ctx }) {
  // A panel type written by a newer Dossier: skipped, the rest of the board still renders.
  if (!(PANEL_TYPES as readonly string[]).includes(panel.type)) return null;
  const span = spanOf(panel);
  if (panel.type === 'analytics')
    return (
      <div className="board-cell" data-span={span}>
        <AnalyticsPanel panel={panel} range={ctx.range} />
      </div>
    );
  return (
    <section className="pulse-block board-cell" data-span={span} data-type={panel.type}>
      {panel.type === 'stat' ? (
        <StatPanel panel={panel} ctx={ctx} />
      ) : panel.type === 'breakdown' ? (
        <BreakdownPanel panel={panel} ctx={ctx} />
      ) : panel.type === 'signals' ? (
        <SignalsPanel panel={panel} ctx={ctx} />
      ) : panel.type === 'table' ? (
        <TablePanel panel={panel} ctx={ctx} />
      ) : (
        <ChartPanel panel={panel} ctx={ctx} />
      )}
    </section>
  );
}

function Head({ title, note, children }: { title: string; note?: string; children?: React.ReactNode }) {
  return (
    <>
      <div className="rank-head">
        <h2>{title}</h2>
        {children}
      </div>
      {note && <p className="subline">{note}</p>}
    </>
  );
}

function Loading({ q, short = false }: { q: { error: unknown; refetch: () => unknown }; short?: boolean }) {
  return q.error ? (
    <div className="mt-3">
      <ErrorNote error={q.error} retry={() => void q.refetch()} />
    </div>
  ) : (
    <Skeleton className={cx('mt-4 w-full', short ? 'h-12' : 'h-40')} />
  );
}

type RankLine = { key: string; label: string; measure: number; value: string; extra: string; hatch?: boolean; color?: string };

/** Ranking rows in the analytics look, without drilldown links. */
function RankList({ first, second, lines, empty, limit = 8 }: { first: string; second: string; lines: RankLine[]; empty: string; limit?: number }) {
  const [expanded, set] = useState(false);
  const max = Math.max(1, ...lines.map((l) => l.measure));
  if (!lines.length) return <p className="pulse-empty">{empty}</p>;
  return (
    <>
      <div className="rank" data-cols={2}>
        <div className="rank-labels">
          <span />
          <span>{first}</span>
          <span>{second}</span>
        </div>
        {lines.slice(0, expanded ? undefined : limit).map((row) => (
          <div key={row.key} className="rank-row">
            <span className="rank-name">
              <i className={row.hatch ? 'hatch' : undefined} style={{ width: (100 * row.measure) / max + '%', background: row.color }} />
              <span>{row.label}</span>
            </span>
            <span>{row.value}</span>
            <span>{row.extra}</span>
          </div>
        ))}
      </div>
      {lines.length > limit && (
        <button type="button" className="rank-more" aria-expanded={expanded} onClick={() => set(!expanded)}>
          {expanded ? 'Show fewer' : 'Show ' + lines.length + ' rows'}
        </button>
      )}
    </>
  );
}

/** Change against the previous period; colored only when the panel says which direction is bad. */
function Delta({ value, previous, unit, thresholds }: { value: number | null; previous: number | null; unit: Unit; thresholds?: Thresholds }) {
  if (value == null || previous == null) return null;
  const change = value - previous;
  const Icon = change < 0 ? ArrowDownRight : ArrowUpRight;
  const good = !thresholds || change === 0 ? 0 : (thresholds.direction === 'above') === change < 0 ? 1 : -1;
  return (
    <span className="delta" data-direction={good} title={fmt(previous, unit) + ' in the previous period'}>
      {change !== 0 && <Icon size={12} aria-hidden />}
      {previous ? Math.round((Math.abs(change) * 100) / Math.abs(previous)) + '%' : change ? '+' + fmt(change, unit, true) : '0%'}
    </span>
  );
}

function State({ value, thresholds, unit }: { value: number | null; thresholds?: Thresholds; unit: Unit }) {
  const state = thresholdState(value, thresholds);
  if (!state || !thresholds) return null;
  const limit = state === 'critical' ? thresholds.critical : state === 'warn' ? thresholds.warn : (thresholds.warn ?? thresholds.critical);
  const word = thresholds.direction === 'above' ? 'above' : 'below';
  const text =
    state === 'ok'
      ? `Within limits (${thresholds.direction === 'above' ? 'under' : 'over'} ${fmt(limit, unit)})`
      : `${state === 'critical' ? 'Critical' : 'Warning'}: ${word} ${fmt(limit, unit)}`;
  return (
    <p className="state" data-state={state}>
      <i aria-hidden />
      {text}
    </p>
  );
}

function Withheld({ series, k }: { series: { suppressed: boolean }; k: number }) {
  return series.suppressed ? <p className="subline">Values from fewer than {int(k)} are withheld.</p> : null;
}

/** When the latest bucket has no data, say when the last point arrived (a dead producer is not a quiet one). */
function Freshness({ d }: { d: Series }) {
  if (!d.missing.length || !d.missing[d.missing.length - 1]) return null;
  return (
    <p className="subline freshness">
      {d.metric.last_received_at ? (
        <>
          No data for the latest {d.hourly ? 'hour' : 'day'} · last point received{' '}
          <time dateTime={d.metric.last_received_at} title={dayTime(d.metric.last_received_at)}>
            {ago(d.metric.last_received_at)}
          </time>
        </>
      ) : (
        'No points received yet'
      )}
    </p>
  );
}

const noData = (d: Series) => d.missing.every(Boolean);

function StatPanel({ panel, ctx }: { panel: Panel; ctx: Ctx }) {
  const compare = ctx.compare && panel.compare !== false;
  const q = useSeries({ ...panel, by: undefined }, ctx.range, compare);
  const d = q.data;
  const title = panel.title ?? d?.metric.label ?? panel.metric!;
  const state = thresholdState(d?.stat.value, panel.thresholds);
  return (
    <>
      <Head title={title} note={panel.note} />
      {!d ? (
        <Loading q={q} short />
      ) : (
        <div className="stat" data-state={state ?? undefined}>
          <span className="stat-number num">
            {d.stat.value == null ? (noData(d) ? 'No data' : 'Withheld') : fmt(d.stat.value, d.metric.unit)}
            {compare && <Delta value={d.stat.value} previous={d.stat.previous} unit={d.metric.unit} thresholds={panel.thresholds} />}
          </span>
          <span className="subline">{statCaption(d)}</span>
          <Spark values={d.total} />
          <State value={d.stat.value} thresholds={panel.thresholds} unit={d.metric.unit} />
          <Freshness d={d} />
        </div>
      )}
    </>
  );
}

function statCaption(d: Series): string {
  if (d.metric.kind === 'sum') return 'Total in this period';
  return d.agg === 'last' ? 'Latest value' : d.agg === 'max' ? 'Highest in this period' : 'Average in this period';
}

/** Chart series for a report: the top values in categorical slots, folded rows neutral. */
function chartSeries(d: Series): ChartSeries[] {
  if (!d.by) return [{ id: 'total', label: d.metric.label, color: 'var(--color-bar)', values: d.total }];
  return d.series.map((s, i) => ({
    id: s.value,
    label: s.label,
    color: slotFor(d.metric, d.by, s.value, i),
    values: s.values,
    hatch: s.value === FEWER,
  }));
}

/** Plain signals become markers on their bucket; conditions become spans from open to resolve (or the end, while open). */
function useMarkers(d: Series | undefined, ctx: Ctx, kinds?: string[]) {
  return useMemo(() => {
    const markers = new Map<string, Signal[]>();
    const spans: ChartSpan[] = [];
    if (!d || !d.keys.length) return { markers, spans };
    const first = d.keys[0]!;
    const last = d.keys[d.keys.length - 1]!;
    const index = (k: string) => (k < first ? 0 : k > last ? d.keys.length - 1 : d.keys.indexOf(k));
    for (const s of ctx.signals) {
      if (kinds && !kinds.includes(s.kind)) continue;
      const k = bucketOf(s.at, d.hourly, d.tz);
      if (!s.state) {
        markers.set(k, [...(markers.get(k) ?? []), s]);
        continue;
      }
      const end = s.state === 'open' || !s.resolved_at ? last : bucketOf(s.resolved_at, d.hourly, d.tz);
      if (k > last || end < first) continue;
      const from = index(k);
      const to = index(end);
      if (from < 0 || to < 0) continue;
      const when = s.state === 'open' ? `open since ${dayTime(s.at)}` : `${dayTime(s.at)} to ${dayTime(s.resolved_at!)}`;
      spans.push({ id: s.id, from, to, open: s.state === 'open', severity: s.severity, label: `${s.label}: ${s.title} (${when})` });
    }
    return { markers, spans };
  }, [d, ctx.signals, kinds]);
}

function ChartPanel({ panel, ctx }: { panel: Panel; ctx: Ctx }) {
  const compare = ctx.compare && panel.compare !== false && !panel.by;
  const q = useSeries(panel, ctx.range, compare);
  const d = q.data;
  const { markers, spans } = useMarkers(d, ctx, panel.kinds);
  const title = panel.title ?? (d ? d.metric.label + (d.by ? ' by ' + (d.metric.dims.find((x) => x.id === d.by)?.label ?? d.by).toLowerCase() : '') : panel.metric!);
  const series = d ? chartSeries(d) : [];
  const empty = d && noData(d);
  return (
    <>
      <Head title={title} note={panel.note}>
        {d && (
          <span className="head-figure num">
            {fmt(d.stat.value, d.metric.unit)}
            {compare && <Delta value={d.stat.value} previous={d.stat.previous} unit={d.metric.unit} thresholds={panel.thresholds} />}
          </span>
        )}
      </Head>
      {!d ? (
        <Loading q={q} />
      ) : empty ? (
        <>
          <p className="pulse-empty">No data in this period.</p>
          <Freshness d={d} />
        </>
      ) : (
        <>
          {(series.length > 1 || compare || markers.size > 0 || spans.length > 0) && (
            <Legend series={series} d={d} compare={compare} previous={!!d.previous} markers={markers.size > 0} spans={spans.length > 0} />
          )}
          <BoardChart
            mode={panel.type === 'stacked' ? 'stacked' : panel.type === 'bar' ? 'bar' : 'line'}
            keys={d.keys}
            series={series}
            previous={compare ? (d.previous?.total ?? null) : null}
            totals={d.total}
            thresholds={panel.thresholds}
            unit={d.metric.unit}
            markers={markers}
            spans={spans}
            missing={d.missing}
            label={title}
          />
          <State value={d.stat.value} thresholds={panel.thresholds} unit={d.metric.unit} />
          <Withheld series={d} k={d.metric.k} />
          <Freshness d={d} />
        </>
      )}
    </>
  );
}

/** Legend with each series' period figure, so identity and values never rely on color alone. */
function Legend({ series, d, compare, previous, markers, spans }: { series: ChartSeries[]; d: Series; compare: boolean; previous: boolean; markers: boolean; spans: boolean }) {
  const figure = (values: Array<number | null>) => {
    const nums = values.filter((v): v is number => v != null);
    if (!nums.length) return null;
    if (d.metric.kind === 'sum') return nums.reduce((a, b) => a + b, 0);
    return d.agg === 'max' ? Math.max(...nums) : d.agg === 'avg' ? nums.reduce((a, b) => a + b, 0) / nums.length : (values.findLast((v) => v != null) ?? null);
  };
  return (
    <div className="legend">
      {series.length > 1 &&
        series.map((s) => (
          <span key={s.id}>
            <i className={s.hatch ? 'hatch' : undefined} style={{ background: s.hatch ? undefined : s.color }} />
            {s.label}
            <b className="num">{fmt(figure(s.values), d.metric.unit, true)}</b>
          </span>
        ))}
      {compare && previous && (
        <span>
          <i className="sample-line dashed" />
          {d.hourly ? 'Yesterday' : 'Previous period'}
        </span>
      )}
      {markers && (
        <span>
          <i className="marker-key" />
          Signals
        </span>
      )}
      {spans && (
        <span>
          <i className="span-key" />
          Conditions
        </span>
      )}
      {d.missing.some(Boolean) && !d.missing.every(Boolean) && (
        <span>
          <i className="gap-key" />
          No data
        </span>
      )}
    </div>
  );
}

function TablePanel({ panel, ctx }: { panel: Panel; ctx: Ctx }) {
  const compare = ctx.compare && panel.compare !== false;
  const q = useSeries(panel, ctx.range, compare && !panel.by);
  const [all, setAll] = useState(false);
  const d = q.data;
  const title = panel.title ?? d?.metric.label ?? panel.metric!;
  if (!d)
    return (
      <>
        <Head title={title} note={panel.note} />
        <Loading q={q} />
      </>
    );
  const cols = d.by ? d.series : [];
  const rows = d.keys.map((k, i) => ({ k, i })).reverse();
  const shown = all ? rows : rows.slice(0, 10);
  const unit = d.metric.unit;
  return (
    <>
      <Head title={title} note={panel.note} />
      <div className="board-table-wrap">
        <table className="board-table">
          <thead>
            <tr>
              <th scope="col">{d.hourly ? 'Hour' : 'Day'}</th>
              {cols.map((c) => (
                <th scope="col" key={c.value}>
                  {c.label}
                </th>
              ))}
              <th scope="col">{cols.length ? 'Total' : d.metric.label}</th>
              {d.previous && !d.by && <th scope="col">Previous</th>}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ k, i }) => (
              <tr key={k}>
                <th scope="row">{d.hourly ? k.slice(11, 13) + ':00' : dayTime(k + 'T12:00:00').replace(/,.*$/, '')}</th>
                {cols.map((c) => (
                  <td key={c.value}>{d.missing[i] ? '' : fmt(c.values[i], unit)}</td>
                ))}
                <td data-state={thresholdState(d.total[i], panel.thresholds) ?? undefined} className={d.missing[i] ? 'text-muted' : undefined}>
                  {d.missing[i] ? 'No data' : d.total[i] == null ? 'Withheld' : fmt(d.total[i], unit)}
                </td>
                {d.previous && !d.by && <td className="text-muted">{fmt(d.previous.total[i], unit)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 10 && (
        <button type="button" className="rank-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : 'Show ' + rows.length + ' rows'}
        </button>
      )}
      <Withheld series={d} k={d.metric.k} />
      <Freshness d={d} />
    </>
  );
}

function BreakdownPanel({ panel, ctx }: { panel: Panel; ctx: Ctx }) {
  const compare = ctx.compare && panel.compare !== false;
  const q = useBreakdown(panel, ctx.range, compare);
  const d = q.data;
  const dim = d?.metric.dims.find((x) => x.id === d.by);
  const title = panel.title ?? (d ? `${d.metric.label} by ${(dim?.label ?? d.by).toLowerCase()}` : panel.metric!);
  if (!d)
    return (
      <>
        <Head title={title} note={panel.note} />
        <Loading q={q} />
      </>
    );
  const unit = d.metric.unit;
  const sum = d.metric.kind === 'sum';
  const extra = (r: { current: number | null; previous: number | null }) => {
    if (compare) {
      if (r.current == null || r.previous == null) return '';
      if (!r.previous) return r.current ? 'new' : '';
      const c = (r.current - r.previous) / Math.abs(r.previous);
      return (c >= 0 ? '+' : '−') + pct(Math.abs(c));
    }
    return sum && d.total && r.current != null ? pct(r.current / d.total) : '';
  };
  const lines: RankLine[] = d.rows.map((r) => ({
    key: r.value,
    label: r.value === OTHER ? 'Other' : r.label,
    measure: r.current ?? 0,
    value: fmt(r.current, unit),
    extra: extra(r),
    color: r.value === OTHER ? 'var(--viz-other-wash)' : undefined,
  }));
  if (d.folded)
    lines.push({
      key: FEWER,
      label: `Withheld (${int(d.folded.count)})`,
      measure: d.folded.value ?? 0,
      value: d.folded.value == null ? 'Withheld' : fmt(d.folded.value, unit),
      extra: '',
      hatch: true,
    });
  const totalNote = d.total != null ? `Total ${fmt(d.total, unit)}` : d.suppressed && sum ? 'Total withheld' : '';
  return (
    <>
      <Head title={title} note={[panel.note, totalNote].filter(Boolean).join(' · ') || undefined} />
      <RankList
        first={sum ? 'Total' : d.agg === 'last' ? 'Latest' : d.agg === 'max' ? 'Peak' : 'Average'}
        second={compare ? 'Change' : sum ? 'Share' : ''}
        lines={lines}
        empty="No data in this period."
      />
    </>
  );
}

/** How long a resolved condition lasted, in the largest sensible unit. */
function duration(from: string, to: string): string {
  const m = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
  if (m < 120) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

function SignalsPanel({ panel, ctx }: { panel: Panel; ctx: Ctx }) {
  const [all, setAll] = useState(false);
  const title = panel.title ?? 'Signals';
  if (!ctx.hasSignals)
    return (
      <>
        <Head title={title} note={panel.note} />
        <p className="pulse-empty">No signal kinds are defined for this site.</p>
      </>
    );
  const rows = ctx.signals.filter((s) => !panel.kinds || panel.kinds.includes(s.kind));
  const shown = all ? rows : rows.slice(0, 5);
  return (
    <>
      <Head title={title} note={panel.note} />
      {!rows.length ? (
        <p className="pulse-empty">No signals in this period.</p>
      ) : (
        <ul className="signal-list">
          {shown.map((s) => (
            <li key={s.id} data-severity={s.severity} data-state={s.state ?? undefined}>
              <i aria-hidden />
              <span>
                <strong>
                  {s.link ? (
                    <a href={s.link} target="_blank" rel="noreferrer noopener">
                      {s.title}
                      <ExternalLink size={12} aria-hidden />
                    </a>
                  ) : (
                    s.title
                  )}
                </strong>
                <small>
                  {s.state === 'open' && <b className="cond-state">Open</b>}
                  {s.state === 'resolved' && <b className="cond-state">Resolved</b>}
                  {s.label}
                  {s.severity !== 'info' && ' · ' + s.severity}
                  {s.count != null && s.count > 1 && ' · ×' + int(s.count)}
                  {s.reopens > 0 && ` · reopened ${s.reopens === 1 ? 'once' : int(s.reopens) + ' times'}`}
                </small>
              </span>
              {s.state === 'resolved' && s.resolved_at ? (
                <time dateTime={s.resolved_at} title={`${dayTime(s.at)} to ${dayTime(s.resolved_at)}`}>
                  {duration(s.at, s.resolved_at)}
                </time>
              ) : (
                <time dateTime={s.at} title={dayTime(s.at)}>
                  {s.state === 'open' ? 'opened ' + ago(s.at) : ago(s.at)}
                </time>
              )}
            </li>
          ))}
        </ul>
      )}
      {rows.length > 5 && (
        <button type="button" className="rank-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : 'Show ' + rows.length + ' signals'}
        </button>
      )}
    </>
  );
}

// ---- built-in analytics blocks ----------------------------------------------------------

type Funnels = {
  site: Funnel;
  configured: Funnel[];
  forms: { forms: Array<{ form: string; started: number; submitted: number; invalid: number; converted: number }> };
};
type Funnel = { name: string; total: number; steps: Array<{ label: string; match: string; visits: number }> };

function AnalyticsPanel({ panel, range }: { panel: Panel; range: Range }) {
  return panel.query === 'analytics.funnels' ? <FunnelBlock panel={panel} range={range} /> : <PulseBlock panel={panel} range={range} />;
}

function PulseBlock({ panel, range }: { panel: Panel; range: Range }) {
  // Same query key as the Analytics view, so switching between them reuses the report.
  const q = useQuery({
    queryKey: ['pulse', SITE, range, {}],
    queryFn: () => get<Pulse>('analytics.pulse', { range }),
    staleTime: 30000,
    refetchInterval: range === 'today' ? 60000 : false,
  });
  const data = q.data;
  if (!data)
    return (
      <section className="pulse-block">
        <Head title={panel.title ?? 'Analytics'} />
        <Loading q={q} />
      </section>
    );
  const report = { data, range };
  switch (panel.block) {
    case 'activity':
      return <ActivityChart {...report} />;
    case 'pages':
      return <Pages {...report} />;
    case 'engagement':
      return <Engagement {...report} />;
    case 'hours':
      return <VisitHours {...report} />;
    case 'quality':
      return <Quality {...report} />;
    default:
      return panel.block && panel.block in dimensions ? <Reach {...report} dimension={panel.block as Dimension} /> : null;
  }
}

function FunnelBlock({ panel, range }: { panel: Panel; range: Range }) {
  const q = useQuery({
    queryKey: ['funnels', SITE, range],
    queryFn: () => get<Funnels>('analytics.funnels', { range }),
    staleTime: 60000,
  });
  const d = q.data;
  const title = panel.title ?? (panel.block === 'forms' ? 'Forms' : 'Funnel');
  if (!d)
    return (
      <section className="pulse-block">
        <Head title={title} note={panel.note} />
        <Loading q={q} />
      </section>
    );
  if (panel.block === 'forms')
    return (
      <section className="pulse-block">
        <Head title={title} note={panel.note} />
        <RankList
          first="Started"
          second="Sent"
          empty="No form activity in this period."
          lines={d.forms.forms.map((f) => ({ key: f.form, label: f.form, measure: f.started, value: int(f.started), extra: int(f.submitted) }))}
        />
      </section>
    );
  const funnels = [d.site, ...d.configured];
  return (
    <section className="pulse-block">
      <Head title={title} note={panel.note} />
      {funnels.map((f) => (
        <div key={f.name} className="funnel">
          {funnels.length > 1 && <h3>{f.name}</h3>}
          {f.steps.map((s, i) => {
            const first = f.steps[0]?.visits || 0;
            return (
              <div key={s.label + i} className="funnel-step" title={s.match}>
                <span>{s.label}</span>
                <span className="funnel-bar">
                  <i style={{ width: first ? (100 * s.visits) / first + '%' : 0 }} />
                </span>
                <b className="num">{int(s.visits)}</b>
                <small className={cx('num', i === 0 && 'invisible')}>{first ? pct(s.visits / first) : ''}</small>
              </div>
            );
          })}
        </div>
      ))}
    </section>
  );
}

