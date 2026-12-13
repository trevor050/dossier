import { useEffect, useState } from 'preact/hooks';
import { useApi } from '../lib.js';
import { dashboard } from '../config.js';
import { registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';
import { Chips, dur, Empty, Loading, N, RangeLine, Story, type StoryData } from '../ui.js';
import type { VisitsData } from './types.js';

const GROUPS: Array<[string, string]> = [
  ['none', 'Each visit'],
  ['org', 'Organization'],
  ['segment', 'Segment'],
  ['source', 'Source'],
  ['landing', 'Landing page'],
  ['interest', 'Interest'],
];

const QUICK: Array<[string, string]> = [
  ['', 'Everyone'],
  ['target', 'Target orgs'],
  ['converted', 'Converted'],
  ['returning', 'Returning'],
  ['via-campaign', 'Campaigns'],
];

/**
 * Visits: every visit as a story, newest first. Filter by segment, organization, page or
 * text; group to see which organizations, sources or landing pages behave alike.
 */
function VisitsView({ ctx }: { ctx: ViewContext }) {
  const h = ctx.hash;
  const group = h.group ?? 'none';
  const [q, setQ] = useState(h.q ?? '');
  const [offset, setOffset] = useState(0);
  const [pages, setPages] = useState<StoryData[]>([]);
  useEffect(() => {
    const t = setTimeout(() => go({ q: q || null }, { replace: true, keep: true }), 300);
    return () => clearTimeout(t);
  }, [q]);
  const params = { ...ctx.query, q: h.q, org: h.org, pg: h.pg, src: h.src, group: group === 'none' ? undefined : group, offset };
  const { data, error, loading } = useApi<VisitsData>('analytics.visits', params);
  // Paging appends; any other change starts over.
  const key = JSON.stringify({ ...params, offset: 0, refresh: 0 });
  useEffect(() => {
    setOffset(0);
    setPages([]);
  }, [key]);
  useEffect(() => {
    if (data && offset > 0) setPages((p) => [...p, ...data.stories.filter((s) => !p.some((x) => x.sid === s.sid))]);
  }, [data]);
  if (error) return <p class="error">{error.message}</p>;
  const tz = data?.window.tz ?? 'UTC';
  const stories = offset ? pages : (data?.stories ?? []);
  const filters = [
    h.org && { key: 'org', label: `Organization: ${h.org}` },
    h.pg && { key: 'pg', label: `Saw ${h.pg}` },
    h.src && { key: 'src', label: `Source: ${h.src}` },
  ].filter(Boolean) as Array<{ key: string; label: string }>;
  return (
    <>
      {data && <RangeLine w={data.window} />}
      <div class="toolbar">
        <input class="search" type="search" placeholder="Search pages, organizations, places, sources" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Search visits" />
        <label class="inline-field">
          Group by
          <select class="pick" value={group} onChange={(e) => go({ group: (e.target as HTMLSelectElement).value === 'none' ? null : (e.target as HTMLSelectElement).value }, { keep: true })}>
            {GROUPS.map(([k, l]) => (
              <option value={k}>{l}</option>
            ))}
          </select>
        </label>
      </div>
      <Chips label="Quick segments" value={ctx.segment} options={QUICK.filter(([key]) => dashboard.outreach || key !== 'target')} onPick={(v) => go({ seg: v || null }, { keep: true })} />
      {filters.length > 0 && (
        <p class="active-filters">
          {filters.map((f) => (
            <button type="button" class="filter-pill" onClick={() => go({ [f.key]: null }, { keep: true })} aria-label={`Remove filter ${f.label}`}>
              {f.label} ×
            </button>
          ))}
        </p>
      )}
      {!data ? (
        <Loading />
      ) : (
        <>
          <p class="summary">
            <b>{N(data.summary.visits)}</b> {data.summary.visits === 1 ? 'visit' : 'visits'} from about <b>{N(data.summary.people)}</b> {data.summary.people === 1 ? 'person' : 'people'} · median engaged{' '}
            <b>{dur(data.summary.median_engaged)}</b> · {data.summary.pages_per_visit != null ? `${data.summary.pages_per_visit.toFixed(1)} pages per visit` : ''} · <b>{N(data.summary.converted)}</b> converted
          </p>
          {data.groups ? (
            data.groups.length ? (
              <div class="groups">
                {data.groups.map((g) => (
                  <section class="group">
                    <header>
                      <h3>{g.label}</h3>
                      <span class="dim">
                        {N(g.visits)} {g.visits === 1 ? 'visit' : 'visits'} · {N(g.people)} {g.people === 1 ? 'person' : 'people'} · {dur(g.median_engaged)} median · {N(g.converted)} converted
                      </span>
                      {group === 'org' && g.label !== '(unknown network)' && (
                        <a class="group-link" href={link({ org: g.label, group: null }, true)}>
                          All {N(g.visits)} →
                        </a>
                      )}
                    </header>
                    {g.stories.map((s) => (
                      <Story s={s as StoryData} tz={tz} compact />
                    ))}
                  </section>
                ))}
              </div>
            ) : (
              <Empty>No visits match.</Empty>
            )
          ) : stories.length ? (
            <>
              <div class="stories">
                {stories.map((s) => (
                  <Story s={s as StoryData} tz={tz} />
                ))}
              </div>
              {stories.length < data.total && (
                <button type="button" class="more" disabled={loading} onClick={() => {
                  if (!offset) setPages(data.stories as StoryData[]);
                  setOffset(stories.length);
                }}>
                  {loading ? 'Loading…' : `Show more (${N(data.total - stories.length)} left)`}
                </button>
              )}
            </>
          ) : (
            <Empty>No visits match{ctx.segment || filters.length || h.q ? ' these filters' : ' in this range'}.</Empty>
          )}
        </>
      )}
    </>
  );
}

registerView({ id: 'visits', label: 'Visits', order: 15, component: VisitsView });
