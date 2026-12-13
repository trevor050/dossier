import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight, RefreshCw, Search, X } from 'lucide-react';
import { ActivityChart, VisitHours } from '../components/ActivityChart';
import { ErrorNote, ListSkeleton } from '../components/ui';
import { get, SITE, useSiteVisits } from '../lib/api';
import { day, dayTime, int, pageLabel, plural, secs } from '../lib/format';
import {
  dimensions,
  type Dimension,
  audience,
  useDrilldown,
  clockHour,
  visitsUrl,
  weekdays,
  type Pulse,
} from '../lib/pulse';
import { go, href, patchQuery, useRoute } from '../lib/route';
import type { Range } from '../lib/types';
import { StoryList } from './Site';
import '../analytics.css';

type Report = { data: Pulse; range: Range };
type Line = {
  label: string;
  detail?: string;
  href: string;
  measure: number;
  value?: string;
  extra: string;
  last?: string;
};
type RankingProps = {
  title: string;
  first: string;
  second: string;
  third?: string;
  lines: Line[];
  empty: string;
  limit?: number;
  controls?: ReactNode;
  note?: string;
};

function Ranking({ title, first, second, third, lines, empty, limit = 8, controls, note }: RankingProps) {
  const [expanded, set] = useState(false);
  const max = Math.max(1, ...lines.map((l) => l.measure));
  return (
    <section className="pulse-block">
      <div className="rank-head">
        <h2>{title}</h2>
        {controls}
      </div>
      {note && <p className="subline">{note}</p>}
      {!lines.length ? (
        <p className="pulse-empty">{empty}</p>
      ) : (
        <>
          <div className="rank" data-cols={third ? 3 : 2}>
            <div className="rank-labels">
              <span />
              {first && <span>{first}</span>}
              <span>{second}</span>
              {third && <span>{third}</span>}
            </div>
            {lines.slice(0, expanded ? undefined : limit).map((row) => (
              <a key={row.href} href={row.href} className="rank-row">
                <span className="rank-name">
                  <i style={{ width: (100 * row.measure) / max + '%' }} />
                  <span>
                    {row.label}
                    {row.detail && <small>{row.detail}</small>}
                  </span>
                </span>
                <span>{row.value ?? int(row.measure)}</span>
                <span>{row.extra}</span>
                {third && <span>{row.last}</span>}
              </a>
            ))}
          </div>
          {lines.length > limit && (
            <button type="button" className="rank-more" aria-expanded={expanded} onClick={() => set(!expanded)}>
              {expanded ? 'Show fewer' : 'Show ' + lines.length + ' rows'}
            </button>
          )}
        </>
      )}
    </section>
  );
}

export function Reach({ data, range, dimension }: { dimension?: Dimension } & Report) {
  const visitsUrl = useDrilldown();
  const [picked, pick] = useState<Dimension>('sources');
  const active = dimension ?? picked;
  const [title, filter] = dimensions[active];
  return (
    <Ranking
      key={active}
      title={dimension ? title : 'Where visits came from'}
      first="Visits"
      second="Engaged"
      third="Goals"
      controls={
        !dimension && (
          <select
            aria-label="Group visits by"
            value={picked}
            onChange={(e) => pick(e.target.value as Dimension)}
          >
            {(Object.keys(dimensions) as Dimension[]).map((k) => (
              <option key={k} value={k}>
                {dimensions[k][0]}
              </option>
            ))}
          </select>
        )
      }
      note={dimension === 'networks' ? 'A network can represent an ISP, a school or an employer.' : undefined}
      empty={
        active === 'campaigns' ? 'No visits with a campaign tag in this period.' : 'No visits in this period.'
      }
      lines={data[active].map((r) => ({
        label: r.label,
        measure: r.visits,
        extra: int(r.engaged),
        last: int(r.conversions),
        href: visitsUrl(range, { [filter]: r.label }),
      }))}
    />
  );
}

export function Pages({ data, range }: { data: Pulse; range: Range }) {
  const visitsUrl = useDrilldown();
  const [sort, change] = useState('views');
  const rows = data.pages.slice();
  if (sort === 'seconds') rows.sort((a, b) => (b.seconds ?? -1) - (a.seconds ?? -1));
  if (sort === 'deep') rows.sort((a, b) => b.deep - a.deep);
  return (
    <Ranking
      title="Pages"
      first="Views"
      second="Median"
      third="30s+"
      empty="No page views recorded."
      controls={
        <select aria-label="Rank pages by" value={sort} onChange={(e) => change(e.target.value)}>
          <option value="views">Most viewed</option>
          <option value="seconds">Median time</option>
          <option value="deep">30s+ views</option>
        </select>
      }
      lines={rows.map((p) => ({
        label: p.label,
        measure: sort === 'deep' ? p.deep : sort === 'seconds' ? (p.seconds ?? 0) : p.views,
        value: int(p.views),
        extra: secs(p.seconds) || '—',
        last: int(p.deep),
        href: visitsUrl(range, { pg: p.path }),
      }))}
    />
  );
}

export function Engagement({ data, range, full = false }: Report & { full?: boolean }) {
  const visitsUrl = useDrilldown();
  const label = (path: string) => data.pages.find((p) => p.path === path)?.label || pageLabel(path);
  const actions = data.actions;
  const [selected, set] = useState('');
  const options = Array.from(new Map(actions.map((a) => [a.key, a.label])));
  return (
    <>
      <Ranking
        title="Actions"
        first="Events"
        second="Visits"
        limit={full ? 16 : 6}
        controls={
          options.length > 1 && (
            <select aria-label="Action type" value={selected} onChange={(e) => set(e.target.value)}>
              <option value="">All actions</option>
              {options.map(([key, name]) => (
                <option key={key} value={key}>
                  {name}
                </option>
              ))}
            </select>
          )
        }
        empty="No actions recorded for this period."
        note={full ? 'Repeated actions count as events. A visit counts once per row.' : undefined}
        lines={actions
          .filter((a) => !selected || a.key === selected)
          .map((a) => ({
            label: a.subjectLabel || a.label,
            detail: [a.subjectLabel && a.label, label(a.page)].filter(Boolean).join(' · '),
            measure: a.count,
            extra: int(a.visits),
            href: visitsUrl(range, { action: a.key, pg: a.page, subject: a.subject }),
          }))}
      />
      <Ranking
        title="Attention by section"
        first="Time"
        second="Visits"
        limit={full ? 16 : 6}
        note={full ? 'Total active time across visits with section timing.' : undefined}
        empty="No timed sections recorded for these visits."
        lines={data.sections.map((s) => ({
          label: s.label,
          detail: label(s.page),
          measure: s.seconds,
          value: secs(s.seconds),
          extra: int(s.visits),
          href: visitsUrl(range, { pg: s.page, area: s.key }),
        }))}
      />
    </>
  );
}

export function Quality({ data, range }: Report) {
  const visitsUrl = useDrilldown();
  const q = data.quality;
  return (
    <section className="pulse-block">
      <h2>Traffic quality</h2>
      <p className="subline">
        {int(q.included)} of {plural(q.total, 'visit')} included in analytics
      </p>
      {q.tiers.map((t) => (
        <a
          className="traffic-line"
          key={t.key}
          href={visitsUrl(range, { tier: t.key, mode: t.included ? undefined : 'excluded' })}
        >
          <span>
            <strong>{t.label}</strong>
            {t.reasons?.map((r) => (
              <small key={r.reason}>
                {r.reason} · {int(r.visits)}
              </small>
            ))}
          </span>
          <span>{t.included ? 'Included' : 'Filtered'}</span>
          <b className="num">{int(t.visits)}</b>
        </a>
      ))}
    </section>
  );
}

function Latest({ range }: { range: Range }) {
  const visitsUrl = useDrilldown();
  const recent = useSiteVisits(range, undefined, audience(useRoute().query), 0, range === 'today');
  return (
    <section className="pulse-block latest">
      <div className="rank-head">
        <h2>Latest visits</h2>
        <a className="inline-link" href={visitsUrl(range)}>
          All visits <ArrowUpRight size={14} />
        </a>
      </div>
      {recent.error ? (
        <ErrorNote error={recent.error} retry={() => void recent.refetch()} />
      ) : recent.data ? (
        <StoryList stories={recent.data.stories.slice(0, 5)} />
      ) : (
        <ListSkeleton rows={3} />
      )}
    </section>
  );
}

export function Analytics({ section, range }: { section: 'overview' | 'audience' | 'signals'; range: Range }) {
  const { query: params } = useRoute();
  const scope = audience(params);
  const client = useQueryClient();
  const visitsUrl = useDrilldown();
  const query = useQuery({
    queryKey: ['pulse', SITE, range, scope],
    queryFn: () => get<Pulse>('analytics.pulse', { range, ...scope }),
    staleTime: 30000,
    refetchInterval: range === 'today' ? 60000 : false,
  });
  const { data } = query;
  if (query.error) return <ErrorNote error={query.error} retry={() => void query.refetch()} />;
  if (!data) return <ListSkeleton rows={8} />;
  const excluded = data.quality.total - data.quality.included;
  const { current } = data;
  const report = { data, range };
  const earliest = data.firstData && data.firstData > data.from ? data.firstData : null;
  return (
    <div className="pulse">
      <div className="period">
        <div>
          {Object.keys(scope).length ? (
            <button
              className="active-scope"
              type="button"
              onClick={() => patchQuery({ by: null, match: null }, false)}
            >
              {params.get('match')}
              <X size={14} />
            </button>
          ) : (
            <select
              aria-label="Filter report by audience"
              value=""
              onChange={(e) => {
                if (!e.target.value) return;
                const [by, match] = JSON.parse(e.target.value);
                patchQuery({ by, match }, false);
              }}
            >
              <option value="">All traffic</option>
              {(Object.keys(dimensions) as Dimension[])
                .filter((k) => data[k].length > 0)
                .map((k) => (
                  <optgroup key={k} label={dimensions[k][0]}>
                    {data[k].map((d) => (
                      <option key={d.label} value={JSON.stringify([k, d.label])}>
                        {d.label} ({d.visits})
                      </option>
                    ))}
                  </optgroup>
                ))}
            </select>
          )}
          <span>
            {earliest
              ? 'Tracking since ' + day(earliest)
              : range === 'today'
                ? day(data.to)
                : day(data.from) + ' – ' + day(data.to)}
          </span>
          <span> · {data.tz.replaceAll('_', ' ')}</span>
        </div>
        <div>
          <a href={visitsUrl(range)}> {plural(current.visits, 'likely human visit')}</a>
          {excluded > 0 && (
            <>
              <span> · </span>
              <a href={visitsUrl(range, { mode: 'excluded' })}>{int(excluded)} filtered</a>
            </>
          )}
          <button
            type="button"
            disabled={query.isFetching}
            aria-label="Refresh analytics"
            title={'Updated ' + dayTime(data.to)}
            onClick={() => {
              void query.refetch();
              void client.invalidateQueries({queryKey:['site-visits', SITE, range]});
            }}
          >
            <RefreshCw size={13} className={query.isFetching ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>
      {data.truncated && (
        <p role="status" className="text-sm text-warn">
          This report reached a data limit. Choose a shorter range to see more detail.
        </p>
      )}
      {!data.firstData ? (
        <p className="pulse-empty">
          Waiting for the first visit. Check that the tracker is running on the site.
        </p>
      ) : !current.visits ? (
        <p className="pulse-empty">
          No likely human visits in this period.{' '}
          {excluded > 0 && (
            <a className="inline-link" href={visitsUrl(range, { mode: 'excluded' })}>
              Review filtered visits <ArrowUpRight size={14} />
            </a>
          )}
        </p>
      ) : section === 'overview' ? (
        <>
          <ActivityChart {...report} />
          <div className="pulse-columns">
            <Pages {...report} />
            <Reach {...report} />
            <Engagement {...report} />
            <VisitHours {...report} />
            <Quality {...report} />
          </div>
          <Latest range={range} />
        </>
      ) : (
        <>
          <div className="pulse-totals">
            {(
              [
                ['returning', 'Returning visits', 'returning'],
                ['engaged', 'Engaged visits', 'engaged'],
                ['conversions', 'Visits with a goal', 'converted'],
              ] as const
            ).map(([metric, label, mode]) => (
              <a key={mode} href={visitsUrl(range, { mode })}>
                <span>
                  {label}
                  <ArrowUpRight size={14} />
                </span>
                <b>{int(current[metric])}</b>
              </a>
            ))}
          </div>
          {section === 'audience' ? (
            <div className="pulse-columns">
              <Reach {...report} dimension="sources" />
              <Reach {...report} dimension="campaigns" />
              <VisitHours {...report} />
              <Reach {...report} dimension="places" />
              <Reach {...report} dimension="devices" />
              <Reach {...report} dimension="networks" />
              <Quality {...report} />
            </div>
          ) : (
            <div className="pulse-columns">
              <Engagement {...report} full />
              <Pages {...report} />
              <VisitHours {...report} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

const filterNames: Record<string, string> = {
  q: 'Search',
  pg: 'Page',
  src: 'Channel',
  page_group: 'Page group',
  path_id: 'Path',
  sid: 'Visit',
  org: 'Organization',
  bucket: 'Date',
  weekday: 'Day',
  hour: 'Hour',
  action: 'Action',
  subject: 'Item',
  area: 'Section',
  sourceLabel: 'Source',
  campaign: 'Campaign',
  place: 'Location',
  network: 'Network',
  device: 'Device',
  tier: 'Quality',
};
function label(key: string, value: string) {
  if (key === 'hour') return clockHour(Number(value));
  if (key === 'weekday') return weekdays[Number(value)];
  if (key === 'pg') return pageLabel(value);
  if (key === 'action' || key === 'subject') return value.replaceAll(/[_-]/g, ' ');
  return value;
}
const modes = [
  ['', 'Likely human'],
  ['engaged', 'Engaged'],
  ['returning', 'Returning'],
  ['converted', 'With a goal'],
  ['excluded', 'Filtered out'],
] as const;

export function VisitorLog({ range }: { range: Range }) {
  const { query } = useRoute();
  const mode = query.get('mode') || '';
  const offset = Math.max(0, Math.floor(Number(query.get('offset')) || 0));
  const filters: Record<string, string | undefined> = {};
  query.forEach((v, k) => {
    if (Object.hasOwn(filterNames, k) && v) filters[k] = v;
  });
  const segment = Object.entries(filters).find(([key]) => Object.values(dimensions).some((d) => d[1] === key));
  const group = segment && Object.keys(dimensions).find((k) => dimensions[k as Dimension][1] === segment[0]);
  const hrefFor = (p: Record<string, string | undefined>) => visitsUrl(range, { ...filters, mode, ...p });
  const visits = useSiteVisits(
    range,
    undefined,
    { ...filters, mode: mode || undefined, ...(mode === 'excluded' ? { qt: 'all', bots: '1' } : {}) },
    offset,
  );
  const { data } = visits;
  return (
    <div className="pulse">
      <div className="log-tools">
        <nav aria-label="Visit type">
          {modes.map(([key, name]) => (
            <a
              key={key}
              href={hrefFor({ mode: key, tier: undefined })}
              aria-current={mode === key ? 'page' : undefined}
            >
              {name}
            </a>
          ))}
        </nav>
        <form
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            go(hrefFor({ q: String(new FormData(e.currentTarget).get('q') || '').trim() }));
          }}
        >
          <Search size={15} />
          <input
            name="q"
            type="search"
            aria-label="Search visits"
            maxLength={200}
            placeholder="Page, city or source"
            defaultValue={filters.q}
          />
        </form>
      </div>
      {Object.keys(filters).length > 0 && (
        <div className="filter-list">
          {Object.entries(filters).map(([k, v]) => (
            <a href={hrefFor({ [k]: undefined, ...(k === 'action' ? { subject: undefined } : {}) })} key={k}>
              {filterNames[k]} · {label(k, v!)}
              <X size={13} />
            </a>
          ))}
          <a href={visitsUrl(range)}>Clear filters</a>
          {segment && group && (
            <a href={href('/site/overview', { r: range, by: group, match: segment[1] })}>
              View audience report
              <ArrowUpRight size={14} />
            </a>
          )}
        </div>
      )}
      {visits.error ? (
        <ErrorNote error={visits.error} retry={() => void visits.refetch()} />
      ) : !data ? (
        <ListSkeleton rows={6} />
      ) : (
        <>
          <div className="period">
            <div>
              <strong>{plural(data.total, 'visit')}</strong> · {plural(data.summary.people, 'person', 'people')}{' '}
              {data.summary.median_engaged != null &&
                ' · ' + secs(data.summary.median_engaged) + ' median attention'}
            </div>
            <div className="pager">
              {data.offset > 0 && (
                <a href={hrefFor({ offset: String(Math.max(0, data.offset - 40)) })}>
                  <ChevronLeft size={13} />
                  Previous
                </a>
              )}
              {data.total > 40 && (
                <span>
                  {data.offset + 1}–{data.offset + data.stories.length} of {int(data.total)}
                </span>
              )}
              {data.offset + 40 < data.total && (
                <a href={hrefFor({ offset: String(data.offset + 40) })}>
                  Next
                  <ChevronRight size={13} />
                </a>
              )}
            </div>
          </div>
          {data.truncated && (
            <p className="text-warn">Some visit details were omitted. Choose a shorter period.</p>
          )}
          <StoryList stories={data.stories} open={!!filters.sid} />
          <a className="inline-link mt-6" href={href('/site/raw', { r: range, t: 'sources' })}>
            Raw tables <ArrowUpRight size={14} />
          </a>
        </>
      )}
    </div>
  );
}
