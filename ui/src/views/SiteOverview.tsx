import { ChartNoAxesColumn, ChevronRight, MousePointerClick, Target } from 'lucide-react';
import type { ReactNode } from 'react';
import { TrendChart } from '../components/TrendChart';
import { Empty, ErrorNote, ListSkeleton, cx } from '../components/ui';
import { useAcquisition, useAllVisits, useContent, useOverview } from '../lib/api';
import { useLinkCodes } from '../lib/data';
import { int, pageLabel, plural, secs, sourceLabel } from '../lib/format';
import { delta, type Delta } from '../lib/delta';
import type { Range, Story } from '../lib/types';
import { StoryList } from './Site';

const PERIOD: Record<Range, string> = { today: 'Today', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', all: 'All time' };
/** What the deltas compare against (today: yesterday up to the same time of day). */
const VERSUS: Record<Range, string> = { today: 'same time yesterday', '7d': 'previous 7 days', '30d': 'previous 30 days', '90d': 'previous 90 days', all: '' };
/** What the chart's dashed line shows. */
const PREV_LINE: Record<Range, string> = { today: 'yesterday', '7d': 'previous 7 days', '30d': 'previous 30 days', '90d': 'previous 90 days', all: '' };

/** How the site was used in a period: headline counts, the days, what people read and did, who they were, every visit. */
export function SiteOverview({ range, seg, keep }: { range: Range; seg?: string; keep: (x?: Record<string, string>) => string }) {
  const overview = useOverview(range, seg);
  const visits = useAllVisits(range, seg);
  const content = useContent(range, seg);
  const sources = useAcquisition(range, seg);
  const codes = useLinkCodes();

  if (overview.error) return <ErrorNote error={overview.error} retry={() => void overview.refetch()} />;
  if (overview.isPending) return <ListSkeleton rows={6} />;
  const k = overview.data.kpis;
  const p = overview.data.prev;
  const series = overview.data.series;
  const stories = visits.data?.stories ?? [];

  return (
    <div className="max-w-[1100px]">
      <h1 className="sr-only">Site overview</h1>
      <p className="mb-4 text-sm text-muted">
        {PERIOD[range]}, likely-human visits{p ? `, compared with the ${VERSUS[range]}` : ''}
      </p>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi label="Visits" value={int(k.visits)} delta={delta(k, p, 'visits')} />
        <Kpi label="People" value={int(k.people)} delta={delta(k, p, 'people')} />
        <Kpi label="Page views" value={int(k.pageviews)} delta={delta(k, p, 'pageviews')} />
        <Kpi label="Median time" value={k.median_engaged == null ? '–' : secs(k.median_engaged)} delta={delta(k, p, 'median_engaged')} />
        <Kpi label="Conversions" value={int(k.conversions)} accent={k.conversions > 0} delta={delta(k, p, 'conversions')} />
      </dl>
      {series && series.keys.length > 1 && (k.visits > 0 || (series.prev ?? []).some(Boolean)) && (
        <section className="mt-6" aria-label="Trend">
          <TrendChart series={series} prevLabel={PREV_LINE[range]} />
        </section>
      )}
      <div className="mt-6 border-b border-rule" />

      {k.visits === 0 ? (
        <div className="mt-8">
          <Empty icon={ChartNoAxesColumn} title={range === 'today' ? 'No visits yet today.' : 'No visits in this range.'}>
            Try a longer range.
          </Empty>
        </div>
      ) : (
        <>
          <div className="mt-8 grid gap-x-12 gap-y-10 lg:grid-cols-2">
            <Section title="What people read">
              {content.isPending ? (
                <ListSkeleton rows={4} />
              ) : (
                <Rows
                  head={['Page', 'Views', 'Median time']}
                  rows={(content.data?.pages ?? []).slice(0, 8).map((p) => ({
                    key: p.path,
                    href: `#/site/page${keep({ p: p.path })}`,
                    cells: [pageLabel(p.path), int(p.views), p.median_engaged == null ? '–' : secs(p.median_engaged)],
                  }))}
                />
              )}
            </Section>
            <Section title="Where they came from">
              {sources.isPending ? (
                <ListSkeleton rows={4} />
              ) : (
                <Rows
                  head={['Source', 'Visits', 'Converted']}
                  rows={(sources.data?.sources ?? []).slice(0, 8).map((s) => ({
                    key: `${s.channel}:${s.source}`,
                    cells: [!s.source || s.source === '(direct)' || s.source.toLowerCase() === s.channel.toLowerCase() ? s.channel : sourceLabel(`${s.channel}: ${s.source}`, codes), int(s.visits), int(s.conversions)],
                  }))}
                />
              )}
            </Section>
            <Section title="What they did" icon={<MousePointerClick size={16} strokeWidth={1.5} aria-hidden className="text-muted" />}>
              <Actions stories={stories} pending={visits.isPending} conversions={overview.data.conversions} />
            </Section>
            <Section title="Who" icon={<Target size={16} strokeWidth={1.5} aria-hidden className="text-muted" />}>
              <Who stories={stories} pending={visits.isPending} />
            </Section>
          </div>

          <section className="mt-10">
            <h2 className="mb-2 font-medium">Every visit, newest first</h2>
            {visits.error ? <ErrorNote error={visits.error} retry={() => void visits.refetch()} /> : visits.isPending ? <ListSkeleton rows={5} /> : <StoryList stories={stories} />}
          </section>
        </>
      )}
    </div>
  );
}

function Kpi({ label, value, accent, delta: d }: { label: string; value: string; accent?: boolean; delta?: Delta | null }) {
  return (
    <div>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className={cx('num mt-1 text-2xl font-semibold tracking-[-0.02em]', accent && 'text-accent-2')}>{value}</dd>
      {d && <dd className={cx('num mt-0.5 text-xs', d.dir === 'up' ? 'text-good' : d.dir === 'down' ? 'text-bad' : 'text-muted')}>{d.text}</dd>}
    </div>
  );
}

function Section({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <h2 className="mb-2 flex items-center gap-1.5 font-medium">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}

function Rows({ head, rows }: { head: [string, string, string]; rows: Array<{ key: string; href?: string; cells: [string, string, string] }> }) {
  if (!rows.length) return <p className="text-sm text-muted">Nothing in this range.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-xs text-muted">
          <th className="pb-1.5 font-normal">{head[0]}</th>
          <th className="pb-1.5 text-right font-normal">{head[1]}</th>
          <th className="pb-1.5 text-right font-normal">{head[2]}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-rule border-y border-rule">
        {rows.map((r) => (
          <tr key={r.key}>
            <td className="max-w-0 truncate py-2 pr-3">
              {r.href ? (
                <a className="link inline-flex items-center gap-1" href={r.href}>
                  {r.cells[0]}
                  <ChevronRight size={13} aria-hidden className="text-faint" />
                </a>
              ) : (
                r.cells[0]
              )}
            </td>
            <td className="num py-2 text-right">{r.cells[1]}</td>
            <td className="num py-2 pl-3 text-right text-muted">{r.cells[2]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Conversions from the server totals, then every other click or action grouped by what was clicked. */
function Actions({ stories, pending, conversions }: { stories: Story[]; pending: boolean; conversions: Array<{ type: string; label: string; visits: number }> }) {
  if (pending) return <ListSkeleton rows={4} />;
  const byLabel = new Map<string, { label: string; visits: Set<string>; conversion: boolean }>();
  for (const s of stories)
    for (const e of s.steps) {
      // 'visit' is the importer's landing marker, not something the visitor did.
      if (e.kind !== 'event' || e.type === 'visit' || e.label === 'Visit') continue;
      const label = e.detail ? `${e.label}: ${e.detail}` : e.label;
      const row = byLabel.get(label) ?? { label, visits: new Set<string>(), conversion: e.conversion };
      row.visits.add(s.sid);
      byLabel.set(label, row);
    }
  const actions = [...byLabel.values()].filter((a) => !a.conversion).sort((a, b) => b.visits.size - a.visits.size).slice(0, 10);
  if (!conversions.length && !actions.length) return <p className="text-sm text-muted">No clicks, scans, forms or chats in this range.</p>;
  return (
    <ul className="divide-y divide-rule border-y border-rule text-sm">
      {conversions.map((c) => (
        <li key={c.type} className="flex items-baseline gap-3 py-2">
          <span className="min-w-0 flex-1 truncate font-medium text-accent-2">{c.label}</span>
          <span className="num shrink-0">{plural(c.visits, 'visit')}</span>
        </li>
      ))}
      {actions.map((a) => (
        <li key={a.label} className="flex items-baseline gap-3 py-2">
          <span className="min-w-0 flex-1 truncate">{a.label}</span>
          <span className="num shrink-0 text-muted">{plural(a.visits.size, 'visit')}</span>
        </li>
      ))}
    </ul>
  );
}

/** Named people and organizations first, then places; anonymous visits counted, never listed. */
function Who({ stories, pending }: { stories: Story[]; pending: boolean }) {
  if (pending) return <ListSkeleton rows={4} />;
  const groups = new Map<string, { label: string; note: string | null; visits: number; returning: number }>();
  let anonymous = 0;
  for (const s of stories) {
    // A country alone says nothing about who it was; a city or a named network does.
    const place = s.who.place && s.who.place.includes(',') ? s.who.place : null;
    const label = s.who.name ?? s.who.org ?? place;
    if (!label) {
      anonymous++;
      continue;
    }
    const segment = s.who.segment_label && !/unknown/i.test(s.who.segment_label) ? s.who.segment_label : null;
    const g = groups.get(label) ?? { label, note: s.who.name ? s.who.org : (s.who.org && place ? place : segment), visits: 0, returning: 0 };
    g.visits++;
    if (s.who.returning) g.returning++;
    groups.set(label, g);
  }
  const rows = [...groups.values()].sort((a, b) => b.visits - a.visits).slice(0, 10);
  return (
    <div className="text-sm">
      {rows.length ? (
        <ul className="divide-y divide-rule border-y border-rule">
          {rows.map((g) => (
            <li key={g.label} className="flex items-baseline gap-3 py-2">
              <span className="min-w-0 flex-1 truncate">
                {g.label}
                {g.note && <span className="text-muted"> · {g.note}</span>}
                {g.returning > 0 && <span className="text-muted"> · {g.returning === g.visits ? 'returning' : `${g.returning} returning`}</span>}
              </span>
              <span className="num shrink-0 text-muted">{plural(g.visits, 'visit')}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted">No visit had a known organization or place.</p>
      )}
      {anonymous > 0 && <p className="mt-2 text-muted">{plural(anonymous, 'visit')} from networks with no name or place.</p>}
    </div>
  );
}
