import { ChevronRight } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { DailyBars } from '../components/DailyBars';
import { Button, Empty, ErrorNote, ListSkeleton, Segmented, Skeleton, cx } from '../components/ui';
import { useAcquisition, useContent, useOverview, useQuality, useVisits } from '../lib/api';
import { useGraph, useLinkCodes } from '../lib/data';
import { TZ, ago, cleanLabel, clock, dayTime, int, pageLabel, pct, plural, secs, sourceLabel } from '../lib/format';
import { patchQuery, useRoute } from '../lib/route';
import type { Range, Story } from '../lib/types';

const SECTIONS = [
  { id: 'visits', label: 'Visits' },
  { id: 'pages', label: 'Pages' },
  { id: 'sources', label: 'Sources' },
  { id: 'quality', label: 'Speed' },
] as const;
type Section = (typeof SECTIONS)[number]['id'];

/** Raw tables. Embedded under Site > Raw (`#/site/raw?t=sources|pages|quality`). */
export function Explore({ section, embedded, siteRange }: { section: string | undefined; embedded?: boolean; siteRange?: Range }) {
  const route = useRoute();
  const range = siteRange ?? ((route.query.get('r') as Range) || '30d');
  const sections = embedded ? SECTIONS.filter((s) => s.id !== 'visits') : SECTIONS;
  const sec: Section = (sections.find((s) => s.id === section)?.id ?? sections[0]!.id) as Section;
  const hrefOf = (id: string) => (embedded ? `#/site/raw?t=${id}&r=${range}` : `#/explore/${id}${range !== '30d' ? `?r=${range}` : ''}`);
  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Raw tables" className="flex gap-1 overflow-x-auto [scrollbar-width:none]">
          {sections.map((s) => (
            <a
              key={s.id}
              href={hrefOf(s.id)}
              aria-current={sec === s.id ? 'page' : undefined}
              className={cx('rounded-[var(--radius-input)] px-3 py-1.5 whitespace-nowrap', embedded ? 'text-sm' : 'text-md', sec === s.id ? (embedded ? 'font-semibold text-ink underline decoration-ink underline-offset-6' : 'bg-paper-2 font-semibold') : 'text-muted hover:text-ink')}
            >
              {s.label}
            </a>
          ))}
        </nav>
        {!embedded && <Segmented<Range>
          label="Date range"
          value={range}
          onChange={(v) => patchQuery({ r: v === '30d' ? null : v })}
          options={[
            { value: 'today', label: 'Today' },
            { value: '7d', label: '7 days' },
            { value: '30d', label: '30 days' },
            { value: '90d', label: '90 days' },
          ]}
        />}
      </div>
      {sec === 'visits' && <Visits range={range} />}
      {sec === 'pages' && <Pages range={range} />}
      {sec === 'sources' && <Sources range={range} />}
      {sec === 'quality' && <Speed range={range} />}
      {!__DOSSIER_EMBED__ && <p className="mt-12 text-sm text-muted">
        Funnels, flows, section attention, audience and raw tables are still in the{' '}
        <a className="link" href={import.meta.env.DEV ? '/api/admin?ui=classic' : '?ui=classic'}>
          classic dashboard
        </a>
        .
      </p>}
    </div>
  );
}

function Visits({ range }: { range: Range }) {
  const route = useRoute();
  const sid = route.query.get('sid') ?? undefined;
  const [q, setQ] = useState(route.query.get('q') ?? '');
  const [offset, setOffset] = useState(0);
  const overview = useOverview(range);
  const engagedOnly = route.query.get('qt') === 'engaged';
  const visits = useVisits(range, { sid, q: route.query.get('q') ?? undefined, qt: engagedOnly ? 'engaged' : undefined, offset });
  const { sends } = useGraph();
  const markers = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of sends) if (s.sent_at) m.set(localDay(s.sent_at), (m.get(localDay(s.sent_at)) ?? 0) + 1);
    return [...m].map(([key, n]) => ({ key, label: `${plural(n, 'outreach email')} sent` }));
  }, [sends]);
  const k = overview.data?.kpis;

  return (
    <div className="grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,1fr)_280px]">
      <div className="min-w-0">
        <h1 className="sr-only">Visits</h1>
        {overview.error ? (
          <ErrorNote error={overview.error} retry={() => void overview.refetch()} />
        ) : !k ? (
          <Skeleton className="h-[180px] w-full" />
        ) : k.visits === 0 ? (
          <Empty title="No visits in this range.">Try a longer range.</Empty>
        ) : (
          <>
            <p className="mb-5 text-lg leading-snug">
              <span className="num font-semibold">{int(k.visits)}</span> likely-human visits from about <span className="num">{int(k.people)}</span> people.{' '}
              <span className="num font-semibold">{k.conversions}</span> converted.
            </p>
            {range !== 'today' && (
              <DailyBars
                title="Visits per day"
                data={overview.data!.trend.map((d) => ({ key: d.key, value: d.visits, sub: d.conversions }))}
                markers={markers}
                subUnit="conversion"
              />
            )}
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-bar" /> Visits
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-viz-conv" /> Converted
              </span>
              {markers.length > 0 && (
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-px bg-ink-2" /> Outreach sent
                </span>
              )}
            </div>
          </>
        )}

        <div className="mt-10 mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-medium">{sid ? 'One visit' : 'Latest visits'}</h2>
          {sid ? (
            <a href="#/site/visits" className="link text-sm text-muted">
              Show all visits
            </a>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
            <Segmented<'all' | 'engaged'>
              label="Which visits"
              value={engagedOnly ? 'engaged' : 'all'}
              onChange={(v) => {
                setOffset(0);
                patchQuery({ qt: v === 'engaged' ? 'engaged' : null });
              }}
              options={[
                { value: 'all', label: 'All' },
                { value: 'engaged', label: 'Engaged' },
              ]}
            />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setOffset(0);
                patchQuery({ q: q || null });
              }}
            >
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                type="search"
                name="q"
                aria-label="Search visits by page, network or place"
                placeholder="Page, network or place"
                className="h-9 w-52 rounded-[var(--radius-input)] border border-rule-2 bg-cotton px-3 text-sm outline-none placeholder:text-faint focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--color-focus)]"
              />
            </form>
            </div>
          )}
        </div>
        {visits.error ? (
          <ErrorNote error={visits.error} retry={() => void visits.refetch()} />
        ) : visits.isPending ? (
          <ListSkeleton />
        ) : visits.data.stories.length === 0 ? (
          <Empty title="No visits match." />
        ) : (
          <>
            <ul className="divide-y divide-rule border-y border-rule">
              {visits.data.stories.map((s) => (
                <StoryRow key={s.sid} s={s} open={!!sid} />
              ))}
            </ul>
            {!sid && visits.data.total > offset + visits.data.stories.length && (
              <div className="mt-4 flex items-center gap-3 text-sm text-muted">
                <Button size="sm" onClick={() => setOffset(offset + visits.data.stories.length)}>
                  Older visits
                </Button>
                {offset > 0 && (
                  <Button size="sm" variant="ghost" onClick={() => setOffset(0)}>
                    Back to latest
                  </Button>
                )}
                <span>
                  {offset + 1} to {offset + visits.data.stories.length} of {int(visits.data.total)}
                </span>
              </div>
            )}
          </>
        )}
      </div>
      <aside className="flex min-w-0 flex-col gap-8 text-sm">
        {k && k.visits > 0 && (
          <dl className="grid grid-cols-[1fr_auto] gap-y-1.5">
            <Stat k="Median engaged time" v={secs(k.median_engaged)} />
            <Stat k="Pages per visit" v={visits.data ? visits.data.summary.pages_per_visit.toFixed(1) : ''} />
            <Stat k="Left after one page" v={pct(k.bounce_rate)} />
          </dl>
        )}
        {overview.data && overview.data.conversions.length > 0 && (
          <div>
            <h2 className="mb-2 font-medium">Conversions</h2>
            <dl className="grid grid-cols-[1fr_auto] gap-y-1.5">
              {overview.data.conversions.map((c) => (
                <Stat key={c.type} k={c.label} v={String(c.visits)} />
              ))}
            </dl>
          </div>
        )}
      </aside>
    </div>
  );
}

const localDay = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });

const Stat = ({ k, v }: { k: string; v: ReactNode }) => (
  <>
    <dt className="text-muted">{k}</dt>
    <dd className="num text-right">{v}</dd>
  </>
);

function StoryRow({ s, open: initial }: { s: Story; open: boolean }) {
  const codes = useLinkCodes();
  const [open, setOpen] = useState(initial);
  const pages = s.steps.filter((x) => x.kind === 'page');
  const trail = dedupeRuns(pages.map((p) => (p.kind === 'page' ? p.label || pageLabel(p.path) : '')));
  const who = s.who.name ?? s.who.org ?? null;
  const device = (s.who.device ?? '').split(' · ').reverse().join(', ');
  const meta = [who ? null : 'Unknown network', s.who.place, device, sourceLabel(s.source.label, codes), s.engaged != null ? `${secs(s.engaged)} engaged` : null, s.who.returning ? 'returning' : null].filter(Boolean).join(', ');
  return (
    <li className="py-3">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-4 text-left">
        <span className="min-w-0">
          {who && <span className="block truncate font-semibold">{who}</span>}
          <span className="flex min-w-0 flex-wrap items-center gap-x-1 font-medium">
            {trail.slice(0, 6).map((t, i) => (
              <span key={i} className="flex items-center gap-1">
                {i > 0 && <ChevronRight size={12} aria-hidden className="text-faint" />}
                <span className="truncate">{t}</span>
              </span>
            ))}
            {trail.length > 6 && <span className="font-normal text-faint">+{trail.length - 6}</span>}
            {s.conversions.length > 0 && <span className="ml-1 text-sm font-medium text-accent-2">{s.conversions.join(', ')}</span>}
          </span>
          <span className="mt-0.5 block text-sm text-muted">{meta}</span>
        </span>
        <span className="text-right text-xs text-muted" title={dayTime(s.start)}>
          {ago(s.start)}
        </span>
      </button>
      {open && (
        <ol className="mt-3 ml-1 flex flex-col gap-1 border-l border-rule pl-4 text-sm">
          {s.steps.map((x, i) => (
            <li key={i} className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] gap-3">
              <span className="num text-xs leading-5 text-faint">{clock(x.ts)}</span>
              <span className={cx('min-w-0 break-words', x.kind === 'event' && 'text-muted', x.kind === 'event' && x.conversion && 'font-medium text-accent-2')}>
                {x.kind === 'page' ? x.label || x.path : cleanLabel(`${x.label}${x.detail ? `: ${x.detail}` : ''}`)}
              </span>
              <span className="num text-xs leading-5 text-muted">{x.kind === 'page' ? `${secs(x.seconds)}${x.scroll != null ? `, ${x.scroll}%` : ''}` : ''}</span>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function dedupeRuns(xs: string[]) {
  return xs.filter((x, i) => x && x !== xs[i - 1]);
}

function Pages({ range }: { range: Range }) {
  const { data, isPending, error, refetch } = useContent(range);
  const route = useRoute();
  const focus = route.query.get('pg');
  if (error) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (isPending) return <ListSkeleton />;
  const rows = data.pages.slice(0, 40);
  const max = Math.max(1, ...rows.map((r) => r.views));
  return (
    <div className="max-w-[920px]">
      <h1 className="sr-only">Pages</h1>
      <p className="mb-4 text-sm text-muted">Where visits end matters more than where they start. Bars are views; the share is how many visits ended on that page.</p>
      <Table
        head={['Page', 'Views', 'Ends visit', 'Engaged', 'Converted here']}
        align={['left', 'right', 'right', 'right', 'right']}
        rows={rows.map((r) => ({
          key: r.path,
          focus: focus === r.path,
          cells: [
            <span className="block min-w-0">
              <span className="block truncate font-medium">{pageLabel(r.path)}</span>
              <span className="relative mt-1 block h-1 rounded-full bg-paper-3">
                <span className="absolute inset-y-0 left-0 rounded-full bg-bar" style={{ width: `${(r.views / max) * 100}%` }} />
              </span>
            </span>,
            int(r.views),
            <span className={cx(r.exit_rate >= 0.6 && r.views >= 30 && 'font-medium text-bad')}>{pct(r.exit_rate)}</span>,
            secs(r.median_engaged),
            r.conversions_here || <span className="text-faint">0</span>,
          ],
        }))}
      />
    </div>
  );
}

function Sources({ range }: { range: Range }) {
  const { data, isPending, error, refetch } = useAcquisition(range);
  if (error) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (isPending) return <ListSkeleton />;
  return (
    <div className="max-w-[920px]">
      <h1 className="sr-only">Sources</h1>
      <Table
        head={['Channel', 'Visits', 'Engaged', 'Converted']}
        align={['left', 'right', 'right', 'right']}
        rows={data.channels.map((c) => ({
          key: c.channel,
          cells: [
            <span className="font-medium">{c.channel}</span>,
            int(c.visits),
            c.visits < 20 ? <span className="text-muted">{Math.round(c.engaged_rate * c.visits)} of {c.visits}</span> : pct(c.engaged_rate),
            <span>
              {c.conversions}
              <span className="text-muted"> of {c.visits}</span>
            </span>,
          ],
        }))}
      />
      <details className="mt-8">
        <summary className="cursor-pointer text-sm text-muted hover:text-ink">All sources ({data.sources.length})</summary>
        <div className="mt-3">
          <Table
            head={['Source', 'Channel', 'Visits', 'Converted']}
            align={['left', 'left', 'right', 'right']}
            rows={data.sources.map((s) => ({ key: `${s.channel}:${s.source}`, cells: [s.source, s.channel, int(s.visits), s.conversions] }))}
          />
        </div>
      </details>
    </div>
  );
}

function Speed({ range }: { range: Range }) {
  const { data, isPending, error, refetch } = useQuality(range);
  if (error) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (isPending) return <ListSkeleton />;
  const names: Record<string, string> = { LCP: 'Main content visible', INP: 'Response to a tap or click', CLS: 'Layout shift', FCP: 'First paint', TTFB: 'Server response' };
  const fmt = (m: string, v: number | null) => (v == null ? '' : m === 'CLS' ? v.toFixed(2) : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`);
  const few = data.vitals.every((v) => v.samples < 20);
  return (
    <div className="max-w-[720px]">
      <h1 className="sr-only">Speed</h1>
      {few && <p className="mb-4 text-sm text-warn">Fewer than 20 page loads measured; treat these as a rough read.</p>}
      <Table
        head={['Measure', 'Slowest quarter', 'Target', 'Loads']}
        align={['left', 'right', 'right', 'right']}
        rows={data.vitals.map((v) => ({
          key: v.metric,
          cells: [
            <span>
              <span className="font-medium">{names[v.metric] ?? v.metric}</span> <span className="text-faint">{v.metric}</span>
            </span>,
            <span className={cx(v.p75 != null && v.p75 > v.poor ? 'font-medium text-bad' : v.p75 != null && v.p75 > v.good ? 'text-warn' : '')}>{fmt(v.metric, v.p75)}</span>,
            <span className="text-muted">{fmt(v.metric, v.good)}</span>,
            v.samples,
          ],
        }))}
      />
    </div>
  );
}

function Table({ head, rows, align }: { head: string[]; align: Array<'left' | 'right'>; rows: Array<{ key: string; cells: ReactNode[]; focus?: boolean }> }) {
  if (rows.length === 0) return <Empty title="No data for this range." />;
  return (
    <div className="-mx-4 overflow-x-auto px-4">
      <table className="w-full min-w-[480px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-rule-2 text-muted">
            {head.map((h, i) => (
              <th key={h} scope="col" className={cx('py-2 font-normal whitespace-nowrap', i === 0 ? 'sticky left-0 bg-paper pr-4' : 'pl-4', align[i] === 'right' ? 'text-right' : 'text-left')}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={cx('border-b border-rule', r.focus && 'bg-accent-wash')}>
              {r.cells.map((c, i) => (
                <td key={i} className={cx('py-2.5 align-top', i === 0 ? 'sticky left-0 max-w-[9.5rem] bg-paper pr-4 shadow-[1px_0_0_var(--color-rule)] sm:max-w-[16rem] sm:shadow-none' : 'num pl-4 whitespace-nowrap', align[i] === 'right' ? 'text-right' : 'text-left', r.focus && i === 0 && 'bg-accent-wash')}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
