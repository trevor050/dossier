import { AlarmClock, Check, CheckCheck, CircleSlash, ExternalLink, Eye, Inbox, MailCheck, MessageSquareReply, MoreHorizontal, PenLine, ScanSearch, Send, TrendingUp, UserRound, Users, Wrench, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { ArmSnapshot } from './Outreach';
import { visitTrail } from '../components/VisitDetail';
import { Button, CopyButton, Empty, ErrorNote, LinkButton, ListSkeleton, Menu, Segmented, cx } from '../components/ui';
import { useTasks } from '../lib/data';
import { useOverview, useSiteVisits } from '../lib/api';
import { dashboard } from '../lib/dashboard';
import { delta, type Delta } from '../lib/delta';
import { int, plural, secs } from '../lib/format';
import { TZ, tomorrow, ago, day, dayTime, until } from '../lib/format';
import { isHidden, setTask, useLocal, type TaskState } from '../lib/local';
import { ACT_NOW, KIND_LABEL, TEAM, type Task, type TaskKind } from '../lib/model';
import { patchQuery, useRoute } from '../lib/route';

type Filter = 'all' | 'mine' | 'outreach' | 'inbox' | 'site';

const filters: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'mine', label: 'Mine' },
  { value: 'outreach', label: 'Outreach' },
  { value: 'inbox', label: 'Inbox' },
  { value: 'site', label: 'Site' },
];
const visibleFilters = filters.filter(({ value }) => value === 'outreach' || value === 'inbox' ? dashboard[value] : true);

export function Today() {
  const { tasks, upcoming, loading, error, partial, refetch, graph } = useTasks();
  const local = useLocal();
  const route = useRoute();
  const filter = visibleFilters.find(({ value }) => value === route.query.get('f'))?.value ?? 'all';
  const ownerOf = (t: Task) => local.tasks[t.id]?.owner ?? t.owner;
  const open = tasks.filter((t) => !isHidden(local.tasks[t.id]));
  const counts: Record<Filter, number> = {
    all: open.length,
    mine: open.filter((t) => ownerOf(t) === local.me).length,
    outreach: open.filter((t) => t.group === 'outreach').length,
    inbox: open.filter((t) => t.group === 'inbox').length,
    site: open.filter((t) => t.group === 'site').length,
  };
  const shown = open.filter((t) => (filter === 'all' ? true : filter === 'mine' ? ownerOf(t) === local.me : t.group === filter));
  const [all, setAll] = useState(false);
  const now = shown.filter((t) => t.value >= ACT_NOW);
  const later = shown.filter((t) => t.value < ACT_NOW);
  const visibleLater = all ? later : later.slice(0, 5);
  const handled = tasks
    .map((t) => ({ t, s: local.tasks[t.id] }))
    .filter(({ s }) => isHidden(s) && s?.at && Date.now() - s.at < 86_400_000 * 2)
    .sort((a, b) => (b.s!.at ?? 0) - (a.s!.at ?? 0));

  return (
    <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_300px]">
      <section aria-labelledby="today-h" className="min-w-0">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 id="today-h" className="text-xl font-semibold tracking-[-0.02em]">
              Today
            </h1>
            <p className="text-sm text-muted">{new Date().toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric' })}</p>
          </div>
          <Segmented<Filter>
            label="Filter tasks"
            value={filter}
            onChange={(v) => patchQuery({ f: v === 'all' ? null : v })}
            options={visibleFilters.map((item) => ({ ...item, count: counts[item.value] }))}
          />
        </div>

        {partial.length > 0 && <p className="mb-3 text-sm text-warn">Could not load {partial.join(', ')}; those tasks may be missing.</p>}
        {error ? (
          <ErrorNote error={error} retry={refetch} />
        ) : loading ? (
          <ListSkeleton rows={5} />
        ) : shown.length === 0 ? (
          <Empty icon={CheckCheck} title={filter === 'all' ? 'Nothing needs you today.' : filter === 'mine' ? `Nothing assigned to ${local.me}.` : 'Nothing here right now.'}>
            {upcoming[0] ? (
              <>
                Next up: {upcoming[0].text}, {until(new Date(upcoming[0].at).toISOString())}.
              </>
            ) : null}
          </Empty>
        ) : (
          <>
            {now.length > 0 ? (
              <ol aria-label="Act now" className="divide-y divide-rule border-y border-rule">
                {now.map((t, i) => (
                  <TaskRow key={t.id} task={t} rank={i + 1} state={local.tasks[t.id]} me={local.me} />
                ))}
              </ol>
            ) : (
              <p className="border-y border-rule py-4 text-md font-medium">Nobody is waiting on you.</p>
            )}
            {later.length > 0 && (
              <>
                <h2 className="mt-10 mb-1 font-medium">Worth knowing</h2>
                <ol aria-label="Worth knowing" className="divide-y divide-rule border-y border-rule">
                  {visibleLater.map((t, i) => (
                    <TaskRow key={t.id} task={t} rank={now.length + i + 1} state={local.tasks[t.id]} me={local.me} />
                  ))}
                </ol>
                {later.length > visibleLater.length && (
                  <Button className="mt-4" onClick={() => setAll(true)}>
                    Show {later.length - visibleLater.length} more
                  </Button>
                )}
              </>
            )}
          </>
        )}

        {handled.length > 0 && (
          <details className="mt-6 text-sm">
            <summary className="cursor-pointer text-muted hover:text-ink">Handled recently ({handled.length})</summary>
            <ul className="mt-2 divide-y divide-rule">
              {handled.map(({ t, s }) => (
                <li key={t.id} className="flex items-center gap-3 py-2">
                  <span className={cx('w-20 shrink-0', s?.state === 'done' ? 'text-good' : 'text-muted')}>{s?.state === 'done' ? 'Done' : s?.state === 'snoozed' ? 'Snoozed' : 'Dismissed'}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {t.who}: {t.headline}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => setTask(t.id, { state: undefined, at: undefined, until: undefined })}>
                    Undo
                  </Button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      <aside aria-label="Context" className="flex min-w-0 flex-col gap-8 text-sm lg:pt-[68px]">
        <SiteToday />
        {upcoming.length > 0 && (
        <div>
          <h2 className="mb-2 font-medium">Coming up</h2>
          {(
            <ul className="flex flex-col gap-2">
              {upcoming.slice(0, 5).map((u) => (
                <li key={u.id} className="flex gap-3">
                  <span className="num w-14 shrink-0 text-muted">{day(new Date(u.at).toISOString())}</span>
                  {u.href ? (
                    <a href={u.href} className="link min-w-0">
                      {u.text}
                    </a>
                  ) : (
                    <span>{u.text}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        )}
        {graph && <ArmSnapshot graph={graph} />}
      </aside>
    </div>
  );
}

function taskHrefEnabled(href: string) {
  if (/^#\/inbox(?:[/?]|$)/.test(href)) return dashboard.inbox;
  if (/^#\/(outreach|org|person)(?:[/?]|$)/.test(href)) return dashboard.outreach;
  return true;
}

export function TaskRow({ task: t, rank, state, me }: { task: Task; rank: number; state: TaskState | undefined; me: string }) {
  const [draft, setDraft] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const owner = state?.owner ?? t.owner;
  const finish = (s: TaskState) => {
    const commit = () => setTask(t.id, { ...s, at: Date.now() }, `${t.who || t.headline}: ${s.state === 'done' ? 'done' : s.state === 'snoozed' ? 'snoozed' : 'dismissed'}`);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return commit();
    setLeaving(true);
    setTimeout(commit, 170);
  };
  const links = t.links.filter((l) => taskHrefEnabled(l.href));
  const primaryLink = !t.draft ? links[0] : undefined;
  const whoHref = t.whoHref && taskHrefEnabled(t.whoHref) ? t.whoHref : null;
  const crm = dashboard.outreach ? t.crm : null;
  const mailto = useMemo(() => (t.draft ? `mailto:${encodeURIComponent(t.draft.to ?? '')}?subject=${encodeURIComponent(t.draft.subject)}&body=${encodeURIComponent(t.draft.body)}` : null), [t.draft]);
  const when = t.kind === 'send_due' ? (t.due ? `due ${until(new Date(t.due).toISOString())}` : 'today') : t.group === 'site' ? null : ago(new Date(t.at).toISOString());

  return (
    <li className={cx('group grid gap-x-2 py-4', rank ? 'grid-cols-[1.75rem_minmax(0,1fr)]' : 'grid-cols-1', leaving && 'task-leave')}>
      {rank > 0 && (
        <span className="num pt-0.5 text-sm text-muted" aria-hidden>
          {rank}
        </span>
      )}
      <div className="min-w-0">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 text-md leading-snug">
            {t.who === '' ? (
              <span className="font-semibold">{t.headline}</span>
            ) : (
              <>
                {whoHref ? (
                  <a href={whoHref} className="font-semibold hover:underline hover:decoration-rule-2 hover:underline-offset-3">
                    {t.who}
                  </a>
                ) : (
                  <span className="font-semibold">{t.who}</span>
                )}{' '}
                <span className="text-ink-2">{t.headline}</span>
              </>
            )}
          </p>
          {when && <span className="shrink-0 text-xs whitespace-nowrap text-muted">{when}</span>}
        </div>
        <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm text-muted">
          <KindIcon kind={t.kind} />
          <span className="truncate">
          {KIND_LABEL[t.kind]}
          {t.context ? `, ${t.context}` : ''}
          <span className="sm:hidden">, {owner}</span>
          </span>
        </p>

        {t.evidence.length > 0 && (
          <ul className="mt-2 flex flex-col gap-0.5 text-sm">
            {t.evidence.map((e, i) => (
              <li key={i} className="flex gap-3">
                {t.evidence.some((x) => x.at) && <span className="num w-[3.25rem] shrink-0 text-xs leading-5 text-muted">{e.at ? day(new Date(e.at).toISOString()) : ''}</span>}
                <span className="min-w-0 break-words text-ink-2">{e.text}</span>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-1">
          <p className="mr-2 text-sm font-medium">
            <span className="text-accent-2">Next:</span> {t.next}
          </p>
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto sm:gap-1">
            {t.draft && (
              <Button size="sm" variant="quiet" aria-expanded={draft} onClick={() => setDraft((d) => !d)}>
                <PenLine size={14} aria-hidden />
                Draft
              </Button>
            )}
            {crm && (
              <LinkButton href={crm} external className="max-sm:hidden">
                CRM
                <ExternalLink size={13} aria-hidden />
              </LinkButton>
            )}
            {primaryLink && (
              <a href={primaryLink.href} className="inline-flex h-8 items-center rounded-[var(--radius-input)] border border-rule-2 bg-cotton px-2.5 text-sm font-medium hover:bg-paper-2 [@media(pointer:coarse)]:h-10">
                {primaryLink.label}
              </a>
            )}
            {links
              .filter((l) => l !== primaryLink)
              .map((l) => (
                <LinkButton key={l.href} href={l.href} className="max-sm:hidden">
                  {l.label}
                </LinkButton>
              ))}
            <Menu
              trigger={
                <Button size="sm" variant="ghost" aria-label={`Assigned to ${owner}. Change`}>
                  <UserRound size={14} strokeWidth={1.5} aria-hidden className="max-sm:hidden" />
                  <span className="grid size-6 place-items-center rounded-full bg-paper-3 text-[11px] font-semibold text-ink-2 shadow-[inset_0_0_0_1px_var(--color-rule)] sm:hidden" aria-hidden>
                    {owner && owner !== 'Unassigned' ? owner.slice(0, 1) : '?'}
                  </span>
                  <span className={cx('max-sm:hidden', owner === me && 'text-ink')}>{owner}</span>
                </Button>
              }
              items={TEAM.map((m) => ({ label: m, checked: owner === m, onSelect: () => setTask(t.id, { owner: m }) }))}
            />
            <Button size="sm" variant="quiet" onClick={() => finish({ state: 'done' })} aria-label={`Mark done: ${t.who}`}>
              <Check size={14} aria-hidden />
              Done
            </Button>
            <Menu
              trigger={
                <Button size="sm" variant="ghost" aria-label="More">
                  <MoreHorizontal size={16} aria-hidden />
                </Button>
              }
              items={[
                { label: <MenuLabel icon={AlarmClock}>Snooze until tomorrow</MenuLabel>, onSelect: () => finish({ state: 'snoozed', until: tomorrow() }) },
                { label: <MenuLabel icon={CircleSlash}>Not relevant</MenuLabel>, onSelect: () => finish({ state: 'dismissed' }) },
                ...(crm ? [{ label: <MenuLabel icon={ExternalLink}>Open in CRM</MenuLabel>, onSelect: () => window.open(crm, '_blank', 'noopener') }] : []),
                ...links.map((l) => ({ label: l.label, onSelect: () => (location.hash = l.href.slice(1)) })),
              ]}
            />
          </div>
        </div>

        {draft && t.draft && (
          <div data-hold-reload className="mt-3 rounded-[var(--radius-card)] border border-rule bg-cotton">
            <div className="border-b border-rule px-3 py-2 text-sm">
              <span className="text-muted">To</span> {t.draft.to ?? 'no email on file'}
              <span className="ml-4 text-muted">Subject</span> {t.draft.subject}
            </div>
            <pre className="m-0 px-3 py-3 font-sans text-sm leading-relaxed whitespace-pre-wrap">{t.draft.body}</pre>
            <div className="flex flex-wrap gap-1 border-t border-rule px-2 py-2">
              <CopyButton text={`Subject: ${t.draft.subject}\n\n${t.draft.body}`} label="Copy" />
              {mailto && (
                <a href={mailto} className="inline-flex h-8 items-center rounded-[var(--radius-input)] px-2.5 text-sm font-medium text-muted hover:bg-paper-2 hover:text-ink">
                  Open in mail
                </a>
              )}
              <span className="ml-auto self-center px-2 text-xs text-faint">Never mentions their site visits.</span>
            </div>
          </div>
        )}
        {t.kind === 'inbox' && <p className="sr-only">Received {dayTime(new Date(t.at).toISOString())}</p>}
      </div>
    </li>
  );
}

const KIND_ICON: Record<TaskKind, LucideIcon> = {
  reply: MessageSquareReply,
  inbox: Inbox,
  scan: ScanSearch,
  came_back: Eye,
  org_cluster: Users,
  send_due: Send,
  sender_check: MailCheck,
  site_fix: Wrench,
  opportunity: TrendingUp,
};

function KindIcon({ kind }: { kind: TaskKind }) {
  const I = KIND_ICON[kind];
  return <I size={14} strokeWidth={1.5} aria-hidden className="shrink-0 text-faint" />;
}

function MenuLabel({ icon: I, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <span className="flex items-center gap-2">
      <I size={15} strokeWidth={1.5} aria-hidden className="text-muted" />
      {children}
    </span>
  );
}

/** Today on the website in one glance: counts, then the latest visits as page trails. */
/** "+2 vs yesterday" under a number; yesterday is counted up to the same time of day. */
function DeltaLine({ d }: { d: Delta | null }) {
  if (!d) return null;
  return <dd className={cx('num text-xs', d.dir === 'up' ? 'text-good' : d.dir === 'down' ? 'text-bad' : 'text-muted')}>{d.dir === 'flat' ? 'Same as yesterday' : `${d.text} vs yesterday`}</dd>;
}

function SiteToday() {
  const today = useOverview('today');
  const week = useOverview('7d');
  const latest = useSiteVisits('today', undefined, {}, 0);
  const k = today.data?.kpis;
  const stories = latest.data?.stories ?? [];
  return (
    <div>
      <h2 className="mb-2 flex items-baseline justify-between gap-3 font-medium">
        On the site today
        <a href="#/site/overview?r=today" className="link text-xs font-normal text-muted">
          Details
        </a>
      </h2>
      {!k ? (
        <p className="text-muted">{today.error ? 'Couldn\'t load site numbers.' : 'Loading…'}</p>
      ) : (
        <>
          <dl className="grid grid-cols-3 gap-3">
            <div>
              <dt className="text-xs text-muted">Visits</dt>
              <dd className="num text-lg font-semibold">{int(k.visits)}</dd>
              <DeltaLine d={delta(k, today.data!.prev, 'visits')} />
            </div>
            <div>
              <dt className="text-xs text-muted">People</dt>
              <dd className="num text-lg font-semibold">{int(k.people)}</dd>
              <DeltaLine d={delta(k, today.data!.prev, 'people')} />
            </div>
            <div>
              <dt className="text-xs text-muted">Converted</dt>
              <dd className={cx('num text-lg font-semibold', k.conversions > 0 && 'text-accent-2')}>{int(k.conversions)}</dd>
              <DeltaLine d={delta(k, today.data!.prev, 'conversions')} />
            </div>
          </dl>
          {stories.length > 0 ? (
            <ul className="mt-3 flex flex-col gap-1.5">
              {stories.slice(0, 5).map((s) => {
                const trail = visitTrail(s);
                return (
                  <li key={s.sid} className="flex gap-2">
                    <span className="num w-14 shrink-0 text-muted">{ago(s.start)}</span>
                    <a href={`#/site/visits?r=today&sid=${encodeURIComponent(s.sid)}`} className="link min-w-0 truncate">
                      {trail.slice(0, 4).join(' › ')}
                      {s.engaged != null && <span className="text-muted">, {secs(s.engaged)}</span>}
                    </a>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-muted">No visits yet today.</p>
          )}
          {week.data && (
            <p className="mt-3 text-muted">
              This week: {plural(week.data.kpis.visits, 'visit')}, {plural(week.data.kpis.conversions, 'conversion')}.{' '}
              <a href="#/site/overview" className="link">
                Week overview
              </a>
            </p>
          )}
        </>
      )}
    </div>
  );
}
