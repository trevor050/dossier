import { CalendarClock, ExternalLink, Eye, MessageSquare, Reply, SearchX, Send } from 'lucide-react';
import { useMemo } from 'react';
import { CopyButton, Empty, ErrorNote, LinkButton, ListSkeleton, StageTrack, cx } from '../components/ui';
import { useInbox, useProspect } from '../lib/api';
import { useGraph, useTasks } from '../lib/data';
import { isHidden, useLocal } from '../lib/local';
import { TaskRow } from './Today';
import { day, dayTime, plural, secs } from '../lib/format';
import { crmUrl, orgWaiting, STAGES, waitingOf, waitingText, waveKey, type Person } from '../lib/model';
import { WaitingLine } from './Outreach';
import { waveLabel } from '../lib/format';
import type { InboxItem } from '../lib/types';

type Ev = { at: number; kind: 'send' | 'reply' | 'visit' | 'message' | 'planned'; title: string; detail?: string; who?: string; href?: string };

/** Organization (kind=org) or single person (kind=person): everything we know, one timeline. */
export function Entity({ kind, id }: { kind: 'org' | 'person'; id: string }) {
  const { graph, loading, error, refetch } = useGraph();
  const org = kind === 'org' ? graph?.orgs.get(id) : null;
  const person = kind === 'person' ? graph?.people.get(id) : null;
  const people = org ? org.people : person ? [person] : [];
  const name = org?.name ?? person?.name ?? person?.email ?? id;
  const inbox = useInbox(org?.name ?? person?.email ?? undefined);
  const lead = people[0] ?? null;
  const { tasks } = useTasks();
  const local = useLocal();
  const selfHref = kind === 'org' ? `#/org/${encodeURIComponent(id)}` : `#/person/${encodeURIComponent(id)}`;
  const orgHref = person?.orgKey ? `#/org/${encodeURIComponent(person.orgKey)}` : null;
  const open = tasks.filter((t) => (t.whoHref === selfHref || (orgHref && t.whoHref === orgHref)) && !isHidden(local.tasks[t.id]));

  if (error) return <ErrorNote error={error} retry={refetch} />;
  if (loading || !graph) return <ListSkeleton rows={4} />;
  if (!org && !person) return <Empty icon={SearchX} title="Not found.">Nobody in the outreach book matches this link.</Empty>;

  const stage = Math.max(...people.map((p) => p.stage));
  const out = people.every((p) => p.status === 'out');
  const emails = people.map((p) => p.email).filter(Boolean).join(', ');
  const hooks = [...new Set(people.flatMap((p) => p.sends.map((s) => s.hook)).filter(Boolean))] as string[];
  const notes = [...new Set(people.flatMap((p) => p.sends.map((s) => s.notes)).filter(Boolean))] as string[];
  const crm = crmUrl(lead);

  return (
    <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0">
        <a href="#/outreach" className="link text-sm text-muted">
          Outreach
        </a>
        <h1 className="mt-1 text-xl font-semibold tracking-[-0.02em]">{name}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
          {org?.county && <span>{org.county} County</span>}
          {person && person.org && (
            <a className="link" href={`#/org/${encodeURIComponent(person.orgKey!)}`}>
              {person.org}
            </a>
          )}
          <span className="flex items-center gap-2">
            <StageTrack stage={stage} facts={people.reduce<boolean[]>((a, p) => a.map((v, i) => v || !!p.facts[i]), [false, false, false, false, false, false, false])} out={out} compact />
            <span className={cx(stage >= 4 ? 'font-medium text-accent-2' : 'text-ink-2')}>
              {out ? (people[0]?.outReason ?? 'Out') : stage < 0 ? 'Not sent yet' : stage >= 3 ? (people.find((p) => p.stage === stage)?.sends[0]?.stage ?? STAGES[stage]) : STAGES[stage]}
            </span>
          </span>
        </div>
        {orgWaiting(people) && <WaitingLine w={orgWaiting(people)!} className="mt-3 block text-md" />}
        <div className="mt-4 flex flex-wrap gap-1">
          {crm && (
            <LinkButton href={crm} external className="border border-rule-2 bg-cotton text-ink">
              Open in Attio <ExternalLink size={13} aria-hidden />
            </LinkButton>
          )}
          {emails && <CopyButton text={emails} label={people.length > 1 ? 'Copy emails' : 'Copy email'} />}
        </div>

        {open.length > 0 && (
          <>
            <h2 className="mt-10 font-medium">To do</h2>
            <ol className="divide-y divide-rule border-b border-rule">
              {open.map((t) => (
                <TaskRow key={t.id} task={t} rank={0} state={local.tasks[t.id]} me={local.me} />
              ))}
            </ol>
          </>
        )}
        <h2 className="mt-10 mb-3 font-medium">Timeline</h2>
        <Timeline people={people} inbox={inbox.data?.items ?? []} />
      </div>

      <aside className="flex min-w-0 flex-col gap-8 text-sm">
        <div>
          <h2 className="mb-2 font-medium">{people.length > 1 ? `People (${people.length})` : 'Contact'}</h2>
          <ul className="flex flex-col gap-4">
            {people.map((p) => (
              <PersonCard key={p.key} p={p} link={kind === 'org' && people.length > 1} />
            ))}
          </ul>
        </div>
        {hooks.length > 0 && (
          <div>
            <h2 className="mb-2 font-medium">Hook</h2>
            <ul className="flex flex-col gap-2 text-ink-2">
              {hooks.map((h) => (
                <li key={h} className="break-words">
                  {h}
                </li>
              ))}
            </ul>
          </div>
        )}
        {notes.length > 0 && (
          <div>
            <h2 className="mb-2 font-medium">Notes</h2>
            <ul className="flex flex-col gap-2 text-ink-2">
              {notes.map((h) => (
                <li key={h} className="break-words">
                  {h}
                </li>
              ))}
            </ul>
          </div>
        )}
      </aside>
    </div>
  );
}

function PersonCard({ p, link }: { p: Person; link: boolean }) {
  const s = p.sends[0];
  return (
    <li className="min-w-0">
      {link ? (
        <a href={`#/person/${encodeURIComponent(p.key)}`} className="font-medium hover:underline">
          {p.name ?? p.email}
        </a>
      ) : (
        <span className="font-medium">{p.name ?? p.email}</span>
      )}
      {p.title && <div className="text-muted">{p.title}</div>}
      {p.email && <div className="truncate text-muted">{p.email}</div>}
      <dl className="mt-2 grid grid-cols-[6rem_minmax(0,1fr)] gap-y-0.5">
        <dt className="text-muted">Pitch</dt>
        <dd className="truncate">{s?.arm ?? s?.campaign ?? 'No arm'}</dd>
        <dt className="text-muted">Wave</dt>
        <dd className="truncate">{s ? waveLabel(waveKey(s)) : ''}</dd>
        <dt className="text-muted">Sender</dt>
        <dd className="truncate">{s?.sender || 'Unknown'}</dd>
        {waitingOf(p) && (
          <>
            <dt className="text-muted">Next step</dt>
            <dd className="break-words">{waitingText(waitingOf(p)!)}</dd>
          </>
        )}
        <dt className="text-muted">Attio stage</dt>
        <dd className="truncate">{s?.stage ?? 'None'}</dd>
        {p.signal && (
          <>
            <dt className="text-muted">On the site</dt>
            <dd>{p.signal.visits ? `${plural(p.signal.visits, 'visit')}, ${secs(p.signal.engaged_seconds)}` : 'No visits'}</dd>
          </>
        )}
      </dl>
    </li>
  );
}

function Timeline({ people, inbox }: { people: Person[]; inbox: InboxItem[] }) {
  const pids = people.map((p) => p.prospect?.pid).filter(Boolean) as string[];
  const detail = useProspect(pids[0] ?? null);
  const events = useMemo(() => {
    const ev: Ev[] = [];
    const emails = new Set(people.map((p) => p.email?.toLowerCase()).filter(Boolean));
    const domains = new Set([...emails].map((e) => e!.split('@')[1]));
    for (const p of people) {
      for (const s of p.sends) {
        if (s.sent_at) ev.push({ at: Date.parse(s.sent_at), kind: 'send', title: `Emailed ${p.name ?? p.email}`, detail: [s.arm, s.sender].filter(Boolean).join(', from ') });
        else if (s.planned_at && !s.excluded) ev.push({ at: Date.parse(s.planned_at), kind: 'planned', title: `Planned email to ${p.name ?? p.email}`, detail: s.arm ?? undefined });
        if (s.replied || s.door1 || s.door2) ev.push({ at: Date.parse(s.sent_at ?? s.planned_at ?? '') + 1, kind: 'reply', title: s.stage ?? 'Replied', detail: s.reply_type || undefined, who: p.name ?? undefined });
      }
      if (!p.prospect && p.signal?.last_visit) {
        ev.push({ at: Date.parse(p.signal.last_visit), kind: 'visit', title: `${plural(p.signal.visits, 'site visit')}, latest`, detail: `${secs(p.signal.engaged_seconds)} engaged${p.signal.scanned_own_domain ? ', scanned their domain' : ''}`, who: p.name ?? undefined });
      }
    }
    for (const v of detail.data?.visits ?? []) {
      ev.push({
        at: Date.parse(v.at),
        kind: 'visit',
        title: `Visited, ${plural(v.views, 'page')}, ${secs(v.engaged)}`,
        detail: v.timeline.map((x) => x.text).slice(0, 6).join(', '),
        href: `#/site/visits?sid=${encodeURIComponent(v.sid)}`,
      });
    }
    for (const m of inbox) {
      const e = m.email?.toLowerCase();
      if (e && !emails.has(e) && !domains.has(e.split('@')[1])) continue;
      ev.push({ at: Date.parse(m.at), kind: 'message', title: m.kind === 'chat' ? 'Chat' : `Form: ${m.topic_label ?? 'contact'}`, detail: m.preview, who: m.name ?? m.email ?? undefined, href: `#/inbox?id=${encodeURIComponent(m.key)}` });
    }
    return ev.filter((e) => Number.isFinite(e.at)).sort((a, b) => b.at - a.at);
  }, [people, inbox, detail.data]);

  if (events.length === 0) return <p className="text-sm text-muted">Nothing yet.</p>;
  return (
    <ol className="relative flex flex-col">
      {events.map((e, i) => (
        <li key={i} className="grid grid-cols-[6.5rem_1.5rem_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0">
          <span className="num pt-0.5 text-xs text-muted">{(e.kind === 'planned' && e.at > Date.now()) || e.kind === 'reply' ? day(new Date(e.at).toISOString()) : dayTime(new Date(e.at).toISOString())}</span>
          <span className="relative flex justify-center">
            {(() => {
              const I = e.kind === 'reply' ? Reply : e.kind === 'message' ? MessageSquare : e.kind === 'visit' ? Eye : e.kind === 'planned' ? CalendarClock : Send;
              return (
                <span className={cx('relative z-10 grid size-6 place-items-center rounded-full bg-paper shadow-[inset_0_0_0_1px_var(--color-rule-2)]', e.kind === 'reply' ? 'text-accent-2' : e.kind === 'planned' ? 'text-faint' : 'text-muted')}>
                  <I size={13} strokeWidth={1.75} aria-hidden />
                </span>
              );
            })()}
            {i < events.length - 1 && <span className="absolute top-6 bottom-[-1.25rem] w-px bg-rule" />}
          </span>
          <div className="min-w-0 text-sm">
            <div className={cx('font-medium', e.kind === 'reply' && 'text-accent-2', e.kind === 'planned' && 'font-normal text-muted')}>
              {e.href ? (
                <a href={e.href} className="link">
                  {e.title}
                </a>
              ) : (
                e.title
              )}
              {e.who && e.kind !== 'send' && <span className="font-normal text-muted">, {e.who}</span>}
            </div>
            {e.detail && <div className="mt-0.5 break-words text-muted">{e.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}
