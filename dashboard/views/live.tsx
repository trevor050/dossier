import { useEffect, useState } from 'preact/hooks';
import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { link } from '../state.js';
import { Empty, Loading, N, relative, Section, timeLabel } from '../ui.js';
import type { LiveData } from './types.js';

/** Live: who is on the site in the last 30 minutes, and the latest events. Refreshes every 15 s. */
function LiveView({ ctx }: { ctx: ViewContext }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => document.visibilityState === 'visible' && setTick((t) => t + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  const { data, error } = useApi<LiveData>('analytics.live', { ...ctx.query, refresh: tick });
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const tz = ctx.site.timezone ?? 'UTC';
  return (
    <>
      <p class="span">
        As of {timeLabel(data.now, tz)} · refreshes every 15 seconds
      </p>
      <Section title={`${N(data.active.length)} active in the last 30 minutes`}>
        {data.active.length ? (
          <ul class="live">
            {data.active.map((a) => (
              <li>
                <span class="pulse-dot" aria-hidden="true" />
                <span class="lv-main">
                  <a href={link({ t: 'session', sid: a.sid })}>
                    <b>{a.current}</b>
                  </a>
                  <span class="dim">
                    {' '}
                    · {a.pages} {a.pages === 1 ? 'page' : 'pages'} since {timeLabel(a.started, tz)}, landed on {a.landing}
                  </span>
                </span>
                <span class="lv-who">
                  {[a.who, a.org, a.place, a.device].filter(Boolean).join(' · ')} · {a.source}
                  {a.converted.length > 0 && <span class="good"> · {a.converted.join(', ')}</span>}
                </span>
                <span class="lv-when dim">{relative(a.last_seen)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>Nobody in the last 30 minutes.</Empty>
        )}
      </Section>
      <Section title="Latest events" caption="The last two hours, newest first.">
        {data.feed.length ? (
          <ol class="feed">
            {data.feed.map((e) => (
              <li>
                <span class="fd-t">{timeLabel(e.ts, tz)}</span>
                <span class="fd-k">{e.label ?? e.type.replace(/_/g, ' ')}</span>
                <span class="fd-x">{e.text || e.page}</span>
                <span class="fd-w dim">{e.sid ? <a href={link({ t: 'session', sid: e.sid })}>{e.who || 'visit'}</a> : e.who}</span>
              </li>
            ))}
          </ol>
        ) : (
          <Empty>No events in the last two hours.</Empty>
        )}
      </Section>
    </>
  );
}

registerView({ id: 'live', label: 'Live', order: 90, component: LiveView });
