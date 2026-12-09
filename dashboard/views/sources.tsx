import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { link } from '../state.js';
import { Loading, pct, RangeLine, Section, Table } from '../ui.js';
import type { AcquisitionData } from './types.js';

const CHANNEL_HELP =
  'Named Dossier links win, then utm_* parameters, ad click ids, the referring site, then ref/src parameters, otherwise Direct. Search covers Google, Bing, DuckDuckGo and similar; Own sites are the site’s other hosts.';

function SourcesView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<AcquisitionData>('analytics.acquisition', ctx.query);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const rate = { num: true, render: (r: { conversion_rate: number | null }) => pct(r.conversion_rate, 1) } as const;
  return (
    <>
      <RangeLine w={data.window} />
      <div class="cols2">
        <Section title="Channels" caption={CHANNEL_HELP}>
          <Table
            rows={data.channels}
            cols={[
              { key: 'channel', label: 'Channel' },
              { key: 'visits', label: 'Visits', num: true, bar: true },
              { key: 'engaged_rate', label: 'Engaged', num: true, help: 'Visits with 10 s+ engaged time or 2+ pages.', render: (r) => pct(r.engaged_rate) },
              { key: 'conversion_rate', label: 'Converted', ...rate },
            ]}
          />
        </Section>
        <Section title="Sources">
          <Table
            rows={data.sources}
            limit={12}
            rowHref={(r) => link({ t: 'visits', src: r.source })}
            cols={[
              { key: 'source', label: 'Source', render: (r) => r.source },
              { key: 'channel', label: 'Channel', wide: true },
              { key: 'visits', label: 'Visits', num: true, bar: true },
              { key: 'bounce_rate', label: 'Bounce', num: true, render: (r) => pct(r.bounce_rate) },
              { key: 'conversion_rate', label: 'Converted', ...rate },
            ]}
          />
        </Section>
      </div>
      <Section title="Campaigns" caption="From utm_campaign, utm_source, utm_medium and utm_content on the landing URL.">
        <Table
          rows={data.campaigns}
          empty="No tagged campaign traffic in this range. Add utm_source and utm_campaign to links you share."
          cols={[
            { key: 'campaign', label: 'Campaign' },
            { key: 'source', label: 'Source / medium', render: (r) => `${r.source} / ${r.medium}` },
            { key: 'content', label: 'Content', wide: true, render: (r) => r.content || '–' },
            { key: 'visits', label: 'Visits', num: true, bar: true },
            { key: 'engaged_rate', label: 'Engaged', num: true, render: (r) => pct(r.engaged_rate) },
            { key: 'conversions', label: 'Conv.', num: true },
            { key: 'conversion_rate', label: 'Conv. rate', ...rate },
          ]}
        />
      </Section>
      <div class="cols2">
        <Section title="Landing pages" caption="First page of each visit.">
          <Table
            rows={data.landing}
            limit={12}
            rowHref={(r) => link({ t: 'attention', pg: r.path })}
            cols={[
              { key: 'path', label: 'Page' },
              { key: 'entries', label: 'Entries', num: true, bar: true },
              { key: 'bounce_rate', label: 'Bounce', num: true, help: 'One page view with under 10 s engaged time.', render: (r) => pct(r.bounce_rate) },
              { key: 'conversion_rate', label: 'Converted', ...rate },
            ]}
          />
        </Section>
        <Section title="Landing page by source">
          <Table
            rows={data.landing_source}
            limit={12}
            cols={[
              { key: 'path', label: 'Page' },
              { key: 'source', label: 'Source', render: (r) => `${r.source} (${r.channel})` },
              { key: 'visits', label: 'Visits', num: true, bar: true },
              { key: 'conversions', label: 'Conv.', num: true },
            ]}
          />
        </Section>
      </div>
    </>
  );
}

registerView({ id: 'sources', label: 'Sources', order: 60, component: SourcesView, routes: ['acquisition'] });
