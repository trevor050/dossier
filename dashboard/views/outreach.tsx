import type { accountDetail, accounts, campaigns, CampaignRow, hot, prospectDetail, prospects } from '../../src/server/outreach/views.js';
import { ago, dateTime, duration, useApi } from '../lib.js';
import { registerStrip, registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';
import { Stat, Table, type Col } from './outreach-table.js';
import './outreach.css';

/**
 * Outreach views
 * --------------
 * Prospects (who from a campaign visited, with evidence), Campaigns (ground truth from
 * manifests or the CRM next to inferred site activity), Accounts (organizations behind the
 * visits) and the "Hot right now" strip. All data comes from the cached attribution model
 * (src/server/outreach). Bots and team networks never count here, whatever the toggles say.
 */

type ProspectsData = ReturnType<typeof prospects> & { meta: { build_ms: number; events: number } };
type ProspectRow = ProspectsData['prospects'][number];
type NotCounted = ProspectsData['not_counted'][number];
type ProspectDetailData = NonNullable<ReturnType<typeof prospectDetail>>;
type CampaignsData = ReturnType<typeof campaigns>;
type AccountsData = ReturnType<typeof accounts>;
type AccountRow = AccountsData['accounts'][number];
type AccountDetailData = NonNullable<ReturnType<typeof accountDetail>>;
type HotData = ReturnType<typeof hot>;

const num = (n: number) => n.toLocaleString();
const pct = (v: number, digits = 0) => `${(v * 100).toFixed(digits)}%`;
const CONV: Record<string, string> = { contact: 'contact form', form: 'form submitted', chat: 'chat', scan: 'domain scan', 'phone/email click': 'phone/email click' };
// A delivered contact form is also a submitted form: name it once.
const convText = (c: string[]) => c.filter((x) => !(x === 'form' && c.includes('contact'))).map((x) => CONV[x] ?? x).join(', ');

function Heat({ hot, now }: { hot: boolean; now: boolean }) {
  if (now) return <span class="ox-b now" title="Active in the last hour">now</span>;
  if (hot) return <span class="ox-b day" title="Active in the last 24 hours">24h</span>;
  return null;
}

function Loading({ error }: { error: Error | null }) {
  return error ? <p class="error">{error.message}</p> : <p class="muted">Loading…</p>;
}

function manifestText(p: { bounced: boolean; replied: boolean; reply_type: string; call_booked: boolean }) {
  return [p.bounced && 'bounced', p.replied && `replied${p.reply_type ? ` (${p.reply_type})` : ''}`, p.call_booked && 'call booked']
    .filter(Boolean)
    .join(', ');
}

// ---- Prospects ------------------------------------------------------------------

function ProspectsView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<ProspectsData>('prospects', ctx.query);
  const selected = ctx.hash.id;
  if (!data) return <Loading error={error} />;
  const levels = data.intent_labels;

  const cols: Array<Col<ProspectRow>> = [
    {
      key: 'score', label: 'Score', num: true, title: data.score_help, nowrap: true,
      render: (r) => (
        <>
          {num(r.score)}
          <Heat hot={r.hot} now={r.now} />
        </>
      ),
    },
    {
      key: 'who', label: 'Prospect', sort: (r) => r.name || r.org || r.email,
      render: (r) => (
        <span class="ox-who">
          <b>{r.name || r.org || r.email || r.pid}</b>
          {r.name && r.org && <span class="ox-sub">{r.org}</span>}
        </span>
      ),
    },
    {
      key: 'confidence', label: 'Match', num: true,
      title: 'Best match confidence for the visits counted here; hover a value for the evidence. 99% means their tracked link was opened, which may be a forward, not proof the named person visited. Visits that fit two prospects about equally are never counted (see below).',
      render: (r) => (
        <>
          <span title={r.reasons.join('\n')} class={r.confidence >= 0.95 ? '' : 'ox-faint'}>
            {pct(r.confidence)}
          </span>
          {r.link_opened && <span class="ox-sub">email link opened</span>}
          {r.inferred_sent && (
            <span class="ox-sub ox-warn" title="Their link was used, which proves the email arrived, but the send has no sent time yet. It counts in no denominator until it is confirmed.">
              send inferred, not confirmed
            </span>
          )}
          {r.forwarded.length > 0 && (
            <span class="ox-sub ox-warn" title={r.forwarded.join('\n')}>
              maybe forwarded
            </span>
          )}
        </>
      ),
    },
    { key: 'campaign', label: 'Campaign', hideSm: true, nowrap: true },
    { key: 'segment', label: 'Segment', hideSm: true },
    { key: 'first', label: 'First visit', num: true, hideSm: true, sort: (r) => r.first ?? '', render: (r) => dateTime(r.first) },
    { key: 'last', label: 'Last activity', num: true, sort: (r) => r.last ?? '', title: 'Time since the last event from this prospect', render: (r) => <span title={r.last_text}>{ago(r.last)}</span> },
    { key: 'visits', label: 'Visits', num: true },
    { key: 'views', label: 'Pages', num: true, hideSm: true, title: 'Page views across all visits' },
    { key: 'engaged', label: 'Engaged', num: true, hideSm: true, render: (r) => duration(r.engaged) },
    { key: 'intent', label: 'Deepest intent', hideSm: true, title: `Furthest step reached: ${levels.join(' < ')}`, render: (r) => levels[r.intent] ?? '' },
    {
      key: 'conv', label: 'Converted (inferred)', sort: (r) => r.conv.length, title: 'Site actions on matched visits: contact form, chat, domain scan, phone or email click',
      render: (r) => (r.conv.length ? convText(r.conv) : <span class="ox-faint">no</span>),
    },
    {
      key: 'manifest', label: 'Outcome (ground truth)', hideSm: true, sort: (r) => manifestText(r),
      title: 'From the send manifests or the CRM: bounced, replied, call booked. Kept apart from site activity.',
      render: (r) => manifestText(r) || <span class="ox-faint">–</span>,
    },
  ];

  return (
    <>
      {selected && <ProspectDetail pid={selected} refresh={ctx.query.refresh} />}
      <section class="block">
        <h2>Outreach prospects</h2>
        <p class="ox-cap">
          One row per prospect with matched visits in this range. A visit counts when the matcher ties it to one prospect at 60% or more: their
          tracked link (a forward looks the same), a scan of their own domain, their organization's network, or their town right after the
          send. Nothing from before the send counts. It never counts when two prospects fit about equally, or when the send is not confirmed
          (except through their own link, shown as an inferred send). Hover Match for the evidence; click a row for the timeline. Bots and team
          networks never count here.
        </p>
        {!data.sends_total ? (
          <p class="empty">
            No outreach sends on this site yet. Import a send manifest with <code>dossier outreach import wave1.csv --site {ctx.site.id}</code>{' '}
            (see docs/outreach.md); each person gets a tracked link.
          </p>
        ) : (
          <Table
            rows={data.prospects}
            cols={cols}
            sort="score"
            rowKey={(r) => r.pid}
            onRow={(r) => go({ id: r.pid })}
            selected={(r) => r.pid === selected}
            empty={<p class="empty">No matched prospect visits in this range. {num(data.prospects_total)} prospects are loaded from {num(data.sends_total)} sends.</p>}
          />
        )}
      </section>
      {data.not_counted.length > 0 && <NotCountedTable rows={data.not_counted} />}
    </>
  );
}

function NotCountedTable({ rows }: { rows: NotCounted[] }) {
  return (
    <section class="block">
      <h2>Visits not counted</h2>
      <p class="ox-cap">
        Ambiguous: two or more prospects matched about equally, so the visit counts for nobody. Send not confirmed: it points at a prospect whose
        email has no sent time yet (planned only), so nothing is attributed until the send is confirmed.
      </p>
      <Table
        rows={rows}
        sort="at"
        limit={10}
        cols={[
          { key: 'at', label: 'When', num: true, render: (r) => (r.sid ? <a href={link({ t: 'session', sid: r.sid })}>{dateTime(r.at)}</a> : dateTime(r.at)) },
          { key: 'why', label: 'Why not counted', nowrap: true, render: (r) => (r.why === 'unconfirmed' ? 'send not confirmed' : 'ambiguous') },
          {
            key: 'candidates', label: 'Candidates', sort: (r) => r.candidates[0]?.label ?? '',
            render: (r) =>
              r.candidates.map((c, i) => (
                <>
                  {i > 0 && ' / '}
                  <a href={link({ t: 'prospects', id: c.pid })}>{c.label}</a> <span class="ox-faint">{pct(c.confidence)}</span>
                </>
              )),
          },
          { key: 'evidence', label: 'Evidence', hideSm: true, sort: (r) => r.evidence.join(), render: (r) => <span class="ox-faint">{r.evidence.join('; ')}</span> },
        ]}
      />
    </section>
  );
}

function ProspectDetail({ pid, refresh }: { pid: string; refresh?: number }) {
  const { data, error } = useApi<ProspectDetailData>('prospect', { id: pid, refresh });
  const close = () => go({ id: null });
  if (!data)
    return (
      <section class="ox-drill">
        {error ? <p class="error">{error.message === 'not_found' ? 'No prospect with this id on this site.' : error.message}</p> : <p class="muted">Loading…</p>}
      </section>
    );
  const s = data.summary;
  const levels = data.intent_labels;
  return (
    <section class="ox-drill" aria-label={`Prospect ${data.label}`}>
      <div class="ox-drill-head">
        <h3>{data.name || data.org || data.email || pid}</h3>
        <button type="button" class="ox-close" onClick={close}>
          Close
        </button>
      </div>
      <p class="ox-meta">
        {[
          data.title,
          data.name ? data.org : '',
          data.email && <a href={`mailto:${data.email}`}>{data.email}</a>,
          data.campaign && `campaign ${data.campaign}`,
          data.segment,
          data.arm && `arm ${data.arm}`,
          data.sender && `from ${data.sender}`,
        ]
          .filter(Boolean)
          .map((x, i) => (
            <>
              {i > 0 && ' · '}
              {x}
            </>
          ))}
      </p>
      {data.forwarded.length > 0 && (
        <p class="ox-note danger">
          Their email link was used, but it may have been forwarded: {data.forwarded.join('; ')}. A link shows it was used, not who used it.
        </p>
      )}
      {s ? (
        <div class="ox-stats">
          <Stat label="Score" value={num(s.score)} title={data.score_help} />
          <Stat label="Visits" value={num(s.visits)} />
          <Stat label="Days" value={num(s.days)} />
          <Stat label="Engaged" value={duration(s.engaged)} />
          <Stat label="Deepest" value={levels[s.intent] ?? ''} />
          <Stat label="Converted" value={s.conv.length ? convText(s.conv) : 'no'} />
        </div>
      ) : (
        <p class="ox-cap">No matched visits yet (all time).</p>
      )}
      <Table
        rows={data.sends}
        limit={10}
        cols={[
          {
            key: 'campaign', label: 'Send',
            render: (r) => <>{r.campaign || r.manifest}<span class="ox-sub">{[r.arm, r.sender, !r.cold && 'not cold outreach'].filter(Boolean).join(' · ')}</span></>,
          },
          {
            key: 'sent_at', label: 'Sent (ground truth)', num: true, sort: (r) => r.sent_at ?? r.planned_at ?? '',
            render: (r) =>
              r.sent_at ? (
                dateTime(r.sent_at)
              ) : r.sent_at_inferred ? (
                <span class="ox-warn" title="Their link was used after the planned time, which proves delivery. No sent time is recorded, so it is in no denominator.">
                  inferred {dateTime(r.sent_at_inferred)} (link used), not confirmed
                </span>
              ) : (
                <span class="ox-warn" title="No sent time: counts in no denominator and gets no visits">planned {dateTime(r.planned_at)}, not confirmed</span>
              ),
          },
          { key: 'outcome', label: 'Outcome', sort: (r) => manifestText(r), render: (r) => manifestText(r) || <span class="ox-faint">no reply recorded</span> },
          {
            key: 'token', label: 'Tracked link', hideSm: true,
            render: (r) => (r.token ? <code title="The link code is the outreach token">{r.token}</code> : <span class="ox-faint">–</span>),
          },
        ]}
      />
      {data.crm_notes.length > 0 && (
        <>
          <p class="ox-cap">CRM notes (context from the CRM record, not an outcome)</p>
          <ul class="ox-tl">
            {data.crm_notes.map((n) => (
              <li>
                <time>{n.at ? dateTime(n.at) : ''}</time>
                <span>
                  {n.text}
                  <span class="ox-sub">{[n.author, n.resolved && 'resolved'].filter(Boolean).join(' · ')}</span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {data.not_counted.length > 0 && (
        <p class="ox-cap">
          {data.not_counted.length} more visit{data.not_counted.length === 1 ? '' : 's'} pointed at this prospect but did not count (ambiguous or send not
          confirmed).
        </p>
      )}
      {data.visits.length > 0 && (
        <ul class="ox-tl">
          {data.visits.slice(0, 15).map((v) => (
            <>
              <li class="visit">
                {v.sid ? <a href={link({ t: 'session', sid: v.sid })}>Visit {dateTime(v.at)}</a> : `Visit ${dateTime(v.at)}`}
                <span class="ox-sub">
                  {[
                    `${num(v.views)} pages`,
                    `${duration(v.engaged)} engaged`,
                    `score ${num(v.score)}`,
                    v.org && `network ${v.org}`,
                    v.place,
                    `match ${pct(v.confidence)}${v.link_opened ? ' (email link opened)' : ''}`,
                    v.sender_check && 'checked that our email is real',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <ul class="ox-evidence">
                  {v.reasons.map((r) => (
                    <li>{r}</li>
                  ))}
                </ul>
              </li>
              {v.timeline.map((e) => (
                <li>
                  <time>{dateTime(e.at)}</time>
                  <span>{e.text}</span>
                </li>
              ))}
            </>
          ))}
        </ul>
      )}
      {data.visits.length > 15 && <p class="ox-cap">Showing the latest 15 of {data.visits.length} visits.</p>}
      {data.before_outreach.length > 0 && (
        <>
          <p class="ox-cap">
            Before outreach (context only, never counted): {data.before_outreach.length} visit{data.before_outreach.length === 1 ? '' : 's'} with evidence for this
            prospect from before their email went out.
          </p>
          <ul class="ox-tl ox-faint">
            {data.before_outreach.slice(0, 5).map((v) => (
              <>
                <li class="visit">
                  {v.sid ? <a href={link({ t: 'session', sid: v.sid })}>Visit {dateTime(v.at)}</a> : `Activity ${dateTime(v.at)}`}
                  <span class="ox-sub">{v.reasons.join('; ')}</span>
                </li>
                {v.timeline.map((e) => (
                  <li>
                    <time>{dateTime(e.at)}</time>
                    <span>{e.text}</span>
                  </li>
                ))}
              </>
            ))}
          </ul>
        </>
      )}
      <p class="ox-cap">All-time history for this prospect, not limited by the date range.</p>
    </section>
  );
}

// ---- Campaigns ------------------------------------------------------------------

const DIMENSIONS: Array<[string, string]> = [
  ['arm', 'Arm (A/B)'],
  ['sender', 'Sender mailbox'],
  ['sender_domain', 'Sender domain'],
  ['campaign', 'Campaign'],
  ['campaign_arm', 'Arm within campaign'],
  ['segment', 'Segment'],
];

function CampaignsView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<CampaignsData>('campaigns', ctx.query);
  if (!data) return <Loading error={error} />;
  const by = (DIMENSIONS.find(([k]) => k === ctx.hash.by)?.[0] ?? 'arm') as keyof CampaignsData['rollups'];
  const label = DIMENSIONS.find(([k]) => k === by)![1];
  const t = data.totals;
  const rate = (v: number, r: CampaignRow) => (r.rate_base ? pct(v, 1) : <span class="ox-faint">–</span>);
  const groups = {
    truth: { label: 'Ground truth · manifests and CRM, all time' },
    inferred: { label: 'Inferred · site visits in range', cls: 'g-inferred' },
  };
  const cols: Array<Col<CampaignRow>> = [
    {
      key: 'key', label, sort: (r) => r.key, nowrap: true,
      render: (r) => (
        <>
          {r.key}
          {r.small_n && (
            <span class="ox-b small" title={`Fewer than 30 sent: differences between groups this small are noise`}>
              small n
            </span>
          )}
          {r.non_cold > 0 && (
            <span class="ox-b small" title="Sends of non-cold arms (setting non_cold_arms, e.g. a spec request to a buyer): counted, matched and shown, but left out of the reply and visit rates">
              {r.non_cold} not cold
            </span>
          )}
        </>
      ),
    },
    { key: 'sent', label: 'Sent', num: true, group: 'truth', title: 'Confirmed sends (with a sent time)' },
    { key: 'bounced', label: 'Bounced', num: true, group: 'truth' },
    { key: 'replied', label: 'Replied', num: true, group: 'truth' },
    { key: 'reply_rate', label: 'Reply rate', num: true, group: 'truth', title: 'Replied ÷ delivered (sent minus bounced), cold outreach only', render: (r) => rate(r.reply_rate, r) },
    { key: 'door1', label: 'Door 1', num: true, group: 'truth', hideSm: true, title: 'Replied asking for the fix or checklist' },
    { key: 'door2', label: 'Door 2', num: true, group: 'truth', hideSm: true, title: 'Replied asking for the free check' },
    { key: 'calls_booked', label: 'Calls booked', num: true, group: 'truth' },
    { key: 'opted_out', label: 'Opted out', num: true, group: 'truth', hideSm: true },
    {
      key: 'planned_unconfirmed', label: 'Planned, not sent', num: true, group: 'truth',
      title: 'Rows without a sent time. They are in no denominator and get no visits.',
      render: (r) => (r.planned_unconfirmed ? num(r.planned_unconfirmed) : <span class="ox-faint">0</span>),
    },
    { key: 'inferred_visited_prospects', label: 'Prospects who visited', num: true, group: 'inferred', title: 'Prospects with a visit matched to them in this range' },
    { key: 'inferred_visits', label: 'Visits', num: true, group: 'inferred', hideSm: true },
    { key: 'inferred_conversions', label: 'Conversions', num: true, group: 'inferred', title: 'Visited prospects with a contact form, chat or form submit' },
    { key: 'inferred_link_opens', label: 'Link opens', num: true, group: 'inferred', hideSm: true, title: 'Visited prospects whose email link was used (may be a forward)' },
    { key: 'inferred_visit_rate', label: 'Visit rate', num: true, group: 'inferred', title: 'Visited prospects ÷ delivered, cold outreach only', render: (r) => rate(r.inferred_visit_rate, r) },
    {
      key: 'inferred_sent', label: 'Link used, not sent', num: true, group: 'inferred', hideSm: true,
      title: 'Sends without a sent time whose link was used after the planned time: delivery is proven, but they stay out of every denominator until sent_at is filled in',
      render: (r) => (r.inferred_sent ? num(r.inferred_sent) : <span class="ox-faint">0</span>),
    },
    ...(data.sender_check_page
      ? [{ key: 'sender_checks', label: 'Sender checks', num: true, group: 'inferred', hideSm: true, title: `Visited prospects who opened ${data.sender_check_page}` } as Col<CampaignRow>]
      : []),
  ];

  return (
    <>
      {t.planned_unconfirmed > 0 && (
        <p class="ox-note">
          {t.sent
            ? `${num(t.planned_unconfirmed)} planned send${t.planned_unconfirmed === 1 ? ' is' : 's are'} not confirmed yet`
            : `No send is confirmed yet: all ${num(t.planned_unconfirmed)} rows are planned`}{' '}
          (no sent time), so they count in no denominator. Only a visit through their own link is credited, as an inferred send. Fill in sent_at
          as emails go out.
        </p>
      )}
      <section class="block">
        <h2>Campaign results</h2>
        <p class="ox-cap">
          Ground-truth columns (sent, bounced, replied, doors, calls booked) come from the send manifests or the CRM, all time; a send without a
          sent time never counts. Inferred columns come from site visits matched to a prospect in the selected range. The two are never combined
          into one score. With fewer than 30 sent in a group, differences between groups are noise.
        </p>
        <div class="ox-stats">
          {data.sender_check_page && (
            <Stat label="Sender checks" value={num(t.sender_checks)} title={`Visits to ${data.sender_check_page}, where recipients check that your email is real, in range`} />
          )}
          {data.sender_check_page && <Stat label="Checks tied to a prospect" value={num(t.sender_checks_matched)} />}
          {data.sender_check_page && <Stat label={'"No thanks" clicks'} value={num(t.optouts)} title="Opt-out clicks on the sender check page: take them out of the sequence" />}
          <Stat label="Outreach-link visits" value={num(t.link_visits)} />
          <Stat label="Prospects with matched visits" value={num(t.matched_prospects)} />
          <Stat label="Visits not counted" value={num(t.not_counted)} title="Ambiguous between prospects, or tied to a send that is only planned. Listed on Prospects." />
        </div>
        <div class="ox-chips" role="group" aria-label="Group by">
          {DIMENSIONS.map(([k, l]) => (
            <a href={link({ by: k === 'arm' ? null : k })} aria-current={by === k ? 'true' : undefined}>
              {l}
            </a>
          ))}
        </div>
        <Table rows={data.rollups[by]} cols={cols} sort="sent" groups={groups} rowKey={(r) => r.key} empty={<p class="empty">No sends yet.</p>} />
      </section>
      {data.sender_check_page ? (
        data.checks.length > 0 && (
          <section class="block">
            <h2>Recent sender checks</h2>
            <p class="ox-cap">Visits to {data.sender_check_page} in the selected range, newest first.</p>
            <Table
              rows={data.checks}
              sort="at"
              limit={15}
              cols={[
                { key: 'at', label: 'When', num: true, render: (r) => (r.sid ? <a href={link({ t: 'session', sid: r.sid })}>{dateTime(r.at)}</a> : dateTime(r.at)) },
                {
                  key: 'who', label: 'Prospect or network', sort: (r) => r.prospect ?? r.org ?? '',
                  render: (r) =>
                    r.pid ? <a href={link({ t: 'prospects', id: r.pid })}>{r.prospect}</a> : (r.org ?? <span class="ox-faint">unknown network</span>),
                },
                { key: 'place', label: 'Place', hideSm: true },
                { key: 'device', label: 'Device', hideSm: true, render: (r) => r.device ?? '' },
                { key: 'pages', label: 'Pages in that visit', hideSm: true, sort: (r) => r.pages.length, render: (r) => <span class="ox-faint">{r.pages.join(' → ')}</span> },
                { key: 'optout', label: '', sort: (r) => Number(r.optout), render: (r) => (r.optout ? <span class="ox-warn">said no thanks</span> : '') },
              ]}
            />
          </section>
        )
      ) : (
        <p class="ox-cap">
          Tip: set the page recipients use to check that your email is real (<code>dossier site set {ctx.site.id} sender_check_page=/contacted</code>) to
          count sender checks here and in the hot strip.
        </p>
      )}
    </>
  );
}

// ---- Accounts -------------------------------------------------------------------

const KIND_LABELS: Record<string, string> = {
  target: 'Target networks',
  business: 'Business',
  education: 'Education',
  'consumer ISP': 'Consumer ISP',
  mobile: 'Mobile carrier',
  hosting: 'Cloud / VPN',
  unknown: 'No network logged',
};

function AccountsView({ ctx }: { ctx: ViewContext }) {
  const { data, error } = useApi<AccountsData>('accounts', ctx.query);
  if (!data) return <Loading error={error} />;
  const targetsOnly = ctx.hash.ct === 'target';
  const list = targetsOnly ? data.accounts.filter((a) => a.target) : data.accounts;
  const levels = data.intent_labels;
  const selected = ctx.hash.org;
  const cols: Array<Col<AccountRow>> = [
    { key: 'score', label: 'Score', num: true, nowrap: true, title: data.score_help, render: (r) => <>{num(r.score)}<Heat hot={r.hot} now={r.now} /></> },
    {
      key: 'org', label: 'Organization',
      render: (r) => (
        <span class="ox-who">
          <b>{r.org}</b>
          {r.target && <span class="ox-b target">target</span>}
          <span class="ox-sub">
            {r.kind}
            {r.asn != null && ` · AS${r.asn}`}
          </span>
        </span>
      ),
    },
    { key: 'visits', label: 'Visits', num: true },
    { key: 'days', label: 'Days', num: true, hideSm: true, title: 'Distinct days with a visit: an organization that keeps coming back' },
    { key: 'views', label: 'Pages', num: true, hideSm: true },
    { key: 'engaged', label: 'Engaged', num: true, hideSm: true, render: (r) => duration(r.engaged) },
    { key: 'intent', label: 'Deepest intent', hideSm: true, render: (r) => levels[r.intent] ?? '' },
    { key: 'last', label: 'Last seen', num: true, sort: (r) => r.last ?? '', render: (r) => <span title={r.last_text}>{ago(r.last)}</span> },
    {
      key: 'prospects', label: 'Prospects', hideSm: true, sort: (r) => r.prospects.length,
      render: (r) =>
        r.prospects.length ? (
          r.prospects.map((p, i) => (
            <>
              {i > 0 && ', '}
              <a href={link({ t: 'prospects', id: p.pid })}>{p.label}</a>
            </>
          ))
        ) : (
          <span class="ox-faint">–</span>
        ),
    },
  ];
  const kinds = Object.entries(data.kinds).sort((a, b) => b[1]! - a[1]!);
  return (
    <>
      {selected && <AccountDetail org={selected} asn={ctx.hash.asn} levels={levels} refresh={ctx.query.refresh} />}
      <section class="block">
        <h2>Accounts</h2>
        <p class="ox-cap">
          Organizations whose network the visits came from (the network's registered owner). Consumer ISPs, mobile carriers and cloud or VPN hosts
          are left out because they say nothing about who the visitor is. Networks whose name matches the site's target words (by default schools,
          districts, towns, counties, libraries, police and other public bodies) are flagged as targets. Click a row for the visits.
        </p>
        {data.total > 0 && (
          <div class="ox-stats">
            {kinds.map(([k, n]) => (
              <Stat label={KIND_LABELS[k] ?? k} value={num(n!)} pct={pct(n! / data.total)} title="Visits by network type in this range" />
            ))}
          </div>
        )}
        <div class="ox-chips" role="group" aria-label="Filter">
          <a href={link({ ct: null })} aria-current={!targetsOnly ? 'true' : undefined}>
            All
          </a>
          <a href={link({ ct: 'target' })} aria-current={targetsOnly ? 'true' : undefined}>
            Targets only
          </a>
        </div>
        <Table
          rows={list}
          cols={cols}
          sort="score"
          rowKey={(r) => `${r.org}|${r.asn ?? ''}`}
          onRow={(r) => go({ org: r.org, asn: r.asn != null ? String(r.asn) : null })}
          selected={(r) => r.org === selected}
          empty={
            <p class="empty">
              No organization networks in this range. Network organizations come from IP enrichment (IPinfo or the local ASN table); consumer, mobile
              and hosting networks are never listed.
            </p>
          }
        />
      </section>
    </>
  );
}

function AccountDetail({ org, asn, levels, refresh }: { org: string; asn?: string; levels: string[]; refresh?: number }) {
  const { data, error } = useApi<AccountDetailData>('account', { org, asn, refresh });
  if (!data) return <section class="ox-drill">{error ? <p class="error">{error.message}</p> : <p class="muted">Loading…</p>}</section>;
  const s = data.summary;
  return (
    <section class="ox-drill" aria-label={`Account ${org}`}>
      <div class="ox-drill-head">
        <h3>{org}</h3>
        {data.target && <span class="ox-b target">target</span>}
        <button type="button" class="ox-close" onClick={() => go({ org: null, asn: null })}>
          Close
        </button>
      </div>
      <p class="ox-meta">
        {data.kind}
        {data.asn != null && ` · AS${data.asn}`}
      </p>
      <div class="ox-stats">
        <Stat label="Score" value={num(s.score)} title={data.score_help} />
        <Stat label="Visits" value={num(s.visits)} />
        <Stat label="Days" value={num(s.days)} />
        <Stat label="Engaged" value={duration(s.engaged)} />
        <Stat label="Deepest" value={levels[s.intent] ?? ''} />
      </div>
      <Table
        rows={data.visits}
        sort="at"
        limit={15}
        cols={[
          { key: 'at', label: 'Visit', num: true, render: (r) => (r.sid ? <a href={link({ t: 'session', sid: r.sid })}>{dateTime(r.at)}</a> : dateTime(r.at)) },
          { key: 'pages', label: 'Pages', sort: (r) => r.pages.length, render: (r) => <span class="ox-faint">{r.pages.join(' → ')}</span> },
          { key: 'engaged', label: 'Engaged', num: true, hideSm: true, render: (r) => duration(r.engaged) },
          { key: 'score', label: 'Score', num: true },
          {
            key: 'prospect', label: 'Prospect', sort: (r) => r.prospect?.label ?? '',
            render: (r) => (r.prospect ? <a href={link({ t: 'prospects', id: r.prospect.pid })}>{r.prospect.label}</a> : <span class="ox-faint">–</span>),
          },
        ]}
      />
      <p class="ox-cap">All-time visits from this network.</p>
    </section>
  );
}

// ---- Hot right now ----------------------------------------------------------------

function HotStrip({ ctx }: { ctx: ViewContext }) {
  const { data } = useApi<HotData>('hot', { refresh: ctx.query.refresh });
  if (!data) return null;
  const checks = data.sender_checks;
  if (!data.items.length && !checks.day) return null;
  return (
    <div class="ox-hot" role="region" aria-label="Hot right now">
      <strong title="Outreach prospects and target organizations active in the last 24 hours, most recent and highest scoring first">Hot right now</strong>
      {data.items.map((it) => (
        <a
          class="ox-hot-item"
          href={it.kind === 'prospect' ? link({ t: 'prospects', id: it.key }) : link({ t: 'accounts', org: it.key })}
          title={it.what}
        >
          <b>{it.who}</b>{' '}
          <span>
            {it.sub ? `${it.sub} · ` : ''}
            {it.now ? `active ${ago(it.at)}` : ago(it.at)} · score {num(it.score)}
          </span>
        </a>
      ))}
      {checks.day > 0 && (
        <a href={link({ t: 'campaigns' })} title={`Visits to ${data.sender_check_page}, where recipients check that your email is real`}>
          <b>
            {num(checks.day)} sender check{checks.day === 1 ? '' : 's'}
          </b>{' '}
          <span>last 24 h{checks.hour ? ` · ${num(checks.hour)} in the last hour` : ''}</span>
        </a>
      )}
      {data.more > 0 && <span class="ox-more-hot">+{data.more} more on Prospects and Accounts</span>}
    </div>
  );
}

function ProspectsBadge({ ctx }: { ctx: ViewContext }) {
  const { data } = useApi<HotData>('hot', { refresh: ctx.query.refresh });
  const n = data?.items.filter((i) => i.kind === 'prospect').length ?? 0;
  return n ? <span class="badge" title="Prospects active in the last 24 hours">{n}</span> : null;
}

const hasOutreach = (ctx: ViewContext) => ctx.site.outreach === true;

registerView({ id: 'prospects', label: 'Prospects', order: 30, component: ProspectsView, badge: ProspectsBadge, when: hasOutreach });
registerView({ id: 'campaigns', label: 'Campaigns', order: 35, component: CampaignsView, when: hasOutreach });
registerView({ id: 'accounts', label: 'Accounts', order: 40, component: AccountsView });
registerStrip({ id: 'hot', order: 10, component: HotStrip });

