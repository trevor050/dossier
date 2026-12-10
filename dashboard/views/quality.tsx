import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { link } from '../state.js';
import { BarList, dayLabel, Empty, Loading, N, pct, RangeLine, relative, Section, Table, Term } from '../ui.js';
import { BotsView } from '../views-other.js';
import type { QualityData } from './types.js';

const HELP: Record<string, string> = {
  LCP: 'Largest Contentful Paint: when the main content appeared. Good ≤ 2.5 s, poor > 4 s.',
  INP: 'Interaction to Next Paint: how fast the page answers clicks and taps. Good ≤ 200 ms, poor > 500 ms.',
  CLS: 'Cumulative Layout Shift: how much the page jumps while loading. Good ≤ 0.1, poor > 0.25.',
  FCP: 'First Contentful Paint: when anything first appeared. Good ≤ 1.8 s, poor > 3 s.',
  TTFB: 'Time to First Byte: server and network response time. Good ≤ 0.8 s, poor > 1.8 s.',
};

const vfmt = (m: string, v: number | null) => (v == null ? '–' : m === 'CLS' ? v.toFixed(2) : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const rate = (m: string, v: number | null, n: number, min: number) => {
  if (v == null) return null;
  if (n < min) return <span class="rating few">n={n}</span>;
  const th: Record<string, [number, number]> = { LCP: [2500, 4000], INP: [200, 500], CLS: [0.1, 0.25], FCP: [1800, 3000], TTFB: [800, 1800] };
  const [g, p] = th[m]!;
  const r = v <= g ? 'good' : v <= p ? 'needs-improvement' : 'poor';
  return <span class={`rating ${r}`}>{r.replace('-', ' ')}</span>;
};

function QualityView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<QualityData>('analytics.quality', ctx.query);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const tz = data.window.tz;
  const since = (type: string, what: string) =>
    data.since[type] ? `No ${what} in this range (tracking since ${dayLabel(data.since[type]!, tz)}).` : `No ${what} recorded yet.`;
  const min = data.min_samples;
  return (
    <>
      <RangeLine w={data.window} />
      <Section title="Traffic quality" caption={`${data.population.included} of ${data.population.total} ${ctx.bots?'visits':'non-bot visits'} included by the current quality filter. Likely email scanners remain available with All visits.`}>
        <Table rows={data.population.tiers} cols={[{key:'label',label:'Tier'},{key:'visits',label:'Visits',num:true},{key:'included',label:'Included',num:true}]} />
      </Section>
      <Section title="Speed" caption={`75th percentile of real visitor page loads, the figure Google uses. Ratings need at least ${min} samples. Hover a metric for its thresholds.`}>
        {data.vitals.length ? (
          <Table
            rows={data.vitals}
            cards={false}
            cols={[
              { key: 'metric', label: 'Metric', render: (v) => <Term label={v.metric} help={HELP[v.metric]!} /> },
              { key: 'p75', label: 'p75', num: true, render: (v) => <>{vfmt(v.metric, v.p75)} {rate(v.metric, v.p75, v.samples, min)}</> },
              { key: 'mobile', label: 'Mobile', num: true, render: (v) => <>{vfmt(v.metric, v.mobile)} {rate(v.metric, v.mobile, v.mobile_samples, min)}</> },
              { key: 'desktop', label: 'Desktop', num: true, render: (v) => <>{vfmt(v.metric, v.desktop)} {rate(v.metric, v.desktop, v.desktop_samples, min)}</> },
              { key: 'good_share', label: 'Good loads', num: true, render: (v) => pct(v.good_share) },
              { key: 'samples', label: 'Samples', num: true },
            ]}
          />
        ) : (
          <Empty>{since('web_vitals', 'Web Vitals')}</Empty>
        )}
        {data.vitals_by_page.length > 0 && (
          <>
            <h3>By page (p75)</h3>
            <Table
              rows={data.vitals_by_page}
              rowHref={(r) => link({ t: 'attention', pg: r.path })}
              cols={[
                { key: 'path', label: 'Page' },
                { key: 'lcp', label: 'LCP', num: true, render: (r) => <>{vfmt('LCP', r.lcp)} {rate('LCP', r.lcp, r.loads, min)}</> },
                { key: 'inp', label: 'INP', num: true, render: (r) => <>{vfmt('INP', r.inp)} {rate('INP', r.inp, r.loads, min)}</> },
                { key: 'cls', label: 'CLS', num: true, render: (r) => <>{vfmt('CLS', r.cls)} {rate('CLS', r.cls, r.loads, min)}</> },
                { key: 'loads', label: 'Loads', num: true },
              ]}
            />
          </>
        )}
      </Section>
      <div class="cols2">
        <Section title="Script errors">
          <Table
            rows={data.errors}
            empty={since('js_error', 'script errors')}
            cols={[
              { key: 'message', label: 'Message', wrap: true },
              { key: 'source', label: 'Source', wide: true, wrap: true },
              { key: 'visits', label: 'Visits', num: true, bar: true },
              { key: 'count', label: 'Count', num: true },
              { key: 'top_page', label: 'Top page' },
              { key: 'last', label: 'Last', num: true, render: (r) => relative(r.last) },
            ]}
          />
        </Section>
        <Section title="Missing pages (404)" caption="“internal link” means a link on the site itself points at a page that does not exist.">
          <Table
            rows={data.not_found}
            empty={since('not_found', '404s')}
            cols={[
              { key: 'path', label: 'Missing path' },
              { key: 'from', label: 'Came from', render: (r) => (r.internal ? <b class="bad">internal link</b> : r.from) },
              { key: 'hits', label: 'Hits', num: true, bar: true },
              { key: 'last', label: 'Last', num: true, render: (r) => relative(r.last) },
            ]}
          />
        </Section>
      </div>
      <Section
        title="Bots"
        caption={`${N(data.bots.visits)} visits looked automated (${pct(data.bots.share)} of all visits): crawlers, link previews, headless browsers, uptime monitors. They are left out everywhere unless bots are included in the filters.`}
      >
        <div class="cols3">
          <div>
            <h3>Landing pages</h3>
            <BarList rows={data.bots.landing} label={(r) => r.key} value={(r) => r.visits} empty="None." />
          </div>
          <div>
            <h3>Referrers</h3>
            <BarList rows={data.bots.referrers} label={(r) => r.key} value={(r) => r.visits} empty="None." />
          </div>
          <div>
            <h3>Why they were flagged</h3>
            <BarList rows={data.bots.reasons} label={(r) => r.key} value={(r) => r.visits} empty="None." />
          </div>
        </div>
      </Section>
      <Section title="Team traffic">
        <p class="cap">
          {data.team.included ? 'Team traffic is included in every view right now. ' : `${N(data.team.visits)} visits from team networks are left out of every view. `}
          Networks count as team for a day when they open a team site or sign in to this dashboard through Cloudflare Access: {N(data.team.networks_today)} today, {N(data.team.network_days)} network-days
          retained.
        </p>
      </Section>
      <BotsView days={Math.max(ctx.days, 7)} />
    </>
  );
}

registerView({ id: 'quality', label: 'Quality', order: 80, component: QualityView, routes: ['bots'] });
