import { useState } from 'preact/hooks';
import type { LinkSummary, PersonSummary } from '../../src/server/admin/people.js';
import { plural, useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { LinkRow, PersonRow } from '../rows.js';
import { LinkView, NewLinkForm, PersonView, SessionView } from '../views-person.js';

export type PeopleOverview = {
  days: number;
  links: LinkSummary[];
  people: PersonSummary[];
  hidden_bot_sessions: number;
  hidden_staff_sessions: number;
};

/** People: named links first, then everyone who arrived without one. */
function PeopleView({ ctx }: { ctx: ViewContext }) {
  const { days, bots, staff } = ctx;
  const { data, error, loading, reload } = useApi<PeopleOverview>('overview', { days, bots, staff, refresh: ctx.query.refresh });
  const [creating, setCreating] = useState(false);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return loading ? <p class="muted">Loading…</p> : null;
  // Most recently active first; links nobody has opened yet go last.
  const links = data.links
    .filter((l) => !l.archived)
    .sort((a, b) => (b.last_seen ?? '').localeCompare(a.last_seen ?? '') || b.created_at.localeCompare(a.created_at));
  const opened = links.filter((l) => l.opened).length;

  return (
    <>
      <section class="block">
        <div class="block-head">
          <h2>Links you sent</h2>
          <span class="muted">
            {links.length ? `${opened} of ${links.length} opened` : 'One link per person, so you know exactly who looked'}
          </span>
          <button class="primary small" onClick={() => setCreating((c) => !c)}>
            {creating ? 'Close' : 'New link'}
          </button>
        </div>
        {creating && (
          <NewLinkForm
            onCreated={() => {
              setCreating(false);
              reload();
            }}
          />
        )}
        {links.length ? (
          <ul class="rows">
            {links.map((l) => (
              <LinkRow link={l} />
            ))}
          </ul>
        ) : (
          !creating && (
            <p class="empty">
              No links yet. Create one per recipient (for example <code>colgate-admissions</code>), send them their own URL, and this list
              tells you whether they opened it, for how long, and what they looked at.
            </p>
          )
        )}
      </section>

      <section class="block">
        <div class="block-head">
          <h2>Everyone else</h2>
          <span class="muted">
            {plural(data.people.length, 'person', 'people')} without a link in the last {days >= 3650 ? 'forever' : `${days} days`}
            {data.hidden_bot_sessions > 0 && ` · ${plural(data.hidden_bot_sessions, 'bot visit')} hidden`}
            {data.hidden_staff_sessions > 0 && ` · ${plural(data.hidden_staff_sessions, 'team visit')} hidden`}
          </span>
        </div>
        {data.people.length ? (
          <ul class="rows">
            {data.people.map((p) => (
              <PersonRow person={p} />
            ))}
          </ul>
        ) : (
          <p class="empty">Nobody yet. Visits show up here a few seconds after someone opens your site.</p>
        )}
      </section>
    </>
  );
}



/** A person, a link or a session, opened from People, the map, a notification or a table row. */
function PersonRoutes({ ctx }: { ctx: ViewContext }) {
  const t = ctx.hash.t;
  if (t === 'link' && ctx.hash.id) return <LinkView id={ctx.hash.id} />;
  if (t === 'session' && ctx.hash.sid) return <SessionView sid={ctx.hash.sid} />;
  if (t === 'person' && ctx.hash.id) return <PersonView id={ctx.hash.id} />;
  return <PeopleView ctx={ctx} />;
}

registerView({ id: 'people', label: 'People', order: 20, component: PersonRoutes, routes: ['person', 'link', 'session'] });
