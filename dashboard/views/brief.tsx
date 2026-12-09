import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { link } from '../state.js';
import { BarList, dayLabel, Delta, dur, Empty, Html, Loading, N, pct, RangeLine, Section, Term, TrendChart } from '../ui.js';
import type { BriefData, OverviewData } from './types.js';

/**
 * Brief: what happened in the range, in sentences, each one a link to its evidence.
 * Numbers sit inside the sentences; the trend and the segment split follow as context.
 */
function BriefView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<BriefData>('analytics.brief', ctx.query);
  const trend = useApi<OverviewData>('analytics.overview', ctx.query);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const w = data.window;
  const k = data.kpis;
  const p = data.prev;
  const tz = w.tz;
  return (
    <>
      <RangeLine w={w} />
      <div class="brief-grid">
        <div>
      {data.checks.length > 0 && (
        <ul class="checks" aria-label="Data checks">
          {data.checks.map((c) => (
            <li class={c.level}>{c.text}</li>
          ))}
        </ul>
      )}
      {k.visits === 0 ? (
        <Empty>
          No visits in this range{ctx.segment ? ' for this segment' : ''}. {w.first_data ? `Tracking began ${dayLabel(w.first_data, tz)}.` : 'Add the tracker to the site and visits show up here within seconds.'}
        </Empty>
      ) : (
        <ol class="brief">
          {data.lines.map((l) => (
            <li class={`tone-${l.tone}`}>
              <Html html={l.html} class="brief-text" />
              {l.link && (
                <a class="brief-link" href={link(l.link)}>
                  {l.link_label} →
                </a>
              )}
              {l.items && l.items.length > 0 && (
                <ul class="brief-items">
                  {l.items.map((it) => (
                    <li>{it.link ? <a href={link(it.link)}><Html html={it.html} /></a> : <Html html={it.html} />}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      )}

        </div>
        <aside class="brief-side">
      {k.visits > 0 && (
        <div class="pulse" aria-label="Key numbers">
          <span>
            <Term label="Visits" help="Sessions: 30 minutes without activity ends one." /> <b>{N(k.visits)}</b> <Delta cur={k.visits} prev={p?.visits} />
          </span>
          <span>
            <Term label="People" help="Distinct visitor ids. Cookieless visitors get a new id each day, so a returning anonymous visitor counts once per day." /> <b>{N(k.people)}</b>{' '}
            <Delta cur={k.people} prev={p?.people} />
          </span>
          <span>
            <Term label="Engaged" help="Median time the site was the visible tab while the visitor was active, over visits that reported timing. Comparison: prior-period visits count with the time they eventually reported, even past the cutoff; their pages and events stop at it." /> <b>{dur(k.median_engaged)}</b>{' '}
            <Delta cur={k.median_engaged} prev={p?.median_engaged} kind="time" />
          </span>
          <span>
            <Term label="Bounce" help="One page view with under 10 seconds of engaged time." /> <b>{pct(k.bounce_rate)}</b>{' '}
            <Delta cur={k.bounce_rate} prev={p?.bounce_rate} kind="rate" goodUp={false} />
          </span>
          <span>
            <Term label="Converted" help="Visits with a goal event (browser or server) or a phone/email link click, divided by visits." /> <b>{pct(k.conversion_rate, 1)}</b>{' '}
            <Delta cur={k.conversion_rate} prev={p?.conversion_rate} kind="rate" />
          </span>
        </div>
      )}

      {k.visits > 0 && (
        <div class="brief-side-lists">
          <Section title="Who" caption="From the network each visit came from. Click to see those visits.">
            <BarList
              rows={data.segments.by_who}
              label={(r) => r.label}
              value={(r) => r.visits}
              href={(r) => link({ t: 'visits', seg: r.key })}
              sub={(r) => `${pct(r.visits / k.visits)} of visits`}
            />
          </Section>
          <Section title="How they arrived" caption={`${N(data.segments.returning)} of ${N(k.visits)} visits were from someone seen on an earlier day.`}>
            <BarList
              rows={data.segments.by_how}
              label={(r) => r.label}
              value={(r) => r.visits}
              href={(r) => link({ t: 'visits', seg: r.key })}
              sub={(r) => `${pct(r.visits / k.visits)} of visits`}
            />
          </Section>
        </div>
      )}
        </aside>
      </div>
      {trend.data && k.visits > 0 && (
        <Section title={w.hourly ? 'Today by hour' : 'Day by day'}>
          <TrendChart
            points={trend.data.trend as unknown as Array<Record<string, number | string>>}
            series={[
              { key: 'visits', label: 'Visits', color: 'var(--accent)' },
              { key: 'pageviews', label: 'Page views', color: 'var(--accent-2)' },
              { key: 'conversions', label: 'Conversions', color: 'var(--series-3)', bars: true },
            ]}
            labelOf={(pt) => (w.hourly ? `${String(pt.key).slice(11, 13)}:00` : dayLabel(`${pt.key}T12:00:00Z`, 'UTC'))}
            partialLast
            labelUnit={w.hourly ? 'hour' : 'day'}
          />
        </Section>
      )}

    </>
  );
}

registerView({ id: 'brief', label: 'Brief', order: 10, component: BriefView, routes: ['overview'] });
