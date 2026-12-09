import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';
import { BarList, dur, Empty, Loading, N, pct, RangeLine, Section, Table, useWidth } from '../ui.js';
import type { BehaviorData, FlowsData } from './types.js';

type Node = FlowsData['columns'][number][number];

/**
 * Path diagram: one column per step of the visit (landing page, second page, ...), bands
 * between columns sized by visits. Click a page to see what comes before and after it.
 */
function FlowDiagram({ data, focus }: { data: FlowsData; focus: string | null }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const cols = data.columns.filter((c) => c.length);
  if (!cols.length) return <Empty>No visits in this range.</Empty>;
  const W = Math.max(720, width);
  const H = 380;
  const nodeW = Math.min(190, Math.max(150, (W - 120) / Math.max(1, cols.length) - 60));
  const gap = 10;
  const maxSum = Math.max(...cols.map((c) => c.reduce((n, x) => n + x.visits, 0)));
  const maxNodes = Math.max(...cols.map((c) => c.length));
  const scale = (H - gap * (maxNodes - 1)) / Math.max(1, maxSum);
  const pos = new Map<string, { x: number; y: number; h: number; out: number; in: number; node: Node; col: number }>();
  cols.forEach((col, ci) => {
    const x = cols.length === 1 ? 0 : (ci * (W - nodeW)) / (cols.length - 1);
    let y = 0;
    for (const n of col) {
      const h = Math.max(4, n.visits * scale);
      pos.set(n.id, { x, y, h, out: 0, in: 0, node: n, col: ci });
      y += h + gap;
    }
  });
  const links = [...data.links].sort((a, b) => b.visits - a.visits);
  return (
    <div class="flow-wrap" ref={ref}>
      <svg class="flow" width={W} height={H + 20} viewBox={`0 0 ${W} ${H + 20}`} role="img" aria-label="Page paths through visits">
        {links.map((l) => {
          const a = pos.get(l.from);
          const b = pos.get(l.to);
          if (!a || !b) return null;
          const t = Math.max(1, l.visits * scale);
          const y1 = a.y + a.out + t / 2;
          const y2 = b.y + b.in + t / 2;
          a.out += t;
          b.in += t;
          const x1 = a.x + nodeW;
          const x2 = b.x;
          const mx = (x1 + x2) / 2;
          const on = focus && (a.node.path === focus || b.node.path === focus);
          return (
            <path class={`band ${on ? 'on' : ''}`} d={`M${x1},${y1}C${mx},${y1} ${mx},${y2} ${x2},${y2}`} stroke-width={t}>
              <title>{`${a.node.label} → ${b.node.label}: ${l.visits} visits`}</title>
            </path>
          );
        })}
        {[...pos.values()].map((p) => (
          <g
            class={`fnode ${p.node.path && p.node.path === focus ? 'on' : ''} ${p.node.path ? 'click' : ''}`}
            onClick={() => p.node.path && go({ pg: p.node.path }, { keep: true })}
            tabIndex={p.node.path ? 0 : undefined}
            onKeyDown={(e: KeyboardEvent) => e.key === 'Enter' && p.node.path && go({ pg: p.node.path }, { keep: true })}
          >
            <rect x={p.x} y={p.y} width={nodeW} height={p.h} rx="3" />
            {p.node.exits > 0 && <rect class="exit" x={p.x} y={p.y + p.h * (1 - p.node.exits / p.node.visits)} width={nodeW} height={(p.h * p.node.exits) / p.node.visits} rx="3" />}
            {p.h >= 16 ? (
              <text x={p.x + 8} y={p.y + Math.min(p.h / 2, 14) + 4}>
                <tspan class="fn-label">{p.node.label.length > Math.floor(nodeW / 8.5) ? `${p.node.label.slice(0, Math.floor(nodeW / 8.5) - 1)}…` : p.node.label}</tspan>
                <tspan class="fn-n" dx="6">
                  {N(p.node.visits)}
                </tspan>
              </text>
            ) : null}
            <title>{`${p.node.label}: ${p.node.visits} visits at step ${p.col + 1}, ${p.node.exits} left here`}</title>
          </g>
        ))}
        {cols.map((_, ci) => (
          <text class="fcol" x={cols.length === 1 ? 0 : (ci * (W - nodeW)) / (cols.length - 1)} y={H + 16}>
            {ci === 0 ? 'Landing page' : `Page ${ci + 1}`}
          </text>
        ))}
      </svg>
    </div>
  );
}

function FlowsView({ ctx }: { ctx: ViewContext }) {
  const focus = ctx.hash.pg ?? null;
  const { data, error } = useApi<FlowsData>('analytics.flows', { ...ctx.query, pg: focus ?? undefined });
  const beh = useApi<BehaviorData>('analytics.behavior', ctx.query);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const f = data.focus;
  return (
    <>
      <RangeLine w={data.window} />
      <Section title="Paths" caption={`How ${N(data.total)} visits moved through the site: landing page first, then each next page. The six most common pages per step are shown; the rest are grouped. The shaded bottom of each page is the share that left the site there. Click a page.`}>
        <FlowDiagram data={data} focus={f?.path ?? null} />
      </Section>
      {f && (
        <Section
          title={
            <>
              Around <span class="mono">{f.label}</span>
            </>
          }
          caption={`${N(f.views)} views in ${N(f.visits)} visits.`}
          actions={
            <>
              <a class="btn" href={link({ t: 'attention', pg: f.path })}>
                Attention on this page →
              </a>{' '}
              <button type="button" class="link" onClick={() => go({ pg: null }, { keep: true })}>
                Clear
              </button>
            </>
          }
        >
          <div class="cols2">
            <div>
              <h3>Came from</h3>
              <BarList rows={f.before} label={(r) => r.label} value={(r) => r.views} sub={(r) => pct(r.share)} />
            </div>
            <div>
              <h3>Went next</h3>
              <BarList rows={f.after} label={(r) => r.label} value={(r) => r.views} sub={(r) => pct(r.share)} />
            </div>
          </div>
        </Section>
      )}
      <Section title="Common journeys" caption="The first three different pages of each visit.">
        {data.journeys.length ? (
          <ul class="journeys">
            {data.journeys.map((j) => (
              <li>
                <span class="j-steps">
                  {j.steps.map((s, i) => (
                    <>
                      {i > 0 && <span class="arrow">→</span>}
                      <a href={link({ pg: s.path }, true)}>{s.label}</a>
                    </>
                  ))}
                </span>
                <span class="j-n">
                  {N(j.visits)}
                  {j.converted > 0 && <span class="good"> · {j.converted} converted</span>}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No visits in this range.</Empty>
        )}
      </Section>
      {beh.data && (
        <div class="cols2">
          <Section title="Exit pages" caption="Where visits ended.">
            <Table
              rows={beh.data.exits}
              cols={[
                { key: 'path', label: 'Page', render: (r) => <a href={link({ pg: r.path }, true)}>{r.path}</a> },
                { key: 'exits', label: 'Exits', num: true, bar: true },
                { key: 'exit_rate', label: 'Exit rate', num: true, help: 'Visits that ended on this page divided by its views.', render: (r) => pct(r.exit_rate) },
                { key: 'median_engaged', label: 'Median time', num: true, render: (r) => dur(r.median_engaged), wide: true },
              ]}
            />
          </Section>
          <Section title="Page to page" caption="Every next-page step.">
            <Table
              rows={beh.data.transitions}
              cols={[
                { key: 'from', label: 'From', render: (r) => r.from },
                { key: 'to', label: 'To' },
                { key: 'times', label: 'Times', num: true, bar: true },
                { key: 'share', label: 'Of views', num: true, help: 'Share of the from-page views that went to this page next.', render: (r) => pct(r.share) },
              ]}
            />
          </Section>
        </div>
      )}
    </>
  );
}

registerView({ id: 'flows', label: 'Flows', order: 50, component: FlowsView });
