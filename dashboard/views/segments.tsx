import { useApi } from '../lib.js';
import { dashboard } from '../config.js';
import { registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';
import { BarList, dur, Empty, Loading, N, pct, RangeLine, relative, Section, Table, Term, type Col } from '../ui.js';
import { MapView } from '../views-other.js';
import type { AudienceData, SegmentsData } from './types.js';

type Row = SegmentsData['rows'][number];
type Cmp = NonNullable<SegmentsData['focus']>['interests'][number];

const FAMILIES: Array<[string, string]> = [
  ['who', 'Who (from their network)'],
  ['how', 'How they arrived'],
  ['when', 'First visit or returning'],
  ['outcome', 'Outcome'],
];

/** Two bars: this segment's share against everyone else's, so over- and under-indexing reads at a glance. */
function Compare({ rows, label, focus, href }: { rows: Cmp[]; label: string; focus: string; href?: (r: Cmp) => string | null }) {
  if (!rows.length) return <Empty>Nothing to compare.</Empty>;
  return (
    <ul class="compare" aria-label={label}>
      {rows.map((r) => {
        const h = href?.(r);
        const body = (
          <>
            <span class="cmp-label">{r.label}</span>
            <span class="cmp-bars">
              <i class="a" style={{ width: `${Math.round((r.segment_share ?? 0) * 100)}%` }} />
              <i class="b" style={{ width: `${Math.round((r.others_share ?? 0) * 100)}%` }} />
            </span>
            <span class="cmp-val">
              <b>{pct(r.segment_share)}</b> <span class="dim">vs {pct(r.others_share)}</span>
              {r.lift != null && r.segment_visits >= 3 && r.lift >= 1.5 && <span class="lift up"> {r.lift.toFixed(1)}×</span>}
            </span>
          </>
        );
        return <li title={`${focus}: ${r.segment_visits} visits`}>{h ? <a href={h}>{body}</a> : <div>{body}</div>}</li>;
      })}
    </ul>
  );
}

function Metric({ label, a, b, fmt, help }: { label: string; a: number | null; b: number | null; fmt: (v: number | null) => string; help: string }) {
  return (
    <div class="metric">
      <Term label={label} help={help} />
      <b>{fmt(a)}</b>
      <span class="dim">everyone else {fmt(b)}</span>
    </div>
  );
}

function SegmentsView({ ctx }: { ctx: ViewContext }) {
  const requestedFocus = ctx.hash.focus ?? ctx.segment;
  const focusKey = (!dashboard.outreach && requestedFocus === 'target' ? '' : requestedFocus) || (dashboard.outreach ? 'target' : 'new');
  const { data, error } = useApi<SegmentsData>('analytics.segments', { ...ctx.query, focus: focusKey });
  const aud = useApi<AudienceData>('analytics.audience', ctx.query);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const f = data.focus;
  const cols: Array<Col<Row>> = [
    { key: 'label', label: 'Segment', render: (r) => <a href={link({ focus: r.key }, true)}>{r.label}</a> },
    { key: 'visits', label: 'Visits', num: true, bar: true },
    { key: 'share', label: 'Share', num: true, render: (r) => pct(r.share) },
    { key: 'engaged_rate', label: 'Engaged', num: true, help: 'Visits with 10 s+ engaged time or 2+ pages.', render: (r) => pct(r.engaged_rate) },
    { key: 'median_engaged', label: 'Median time', num: true, render: (r) => dur(r.median_engaged) },
    { key: 'pages_per_visit', label: 'Pages / visit', num: true, render: (r) => (r.pages_per_visit == null ? '–' : r.pages_per_visit.toFixed(1)) },
    { key: 'conversion_rate', label: 'Converted', num: true, render: (r) => pct(r.conversion_rate, 1) },
    { key: 'top_interest', label: 'Top interest', value: (r) => r.top_interest?.label ?? null, render: (r) => r.top_interest?.label ?? '–', wide: true },
  ];
  return (
    <>
      <RangeLine w={data.window} />
      {f && (
        <Section
          title={
            <>
              {f.label} <span class="dim">vs everyone else</span>
            </>
          }
          caption={
            f.n
              ? `${N(f.n)} of ${N(data.total)} visits. Bars compare the share of this segment's visits with the share of everyone else's.${f.n < 30 ? ' Small sample: read differences as hints, not findings.' : ''}`
              : 'No visits from this segment in this range.'
          }
          actions={
            <a class="btn" href={link({ t: 'visits', seg: f.key })}>
              Read these visits →
            </a>
          }
        >
          {f.n > 0 && (
            <>
              <div class="metrics">
                <Metric label="Engaged" a={f.metrics.engaged_rate} b={f.others_metrics.engaged_rate} fmt={(v) => pct(v)} help="Visits with 10 s+ engaged time or 2+ pages." />
                <Metric label="Median time" a={f.metrics.median_engaged} b={f.others_metrics.median_engaged} fmt={dur} help="Median engaged time per visit, over visits with timing." />
                <Metric
                  label="Pages / visit"
                  a={f.metrics.pages_per_visit}
                  b={f.others_metrics.pages_per_visit}
                  fmt={(v) => (v == null ? '–' : v.toFixed(1))}
                  help="Page views divided by visits."
                />
                <Metric label="Converted" a={f.metrics.conversion_rate} b={f.others_metrics.conversion_rate} fmt={(v) => pct(v, 1)} help="Visits with a goal or a phone/email click." />
              </div>
              <div class="cols2">
                <div>
                  <h3>What they read</h3>
                  <Compare rows={f.interests} label="Content groups" focus={f.label} href={() => link({ t: 'attention' })} />
                </div>
                <div>
                  <h3>How they arrived</h3>
                  <Compare rows={f.sources} label="Sources" focus={f.label} />
                  <h3>Device</h3>
                  <Compare rows={f.devices} label="Devices" focus={f.label} />
                </div>
              </div>
              <h3>Pages</h3>
              <Compare rows={f.pages.slice(0, 10)} label="Pages" focus={f.label} href={(r) => link({ t: 'attention', pg: (r as Cmp & { path: string }).path })} />
              {f.orgs.length > 0 && (
                <>
                  <h3>Organizations</h3>
                  <BarList
                    rows={f.orgs}
                    label={(o) => o.org}
                    value={(o) => o.visits}
                    sub={(o) => `${o.converted ? `${o.converted} converted · ` : ''}last ${relative(o.last)}`}
                    href={(o) => link({ t: 'visits', org: o.org })}
                  />
                </>
              )}
            </>
          )}
        </Section>
      )}

      {FAMILIES.map(([family, title]) => {
        const rows = data.rows.filter((r) => r.family === family && (dashboard.outreach || r.key !== 'target'));
        return rows.length ? (
          <Section title={title}>
            <Table rows={rows} cols={cols} limit={12} onRow={(r) => go({ focus: r.key }, { keep: true })} selected={(r) => r.key === f?.key} />
          </Section>
        ) : null;
      })}

      <Section title="Audience details" caption="From each visit's first request. Locations are approximate (city level at best).">
        {!aud.data ? (
          <Loading />
        ) : (
          <>
            <h3>Networks</h3>
            <Table
              rows={aud.data.networks}
              cols={[
                { key: 'org', label: 'Organization', render: (r) => (r.org === '(unknown)' ? <span class="dim">Unknown</span> : <a href={link({ t: 'visits', org: r.org })}>{r.org}</a>) },
                { key: 'kind', label: 'Kind', help: 'Heuristic from the registry name of the network owner, not a statement of who the visitor is.' },
                { key: 'asn', label: 'ASN', num: true, render: (r) => (r.asn ? `AS${r.asn}` : '–'), wide: true },
                { key: 'visits', label: 'Visits', num: true, bar: true },
                { key: 'people', label: 'People', num: true },
                { key: 'conversion_rate', label: 'Converted', num: true, render: (r) => pct(r.conversion_rate, 1) },
                { key: 'last', label: 'Last seen', num: true, render: (r) => relative(r.last) },
              ]}
            />
            <div class="cols3">
              {(
                [
                  ['Device', aud.data.device],
                  ['Browser', aud.data.browser],
                  ['Operating system', aud.data.os],
                  ['Screen width', aud.data.screen],
                  ['Country', aud.data.country],
                  ['Region', aud.data.region],
                  ['City', aud.data.city],
                ] as const
              ).map(([title, rows]) => (
                <div>
                  <h3>{title}</h3>
                  <BarList rows={[...rows]} label={(r) => r.value} value={(r) => r.visits} sub={(r) => `${pct(r.share)} · ${pct(r.conversion_rate, 1)} conv.`} limit={6} />
                </div>
              ))}
            </div>
          </>
        )}
      </Section>
      <MapView bots={ctx.bots} staff={ctx.staff} />
    </>
  );
}

registerView({ id: 'segments', label: 'Segments', order: 45, component: SegmentsView, routes: ['audience'] });
