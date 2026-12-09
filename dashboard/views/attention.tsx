import { useState } from 'preact/hooks';
import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';
import { BarList, dayLabel, dur, Empty, Loading, N, pct, RangeLine, Section, Table, Term } from '../ui.js';
import type { AttentionData, PageData } from './types.js';

type StripData = AttentionData['strips'][number];
type Sections = { n: number; sections: Array<{ key: string; label: string; seen_share: number; change: number | null; median_seconds: number | null; attention_share: number | null }> };

/**
 * Section attention for one page as a heat column (the page, top to bottom, tinted by how
 * many readers reached each section) next to the readable list. Drops of 10+ points are red.
 */
export function AttentionStrip({ data, compact = false }: { data: Sections; compact?: boolean }) {
  const list = compact ? data.sections.slice(0, 8) : data.sections;
  return (
    <div class={`strip ${compact ? 'compact' : ''}`}>
      <div class="heat" aria-hidden="true">
        {list.map((s) => (
          <i style={{ flexGrow: Math.max(0.6, (s.attention_share ?? 0) * 10), opacity: 0.18 + 0.82 * s.seen_share }} title={`${s.label}: seen by ${pct(s.seen_share)}`} />
        ))}
      </div>
      <ol class="sections">
        {list.map((s) => (
          <li>
            <span class="s-label">{s.label}</span>
            <span class="s-bar">
              <i style={{ width: `${Math.round(s.seen_share * 100)}%` }} />
            </span>
            <span class="s-seen">{pct(s.seen_share)}</span>
            <span class={`s-change ${s.change != null && s.change <= -0.1 ? 'bad' : ''}`}>{s.change == null ? '' : `${s.change > 0 ? '+' : s.change < 0 ? '−' : '±'}${Math.abs(Math.round(s.change * 100))}`}</span>
            {!compact && <span class="s-time">{dur(s.median_seconds)}</span>}
          </li>
        ))}
      </ol>
      {compact && data.sections.length > list.length && <p class="dim small">+{data.sections.length - list.length} more sections</p>}
    </div>
  );
}

const STRIP_HELP =
  'Seen by: share of page views that gave the section any active attention (on screen while the visitor was active). The change column is points gained or lost against the section above: where people stop reading. Time: median among page views that saw it.';

function PageDrill({ ctx, path }: { ctx: ViewContext; path: string }) {
  const { data, error } = useApi<PageData>('analytics.page', { ...ctx.query, path });
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const s = data.stats;
  return (
    <Section
      title={<span class="mono">{data.path}</span>}
      actions={
        <>
          <a class="btn" href={link({ t: 'visits', pg: data.path })}>
            Visits that saw it →
          </a>{' '}
          <a class="btn" href={link({ t: 'flows', pg: data.path })}>
            Paths →
          </a>{' '}
          <button type="button" class="link" onClick={() => go({ pg: null }, { keep: true })}>
            Close
          </button>
        </>
      }
    >
      {!s ? (
        <Empty>No views of this page in this range.</Empty>
      ) : (
        <>
          <div class="facts-row">
            <span>
              <b>{N(s.views)}</b> views in {N(s.visits)} visits
            </span>
            <span>
              <Term label="median time" help="Engaged time per page view, from page loads that showed only this page." /> <b>{dur(s.median_engaged)}</b>
            </span>
            <span>
              <b>{pct(s.reached_75)}</b> <Term label="reach 75%" help="Page views that scrolled at least 75% of the page." />
            </span>
            <span>
              <b>{pct(s.exit_rate)}</b> exit here
            </span>
            <span>
              <b>{N(s.entries)}</b> entries · {pct(s.bounce_rate)} bounce
            </span>
            <span>
              <b>{N(s.conversions_here)}</b> {s.conversions_here === 1 ? "conversion" : "conversions"} here · {N(s.assisted)} assisted
            </span>
          </div>
          <div class="cols2">
            <div>
              <h3>
                <Term label="Section attention" help={STRIP_HELP} />
              </h3>
              {data.sections ? <AttentionStrip data={data.sections} /> : <Empty>No section data for this page in this range.</Empty>}
            </div>
            <div>
              <h3>Scroll depth</h3>
              {data.scroll_samples ? (
                <BarList rows={data.scroll} label={(r) => r.label} value={(r) => r.views} sub={(r) => pct(r.views / data.scroll_samples)} limit={5} />
              ) : (
                <Empty>No scroll data for this page in this range.</Empty>
              )}
              <h3>Speed (p75)</h3>
              {data.vitals.length ? (
                <ul class="vitals-mini">
                  {data.vitals.map((v) => (
                    <li>
                      <span>{v.metric}</span>
                      <b>{v.metric === 'CLS' ? (v.p75 ?? 0).toFixed(2) : v.p75 == null ? '–' : v.p75 >= 1000 ? `${(v.p75 / 1000).toFixed(1)} s` : `${Math.round(v.p75)} ms`}</b>
                      <span class={`rating ${v.rating ?? 'few'}`}>{v.rating ? v.rating.replace('-', ' ') : `n=${v.samples}, too few to rate`}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>No Web Vitals for this page in this range.</Empty>
              )}
            </div>
          </div>
          <div class="cols2">
            <div>
              <h3>Came from</h3>
              <BarList rows={data.from} label={(r) => r.key} value={(r) => r.visits} />
            </div>
            <div>
              <h3>Went next</h3>
              <BarList rows={data.next} label={(r) => r.key} value={(r) => r.visits} sub={(r) => pct(r.visits / Math.max(1, s.views))} />
            </div>
          </div>
          <h3>Clicked here</h3>
          <Table
            rows={data.clicks}
            empty="No clicks recorded on this page."
            cols={[
              { key: 'label', label: 'Label' },
              { key: 'target', label: 'Target', wrap: true },
              { key: 'type', label: 'Type' },
              { key: 'clicks', label: 'Clicks', num: true, bar: true },
              { key: 'visits', label: 'Visits', num: true },
            ]}
          />
        </>
      )}
    </Section>
  );
}

function AttentionView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<AttentionData>('analytics.attention', ctx.query);
  const [q, setQ] = useState('');
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const tz = data.window.tz;
  const pg = ctx.hash.pg;
  const pages = q ? data.pages.filter((p) => `${p.path} ${p.label}`.toLowerCase().includes(q.toLowerCase())) : data.pages;
  return (
    <>
      <RangeLine w={data.window} />
      {pg && <PageDrill ctx={ctx} path={pg} />}
      <Section
        title="What gets attention"
        caption="Content groups ranked by their share of all engaged time. Time per visit is the median engaged time a visit spent in the group, over visits whose time could be measured."
      >
        <Table
          rows={data.groups}
          cols={[
            { key: 'label', label: 'Content', render: (g) => <b>{g.label}</b> },
            { key: 'attention_share', label: 'Share of attention', num: true, bar: true, render: (g) => pct(g.attention_share), value: (g) => g.attention_share },
            { key: 'median_seconds', label: 'Time per visit', num: true, render: (g) => dur(g.median_seconds) },
            { key: 'visits', label: 'Visits', num: true },
            { key: 'conversion_rate', label: 'Converted', num: true, render: (g) => pct(g.conversion_rate, 1) },
            {
              key: 'pages',
              label: 'Top pages',
              wide: true,
              wrap: true,
              value: (g) => g.pages.length,
              render: (g) => (
                <span class="inline-links">
                  {g.pages.slice(0, 3).map((p) => (
                    <a href={link({ pg: p.path }, true)}>{p.label}</a>
                  ))}
                </span>
              ),
            },
          ]}
          limit={12}
        />
      </Section>
      <Section
        title="Reading depth by page"
        caption={
          data.strips.length
            ? 'Each column is a page, top to bottom; brighter sections were reached by more readers. Red numbers mark where readers drop off.'
            : data.sections_since
              ? `No section reports in this range. Section tracking has been on since ${dayLabel(data.sections_since, tz)}.`
              : 'No section reports yet. Sections come from headings (or [data-section] elements) on tracked pages.'
        }
      >
        {data.strips.length > 0 && (
          <div class="strips">
            {data.strips.map((s: StripData) => (
              <a class={`strip-card ${pg === s.path ? 'on' : ''}`} href={link({ pg: s.path }, true)}>
                <span class="sc-head">
                  <b>{s.label}</b> <span class="dim">{N(s.n)} reports</span>
                </span>
                <AttentionStrip data={s} compact />
              </a>
            ))}
          </div>
        )}
      </Section>
      <Section title="All pages" actions={<input class="search small" type="search" placeholder="Filter pages" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Filter pages" />}>
        <Table
          rows={pages}
          limit={25}
          sort="views"
          rowHref={(p) => link({ pg: p.path }, true)}
          selected={(p) => p.path === pg}
          cols={[
            { key: 'path', label: 'Page', render: (p) => <span title={p.path}>{p.path}</span> },
            { key: 'views', label: 'Views', num: true, bar: true },
            { key: 'visits', label: 'Visits', num: true, help: 'Visits that viewed this page at least once.' },
            { key: 'median_engaged', label: 'Median time', num: true, help: 'Engaged time per page view, from page loads that showed only this page.', render: (p) => dur(p.median_engaged) },
            { key: 'avg_scroll', label: 'Avg scroll', num: true, help: 'Average of the deepest scroll reached per page view.', render: (p) => (p.avg_scroll == null ? '–' : `${Math.round(p.avg_scroll)}%`) },
            { key: 'reached_75', label: 'Reach 75%', num: true, help: 'Page views that scrolled to at least 75% of the page.', render: (p) => pct(p.reached_75) },
            { key: 'exit_rate', label: 'Exit rate', num: true, help: 'Visits that ended on this page divided by its views.', render: (p) => pct(p.exit_rate) },
            { key: 'entries', label: 'Entries', num: true, help: 'Visits that started here.' },
            { key: 'assisted', label: 'Assisted', num: true, help: 'Converting visits that viewed this page.' },
            { key: 'conversions_here', label: 'Conv. here', num: true, help: 'Conversions that happened on this page.' },
          ]}
        />
      </Section>
    </>
  );
}

registerView({ id: 'attention', label: 'Attention', order: 55, component: AttentionView, routes: ['content'] });
