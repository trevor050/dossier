import { useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';
import { BarList, Chips, dayLabel, dur, Empty, Funnel, Loading, N, pct, RangeLine, relative, Section, Table, whenLabel } from '../ui.js';
import type { ActionsData, BehaviorData, FunnelsData } from './types.js';

const CLICK_FILTERS: Array<[string, string]> = [
  ['all', 'All'],
  ['cta', 'Named buttons'],
  ['contact', 'Phone & email'],
  ['outbound', 'Outbound'],
  ['link', 'Internal links'],
];

/**
 * Actions: what visitors did beyond reading. Custom and server events (scans, downloads,
 * bookings) with who did them and what came before and after, then funnels, forms and clicks.
 */
function ActionsView({ ctx }: { ctx: ViewContext }) {
  const ev = ctx.hash.ev;
  const { data, error } = useApi<ActionsData>('analytics.actions', { ...ctx.query, ev });
  const fun = useApi<FunnelsData>('analytics.funnels', ctx.query);
  const beh = useApi<BehaviorData>('analytics.behavior', ctx.query);
  const clickFilter = ctx.hash.ct ?? 'all';
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <Loading />;
  const tz = data.window.tz;
  const d = data.detail;
  const clicks = (beh.data?.clicks ?? []).filter((c) =>
    clickFilter === 'all' ? true : clickFilter === 'cta' ? c.type === 'button' || (c.label !== c.target && c.type !== 'outbound') : clickFilter === 'contact' ? c.type === 'phone' || c.type === 'email' : c.type === clickFilter,
  );
  return (
    <>
      <RangeLine w={data.window} />
      <Section title="Actions" caption="Events the site or its backend records beyond page views: goals, scans, downloads, bookings. Pick one to see who did it and what they did around it.">
        {data.types.length ? (
          <div class="action-tabs" role="tablist">
            {data.types.map((t) => (
              <button type="button" role="tab" aria-selected={t.type === d?.type} onClick={() => go({ ev: t.type }, { keep: true })}>
                <span>{t.label}</span>
                <b>{N(t.count)}</b>
                <span class="dim small">{t.server ? 'server' : 'browser'}{t.goal ? ' · goal' : ''}</span>
              </button>
            ))}
          </div>
        ) : (
          <Empty>No custom events in this range. Send them with dossier.track(name, props) in the browser or the server ingest API.</Empty>
        )}
      </Section>
      {d && (
        <Section
          title={d.label}
          caption={`${N(d.count)} in this range, from ${N(d.orgs)} organizations. ${N(d.attached)} tied to a visit${d.attached ? `, ${N(d.converted_after)} of those converted afterwards` : ''}.${d.sampled ? ` Values and the list below use the latest ${N(d.occurrences.length)} of the ${N(d.unattached)} with no visit; totals count all of them.` : ''}${data.types.find((t) => t.type === d.type)?.since ? ` Recorded since ${dayLabel(data.types.find((t) => t.type === d.type)!.since!, tz)}.` : ''}`}
        >
          <div class="cols3">
            <div>
              <h3>Who</h3>
              <BarList rows={d.by_segment} label={(r) => r.label} value={(r) => r.count} />
            </div>
            {d.by_prop.slice(0, 2).map((p) => (
              <div>
                <h3>{p.label}</h3>
                <BarList rows={p.values} label={(r) => r.value} value={(r) => r.count} />
              </div>
            ))}
            <div>
              <h3>Organizations</h3>
              <BarList rows={d.by_org} label={(r) => r.org} value={(r) => r.count} sub={(r) => `${r.segment_label} · ${relative(r.last)}`} href={(r) => link({ t: 'visits', org: r.org })} />
            </div>
          </div>
          <h3>Each time</h3>
          <ul class="occurrences">
            {d.occurrences.slice(0, 40).map((o) => (
              <li>
                <span class="oc-when">{whenLabel(o.ts, tz)}</span>
                <span class="oc-who">
                  {o.org ?? <span class="dim">Unknown network</span>} <span class={`seg-badge seg-${o.segment}`}>{o.segment_label}</span>
                  {o.place && <span class="dim"> · {o.place}</span>}
                </span>
                {o.props.length > 0 && (
                  <span class="oc-props">
                    {o.props.map((p) => (
                      <span>
                        {p.label}: <b>{p.value}</b>
                      </span>
                    ))}
                  </span>
                )}
                <span class="oc-path">
                  {o.attached ? (
                    <>
                      {o.source && <span class="dim">{o.source} → </span>}
                      {o.before.join(' → ')} → <b class="accent">{d.label}</b>
                      {o.after.length ? ` → ${o.after.join(' → ')}` : ' → left'}
                      {o.converted_after && <span class="good"> · converted</span>}{' '}
                      <a href={link({ t: 'session', sid: o.sid! })}>session</a>
                    </>
                  ) : (
                    <span class="dim">{o.server ? 'Recorded by the server; no matching visit.' : 'No visit attached.'}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {fun.data && (
        <>
          <div class="cols2">
            <Section title="Site funnel" caption="Each step keeps only visits that passed the step before.">
              <Funnel steps={fun.data.site.steps.map((s) => ({ label: s.label, visits: s.visits, help: s.match }))} />
            </Section>
            {fun.data.configured.map((f) => (
              <Section title={f.name} caption="Configured for this site. Steps count only in order.">
                <Funnel steps={[{ label: 'Visits', visits: f.total }, ...f.steps.map((s) => ({ label: s.label, visits: s.visits, help: s.match }))]} />
              </Section>
            ))}
          </div>
          <Section
            title="Forms"
            caption={
              fun.data.forms.forms.length
                ? `Visits that started each form (first field focus), tried to submit, hit validation errors, and converted. Median engaged time before starting a form: ${dur(fun.data.forms.median_engaged_before_start)}.`
                : fun.data.since.form_start
                  ? `No form activity in this range. Form tracking has been on since ${dayLabel(fun.data.since.form_start, tz)}.`
                  : 'No form activity recorded. Turn it on with forms: true in the tracker options.'
            }
          >
            {fun.data.forms.forms.length > 0 && (
              <Table
                rows={fun.data.forms.forms}
                cols={[
                  { key: 'form', label: 'Form' },
                  { key: 'started', label: 'Started', num: true, bar: true },
                  { key: 'submitted', label: 'Submit tried', num: true },
                  { key: 'invalid', label: 'Blocked by validation', num: true },
                  { key: 'converted', label: 'Converted', num: true, help: 'Visits that started this form and reached a goal.' },
                  { key: 'abandon_rate', label: 'Abandoned', num: true, help: 'Started but never submitted.', render: (r) => pct(r.abandon_rate) },
                ]}
              />
            )}
          </Section>
          <Section
            title="Live chat"
            caption={
              fun.data.chat.steps.some((s) => s.visits)
                ? `Visits reaching each step. ${N(fun.data.chat.fails)} load failures.`
                : 'No chat events in this range. The chat funnel reads chat_click, chat_ready, chat_open, chat_start, chat_message, chat_reply and chat_fail events.'
            }
          >
            {fun.data.chat.steps.some((s) => s.visits) && (
              <>
                <Funnel steps={fun.data.chat.steps.map((s) => ({ label: s.label, visits: s.visits }))} />
                <Table
                  rows={fun.data.chat.pages}
                  cols={[
                    { key: 'page', label: 'Page' },
                    { key: 'clicks', label: 'Chat clicks', num: true, bar: true },
                    { key: 'starts', label: 'Conversations', num: true },
                    { key: 'fails', label: 'Load failures', num: true },
                  ]}
                />
              </>
            )}
          </Section>
        </>
      )}
      {beh.data && (
        <Section title="Clicks" caption="Named buttons and links ([data-track]), phone and email links, outbound and internal links, with the page they were on.">
          <Chips label="Click type" value={clickFilter} options={CLICK_FILTERS} onPick={(v) => go({ ct: v === 'all' ? null : v }, { keep: true })} />
          <Table
            rows={clicks}
            limit={15}
            cols={[
              { key: 'label', label: 'Label' },
              { key: 'target', label: 'Target', wrap: true, wide: true },
              { key: 'page', label: 'Page' },
              { key: 'type', label: 'Type' },
              { key: 'clicks', label: 'Clicks', num: true, bar: true },
              { key: 'visits', label: 'Visits', num: true },
            ]}
          />
          <div class="cols2">
            <div>
              <h3>Phone and email</h3>
              <Table rows={beh.data.contact} empty="No phone or email clicks." cols={[{ key: 'target', label: 'Link' }, { key: 'clicks', label: 'Clicks', num: true, bar: true }, { key: 'pages', label: 'Pages', render: (r) => r.pages.join(', '), wrap: true }]} />
            </div>
            <div>
              <h3>Outbound</h3>
              <Table rows={beh.data.outbound} empty="No outbound clicks." cols={[{ key: 'target', label: 'Link', wrap: true }, { key: 'clicks', label: 'Clicks', num: true, bar: true }, { key: 'pages', label: 'Pages', render: (r) => r.pages.join(', '), wrap: true }]} />
            </div>
          </div>
        </Section>
      )}
    </>
  );
}

registerView({ id: 'actions', label: 'Actions', order: 65, component: ActionsView, routes: ['funnels', 'behavior'] });
