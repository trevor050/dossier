import { DoorOpen, Eye, Filter, MousePointerClick, Phone, Reply, Send, Trophy, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Button, Empty, ErrorNote, ListSkeleton, PageHead, Segmented, StagePath, cx } from '../components/ui';
import { useGraph } from '../lib/data';
import { ago, day, plural, secs } from '../lib/format';
import { progressOf, armKind, armRows, isCold, orgWaiting, shortWave, STAGES, waitingText, waveKey, waves, type Graph, type Person, type Status, type Waiting } from '../lib/model';
import { href, patchQuery, useRoute } from '../lib/route';

type StageFilter = 'all' | 'waiting' | 'moving' | 'replied' | 'quiet' | 'planned' | 'out';

/** One board row: an organization (or a lone person with no org) with everyone from it in this wave. */
type OrgRow = {
  key: string;
  name: string;
  href: string;
  people: Person[];
  /** Hottest person. */
  lead: Person;
  /** Person furthest along, for the stage label. */
  furthest: Person;
  facts: boolean[];
  stage: number;
  status: Status;
  heat: number;
  arms: string[];
  visits: number;
  engaged: number;
  scanned: boolean;
  lastVisit: string | null;
  /** Wave ids of everyone in the row, newest first. */
  waves: string[];
  waiting: Waiting | null;
};

const armOf = (p: Person) => p.sends[0]?.arm ?? p.sends[0]?.campaign ?? 'No arm';

function groupOrgs(people: Person[]): OrgRow[] {
  const by = new Map<string, Person[]>();
  for (const p of people) {
    const k = p.orgKey ?? `~${p.key}`;
    const xs = by.get(k);
    if (xs) xs.push(p);
    else by.set(k, [p]);
  }
  const rows: OrgRow[] = [];
  for (const [key, xs] of by) {
    const ps = [...xs].sort((a, b) => b.heat - a.heat);
    const lead = ps[0];
    if (!lead) continue;
    const furthest = ps.reduce((a, p) => (p.stage > a.stage ? p : a), lead);
    const orgKey = lead.orgKey;
    const last = ps
      .map((p) => p.signal?.last_visit ?? p.prospect?.last ?? null)
      .filter((x): x is string => !!x)
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    rows.push({
      key,
      name: ps.find((p) => p.org)?.org ?? lead.name ?? lead.email ?? 'Unknown',
      href: orgKey ? `#/org/${encodeURIComponent(orgKey)}` : `#/person/${encodeURIComponent(lead.key)}`,
      people: ps,
      lead,
      furthest,
      facts: ps.reduce<boolean[]>((a, p) => a.map((v, i) => v || !!p.facts[i]), STAGES.map(() => false)),
      stage: furthest.stage,
      status: ps.every((p) => p.status === 'out') ? 'out' : ps.every((p) => p.status === 'planned') ? 'planned' : 'active',
      heat: Math.max(...ps.map((p) => p.heat)),
      arms: [...new Set(ps.map(armOf))],
      visits: ps.reduce((n, p) => n + Math.max(p.signal?.visits ?? 0, p.prospect?.visits ?? 0), 0),
      engaged: ps.reduce((n, p) => n + Math.max(p.signal?.engaged_seconds ?? 0, p.prospect?.engaged ?? 0), 0),
      scanned: ps.some((p) => p.signal?.scanned_own_domain),
      lastVisit: last ?? null,
      waves: [...new Set(ps.flatMap((p) => p.sends.map(waveKey)))],
      waiting: orgWaiting(ps),
    });
  }
  return rows.sort((a, b) => b.heat - a.heat);
}

function peopleInWave(graph: Graph, wave: string | null): Person[] {
  const all = [...graph.people.values()];
  return wave ? all.filter((p) => p.sends.some((s) => waveKey(s) === wave)) : all;
}

export function Outreach() {
  const { graph, sends, loading, error, refetch } = useGraph();
  const route = useRoute();
  const allWaves = useMemo(() => waves(sends), [sends]);
  const wave = route.query.get('w') || null;
  const arm = route.query.get('arm') ?? '';
  const sf = (route.query.get('s') as StageFilter) || 'all';
  const everyone = useMemo(() => (graph ? peopleInWave(graph, null) : []), [graph]);
  const people = useMemo(() => (graph ? peopleInWave(graph, wave).sort((a, b) => b.heat - a.heat) : []), [graph, wave]);
  const arms = useMemo(() => armRows(people), [people]);
  const inArm = arm ? people.filter((p) => armOf(p) === arm) : people;
  /** Org-level predicates (an org sits in exactly one bucket), the same ones the folds use. */
  const match = (f: StageFilter) => (r: OrgRow) => {
    switch (f) {
      case 'waiting':
        return r.waiting?.on === 'us';
      case 'moving':
        return r.status === 'active' && r.stage >= 1 && r.stage < 3;
      case 'replied':
        return r.stage >= 3;
      case 'quiet':
        return r.status === 'active' && r.stage < 1;
      case 'planned':
        return r.status === 'planned';
      case 'out':
        return r.status === 'out';
      default:
        return true;
    }
  };
  const allRows = useMemo(() => groupOrgs(inArm), [inArm]);
  const rows = useMemo(() => allRows.filter(match(sf)), [allRows, sf]);
  const c = (f: StageFilter) => allRows.filter(match(f)).length;
  const waveName = allWaves.find((w) => w.id === wave)?.label;

  if (error) return <ErrorNote error={error} retry={refetch} />;

  return (
    <div>
      <PageHead
        title={waveName ?? 'Outreach'}
        sub={
          loading
            ? ' '
            : `${plural(groupOrgs(people).length, 'organization')}, ${plural(people.length, 'prospect')}${wave ? '' : `, ${plural(allWaves.length, 'wave')}`}${arm ? `, ${arm}` : ''}`
        }
        right={
          wave || arm ? (
            <a href={href('/outreach', {})} className="link text-sm text-muted">
              All waves, all pitches
            </a>
          ) : null
        }
      />

      {loading || !graph ? (
        <ListSkeleton rows={6} />
      ) : everyone.length === 0 ? (
        <Empty icon={Send} title="No sends yet.">Import a manifest, add prospects with dossier crm upsert, or run a CRM sync.</Empty>
      ) : (
        <div className="grid gap-x-12 gap-y-10 xl:grid-cols-[minmax(0,1fr)_340px]">
          <section aria-labelledby="board-h" className="min-w-0">
            <h2 id="board-h" className="sr-only">
              Prospects, hottest first
            </h2>
            <Funnel people={inArm} />
            <WaveTable everyone={everyone} list={allWaves} active={wave} arm={arm} />
            <div className="mt-8 mb-3 flex flex-wrap items-center justify-between gap-3">
              <Segmented<StageFilter>
                label="Filter by stage"
                value={sf}
                onChange={(v) => patchQuery({ s: v === 'all' ? null : v })}
                options={[
                  { value: 'all', label: 'All', count: c('all') },
                  ...(c('waiting') ? [{ value: 'waiting' as const, label: 'Waiting on us', count: c('waiting') }] : []),
                  { value: 'moving', label: 'Visited, no reply', count: c('moving') },
                  { value: 'replied', label: 'Replied', count: c('replied') },
                  { value: 'quiet', label: 'No response', count: c('quiet') },
                  { value: 'planned', label: 'Not sent', count: c('planned') },
                  { value: 'out', label: 'Out', count: c('out') },
                ]}
              />
            </div>
            {rows.length === 0 ? (
              <Empty icon={Filter} title="Nobody at this stage." />
            ) : sf === 'all' ? (
              <Folded key={`${wave}|${arm}`} rows={rows} byWave={!wave} labels={allWaves} />
            ) : sf === 'quiet' || sf === 'planned' || sf === 'out' ? (
              <Compact rows={rows} kind={sf} />
            ) : (
              <Board key={`${wave}|${arm}|${sf}`} rows={rows} showWave={!wave} labels={allWaves} />
            )}
          </section>
          <aside aria-labelledby="arms-h" className="min-w-0">
            <Arms rows={arms} people={people} wave={wave} active={arm} labels={allWaves} />
          </aside>
        </div>
      )}
    </div>
  );
}

/** One icon per stage, in STAGES order. */
const STAGE_ICON: LucideIcon[] = [Send, Eye, MousePointerClick, Reply, DoorOpen, Phone, Trophy];

type WaveInfo = ReturnType<typeof waves>[number];

/** One row per wave, newest first; clicking a row filters the page to it. Counts, cold pitches only. */
function WaveTable({ everyone, list, active, arm }: { everyone: Person[]; list: WaveInfo[]; active: string | null; arm: string }) {
  const [more, setMore] = useState(false);
  if (list.length < 2) return null;
  const pool = everyone.filter((p) => isCold(p.sends[0]?.arm) && (!arm || armOf(p) === arm));
  const count = (ps: Person[]) => {
    const sent = ps.filter((p) => p.stage >= 0);
    return { sent: sent.length, planned: ps.filter((p) => p.status === 'planned').length, visited: sent.filter((p) => p.facts[1]).length, replied: sent.filter((p) => p.facts[3]).length, door: sent.filter((p) => p.facts[4]).length, call: sent.filter((p) => p.facts[5]).length };
  };
  const stats = list.map((w) => ({ w, ...count(pool.filter((p) => p.sends.some((s) => waveKey(s) === w.id))) }));
  // The total is counted from people, so someone sent in two waves is counted once.
  const total = count(pool);
  const shown = more ? stats : stats.slice(0, 7);
  const cols = 'grid-cols-[minmax(0,1fr)_repeat(4,3rem)] sm:grid-cols-[minmax(0,1fr)_repeat(5,4.25rem)]';
  const row = (key: string, label: ReactNode, sub: ReactNode, href_: string, cur: boolean, n: ReturnType<typeof count>) => (
    <li key={key}>
      <a href={href_} aria-current={cur ? 'true' : undefined} className={cx('-mx-2 grid items-baseline gap-2 rounded-[var(--radius-input)] px-2 py-2 text-sm', cols, cur ? 'bg-paper-2 font-medium' : 'hover:bg-paper-2')}>
        <span className="min-w-0">
          <span className="block truncate sm:inline">{label}</span>
          {sub && <span className="block text-xs font-normal text-muted sm:ml-2 sm:inline">{sub}</span>}
        </span>
        <span className="num text-right">{n.sent}</span>
        <span className={cx('num hidden text-right sm:block', !n.visited && 'text-muted')}>{n.visited}</span>
        <span className={cx('num text-right', !n.replied && 'text-muted')}>{n.replied}</span>
        <span className={cx('num text-right', n.door ? 'text-accent-2' : 'text-muted')}>{n.door}</span>
        <span className={cx('num text-right', !n.call && 'text-muted')}>{n.call}</span>
      </a>
    </li>
  );
  return (
    <section aria-labelledby="waves-h" className="mt-8">
      <div className="mb-1 flex flex-col gap-x-3 sm:flex-row sm:items-baseline sm:justify-between">
        <h2 id="waves-h" className="shrink-0 font-medium">
          Waves
        </h2>
        <span className="text-xs text-muted">Cold pitches{arm ? `, ${arm}` : ''}. Each wave is too small to rank on its own; read the counts.</span>
      </div>
      <div className={cx('grid gap-2 border-b border-rule pb-1.5 text-xs text-muted', cols)}>
        <span />
        <span className="text-right">Sent</span>
        <span className="hidden text-right sm:block">Visited</span>
        <span className="text-right">Replied</span>
        <span className="text-right">Door</span>
        <span className="text-right">Call</span>
      </div>
      <ul>
        {row('all', 'All waves', total.planned ? `+${total.planned} planned` : null, href('/outreach', { arm: arm || null }), !active, total)}
        {shown.map((x) => row(x.w.id, x.w.label, x.planned ? `+${x.planned} planned` : null, href('/outreach', { w: x.w.id, arm: arm || null }), active === x.w.id, x))}
      </ul>
      {stats.length > shown.length && (
        <button type="button" onClick={() => setMore(true)} className="mt-1 text-sm text-muted underline decoration-rule-2 underline-offset-3 hover:text-ink">
          {stats.length - shown.length} older waves
        </button>
      )}
    </section>
  );
}

/** Counts per stage, cumulative (everyone who replied also counts as sent). Counts, not rates. */
function Funnel({ people }: { people: Person[] }) {
  const cold = people.filter((p) => isCold(p.sends[0]?.arm));
  const sent = cold.filter((p) => p.stage >= 0);
  const planned = cold.filter((p) => p.status === 'planned').length;
  const steps = STAGES.map((s, i) => ({ s, n: sent.filter((p) => p.facts[i]).length }));
  return (
    <div>
      <ol className="grid grid-cols-4 gap-x-4 gap-y-4 sm:grid-cols-7">
        {steps.map(({ s, n }, i) => (
          <li key={s} className="min-w-0 border-t-2 pt-2" style={{ borderColor: n > 0 ? (i >= 4 ? 'var(--color-accent)' : 'var(--color-ink-2)') : 'var(--color-rule)' }}>
            <div className={cx('num text-xl leading-none font-medium tracking-[-0.02em]', n === 0 && 'font-normal text-muted')}>{n}</div>
            <div className="mt-1.5 flex items-center gap-1.5 text-sm text-muted">
              {(() => {
                const I = STAGE_ICON[i]!;
                return <I size={14} strokeWidth={1.5} aria-hidden className={cx('shrink-0', n > 0 && i >= 4 ? 'text-accent-2' : 'text-faint')} />;
              })()}
              {s}
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-sm text-muted">
        Prospects, cold pitches only.{planned ? ` ${planned} more drafted, not sent.` : ''} Visits count from the send on.
      </p>
    </div>
  );
}

/** Default layout: orgs with activity as full rows, then one disclosure each for quiet, not sent and out. */
function Folded({ rows, byWave, labels }: { rows: OrgRow[]; byWave: boolean; labels: WaveInfo[] }) {
  const active = rows.filter((r) => r.status === 'active' && r.stage >= 1);
  const quietAll = rows.filter((r) => r.status === 'active' && r.stage < 1);
  // Cold rows match the counters above; partners and buyer requests get their own fold.
  const coldRow = (r: OrgRow) => r.people.some((p) => isCold(p.sends[0]?.arm));
  const quiet = quietAll.filter(coldRow);
  const other = quietAll.filter((r) => !coldRow(r));
  const partners = other.filter((r) => r.people.some((p) => armKind(p.sends[0]?.arm) === 'partner')).length;
  const otherLabel = [partners && plural(partners, 'partner'), other.length - partners && plural(other.length - partners, 'buyer request')].filter(Boolean).join(' and ');
  const planned = rows.filter((r) => r.status === 'planned');
  const out = rows.filter((r) => r.status === 'out');
  return (
    <div>
      {active.length > 0 ? (
        <Board rows={active} showWave={byWave} labels={labels} />
      ) : (
        <p className="border-b border-rule py-4 text-sm text-muted">No visits or replies yet.</p>
      )}
      <Fold rows={quiet} kind="quiet" summary={`${plural(quiet.length, 'organization')} sent, no response yet`} byWave={byWave} labels={labels} />
      <Fold rows={other} kind="quiet" summary={`${otherLabel} sent, no response yet. Not in cold counts.`} byWave={byWave} labels={labels} />
      <Fold rows={planned} kind="planned" summary={`${plural(planned.length, 'organization')} drafted, not sent`} byWave={byWave} labels={labels} />
      <Fold rows={out} kind="out" summary={`${plural(out.length, 'organization')} out: bounced, opted out or do not contact`} byWave={byWave} labels={labels} />
    </div>
  );
}

function Fold({ rows, kind, summary, byWave, labels }: { rows: OrgRow[]; kind: 'quiet' | 'planned' | 'out'; summary: string; byWave: boolean; labels: WaveInfo[] }) {
  if (rows.length === 0) return null;
  // Inside the fold, group by the row's newest wave (labels are newest first).
  const groups = byWave
    ? labels.map((w) => ({ w, rows: rows.filter((r) => newestWave(r, labels) === w.id) })).filter((g) => g.rows.length)
    : [];
  return (
    <details className="group border-b border-rule">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 py-3 text-sm text-muted hover:text-ink [&::-webkit-details-marker]:hidden">
        <svg viewBox="0 0 16 16" aria-hidden className="size-3.5 shrink-0 transition-transform group-open:rotate-90">
          <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="min-w-0">{summary}</span>
        {groups.length > 1 && (
          <span className="ml-auto shrink-0 text-xs max-sm:hidden">
            {groups.slice(0, 3).map((g) => `${shortWave(g.w.label)}: ${g.rows.length}`).join(', ')}
            {groups.length > 3 ? `, +${groups.length - 3} waves` : ''}
          </span>
        )}
      </summary>
      {groups.length > 1 ? (
        groups.map((g) => (
          <div key={g.w.id}>
            <h3 className="border-t border-rule py-2 pl-5 text-xs font-medium text-muted">
              {g.w.label}, {g.rows.length}
            </h3>
            <Compact rows={g.rows} kind={kind} />
          </div>
        ))
      ) : (
        <Compact rows={rows} kind={kind} />
      )}
    </details>
  );
}

const newestWave = (r: OrgRow, labels: WaveInfo[]) => labels.find((w) => r.waves.includes(w.id))?.id ?? r.waves[0];

/** Quiet, planned and out orgs: one hairline row each, no stage track. */
function Compact({ rows: all, kind }: { rows: OrgRow[]; kind: 'quiet' | 'planned' | 'out' }) {
  const [n, setN] = useState(25);
  const rows = all.slice(0, n);
  return (
    <>
    <ul className="divide-y divide-rule border-t border-rule pb-1">
      {rows.map((r) => {
        const detail = kind === 'out' ? r.furthest.outReason : kind === 'planned' ? `Planned ${day(r.lead.sends[0]?.planned_at)}` : r.arms.join(', ');
        return (
          <li key={r.key} className="flex items-baseline justify-between gap-4 py-2 pl-5 text-sm">
            <span className="min-w-0">
              <a href={r.href} className="font-medium hover:underline hover:decoration-rule-2 hover:underline-offset-3">
                {r.name}
              </a>
              <span className="ml-2 text-muted">{person(r)}</span>
              {r.waiting && <WaitingLine w={r.waiting} className="mt-0.5 block" />}
            </span>
            <span className="max-w-[45%] shrink-0 truncate text-muted max-sm:max-w-[35%]">{detail}</span>
          </li>
        );
      })}
    </ul>
    {all.length > n && (
      <button type="button" onClick={() => setN(n + 100)} className="mb-2 ml-5 text-sm text-muted underline decoration-rule-2 underline-offset-3 hover:text-ink">
        Show {Math.min(100, all.length - n)} more of {all.length - n}
      </button>
    )}
    </>
  );
}

const person = (r: OrgRow) => [r.lead.name, r.lead.title].filter(Boolean).join(', ') || r.lead.email || '';

function Board({ rows: all, showWave, labels }: { rows: OrgRow[]; showWave: boolean; labels: WaveInfo[] }) {
  const [n, setN] = useState(30);
  const rows = all.slice(0, n);
  const waveText = (r: OrgRow) => {
    const ordered = labels.filter((w) => r.waves.includes(w.id));
    const first = ordered[0] ? shortWave(ordered[0].label) : r.waves[0] ?? '';
    return ordered.length > 1 ? `${first} +${ordered.length - 1}` : first;
  };
  return (
    <div>
      <div className="hidden grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_9.5rem_minmax(0,1fr)] gap-4 border-b border-rule pb-2 text-sm text-muted md:grid">
        <span>Organization</span>
        <span>{showWave ? 'Wave, pitch' : 'Pitch'}</span>
        <span>Progress so far</span>
        <span>On the site</span>
      </div>
      <ul className="divide-y divide-rule border-b border-rule md:border-t-0">
        {rows.map((r) => {
          const more = r.people.length - 1;
          return (
            <li key={r.key} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 py-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,1.3fr)_minmax(0,1fr)] md:items-center">
              <div className="min-w-0">
                <a href={r.href} className="block truncate font-medium hover:underline hover:decoration-rule-2 hover:underline-offset-3">
                  {r.name}
                </a>
                <span className="flex min-w-0 text-sm text-muted">
                  <span className="truncate">{person(r)}</span>
                  {more > 0 && <span className="ml-1.5 shrink-0 text-faint">+{more} more</span>}
                </span>
              </div>
              <span className="col-start-1 min-w-0 text-sm md:col-start-auto">
                <span className="block truncate text-muted md:text-ink-2">{r.arms.join(', ')}</span>
                {showWave && <span className="block truncate text-xs text-muted">{waveText(r)}</span>}
              </span>
              <StagePath progress={progressOf(r.people)} className="col-span-2 md:col-span-1" />
              <span className={cx('col-span-2 text-sm text-muted md:col-span-1', !r.visits && 'max-md:hidden')}>
                {r.visits ? (
                  <>
                    {plural(r.visits, 'visit')}, {secs(r.engaged)}
                    {r.scanned ? ', scanned domain' : ''}
                    <span className="text-faint">, {ago(r.lastVisit)}</span>
                  </>
                ) : null}
              </span>
              {r.waiting && <WaitingLine w={r.waiting} className="col-span-2 mt-1 md:col-span-4" />}
            </li>
          );
        })}
      </ul>
      {all.length > n && (
        <Button className="mt-4" onClick={() => setN(n + 100)}>
          Show {Math.min(100, all.length - n)} more of {all.length - n}
        </Button>
      )}
    </div>
  );
}

/** "Waiting on us since Dec 9: Send the scan report": the who-part carries the color, one prefix only. */
export function WaitingLine({ w, className }: { w: Waiting; className?: string }) {
  const text = waitingText(w);
  const i = text.indexOf(':');
  const head = i > 0 ? text.slice(0, i) : text;
  const rest = i > 0 ? text.slice(i + 1) : '';
  return (
    <span className={cx('text-sm', className)}>
      <span className={cx(w.on === 'us' ? 'font-medium text-accent-2' : 'text-muted')}>{head}</span>
      {rest && <span className={cx(w.on === 'us' ? 'font-medium text-ink' : 'text-ink-2')}>:{rest}</span>}
    </span>
  );
}

/** Pitch comparison as raw counts with a dot per prospect, so small samples look small. */
function Arms({ rows, people, wave, active, labels }: { rows: ReturnType<typeof armRows>; people: Person[]; wave: string | null; active: string; labels: WaveInfo[] }) {
  const cold = rows.filter((r) => r.kind === 'cold');
  const partners = rows.filter((r) => r.kind === 'partner');
  const buyers = rows.filter((r) => r.kind === 'buyer');
  const total = cold.reduce((a, r) => a + r.sent, 0);
  return (
    <div>
      <h2 id="arms-h" className="font-medium">
        Pitches
      </h2>
      <p className="mt-0.5 mb-4 text-sm text-muted">
        {wave ? '' : 'All waves pooled. '}
        {total < 60 ? `Too few sends to call a winner (${total} cold). Read these as anecdotes.` : `${total} cold sends.`}
      </p>
      <div className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Dot legend">
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-paper-3 ring-1 ring-inset ring-rule-2" />Sent</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-ink-2/60" />Visited</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-ink" />Replied</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-accent" />Door or later</span>
      </div>
      <ArmList rows={cold} wave={wave} active={active} people={people} labels={labels} />
      <ArmGroup title="Partners" rows={partners} wave={wave} active={active} people={people} labels={labels} />
      <ArmGroup title="Buyer requests" rows={buyers} wave={wave} active={active} people={people} labels={labels} />
    </div>
  );
}

/** A non-cold bucket with its own totals, kept out of cold rates. */
function ArmGroup({ title, rows, wave, active, people, labels }: { title: string; rows: ReturnType<typeof armRows>; wave: string | null; active: string; people: Person[]; labels: WaveInfo[] }) {
  if (!rows.length) return null;
  const sum = (k: 'sent' | 'visited' | 'replied' | 'call') => rows.reduce((a, r) => a + r[k], 0);
  return (
    <>
      <h3 className="mt-6 text-sm font-medium">{title}</h3>
      <p className="mb-2 text-xs text-muted">
        {sum('sent')} sent, {sum('visited')} visited, {sum('replied')} replied{sum('call') ? `, ${sum('call')} call` : ''}. Not in cold counts.
      </p>
      <ArmList rows={rows} wave={wave} active={active} people={people} labels={labels} />
    </>
  );
}

function ArmList({ rows, wave, active, people, labels }: { rows: ReturnType<typeof armRows>; wave: string | null; active: string; people: Person[]; labels: WaveInfo[] }) {
  return (
    <ul className="flex flex-col gap-4">
      {rows.map((r) => (
        <li key={r.arm}>
          <a href={href('/outreach', { w: wave, arm: active === r.arm ? null : r.arm })} aria-current={active === r.arm ? 'true' : undefined} className={cx('group block rounded-[var(--radius-input)] -mx-2 px-2 py-1.5', active === r.arm ? 'bg-paper-2' : 'hover:bg-paper-2')}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="min-w-0 truncate font-medium">{r.arm}</span>
              <span className="num shrink-0 text-xs text-muted">
                {r.sent} sent{r.pending ? `, ${r.pending} planned` : ''}
              </span>
            </div>
            <Dots row={r} />
            <div className="mt-1 text-xs text-muted">
              {r.visited} visited, {r.replied} replied{r.door ? `, ${r.door} door` : ''}
              {r.call ? `, ${r.call} call` : ''}
            </div>
          </a>
          {!wave && <ArmByWave arm={r.arm} people={people} labels={labels} />}
        </li>
      ))}
    </ul>
  );
}

/** The same pitch split by wave, collapsed by default. */
function ArmByWave({ arm, people, labels }: { arm: string; people: Person[]; labels: WaveInfo[] }) {
  const split = labels
    .map((w) => {
      const ps = people.filter((p) => armOf(p) === arm && p.sends.some((s) => waveKey(s) === w.id) && p.stage >= 0);
      return { w, sent: ps.length, replied: ps.filter((p) => p.facts[3]).length, door: ps.filter((p) => p.facts[4]).length };
    })
    .filter((x) => x.sent > 0)
    .slice(0, 7);
  if (split.length < 2) return null;
  return (
    <details className="mt-0.5 text-xs">
      <summary className="cursor-pointer text-muted hover:text-ink">By wave</summary>
      <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 pl-3">
        {split.map((x) => (
          <div key={x.w.id} className="contents">
            <dt className="truncate text-muted">{x.w.label}</dt>
            <dd className="num text-right">
              {x.replied}/{x.sent} replied{x.door ? `, ${x.door} door` : ''}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** One dot per sent prospect, filled to the furthest stage group reached. */
function Dots({ row }: { row: ReturnType<typeof armRows>[number] }) {
  if (row.sent > 60) {
    const seg = (n: number, cls: string) => (n > 0 ? <span className={cls} style={{ flex: n }} /> : null);
    return (
      <div className="mt-1.5 flex h-2 gap-[2px] overflow-hidden rounded-full" aria-hidden>
        {seg(row.door, 'bg-accent')}
        {seg(row.replied - row.door, 'bg-ink')}
        {seg(row.visited - row.replied, 'bg-ink-2/60')}
        {seg(row.sent - Math.max(row.visited, row.replied), 'bg-paper-3')}
      </div>
    );
  }
  const dots = Array.from({ length: Math.min(row.sent, 60) }, (_, i) => (i < row.door ? 'door' : i < row.replied ? 'replied' : i < row.visited ? 'visited' : 'sent'));
  return (
    <div className="mt-1.5 flex flex-wrap gap-[3px]" aria-hidden>
      {dots.map((d, i) => (
        <span
          key={i}
          className={cx('size-2 rounded-full', d === 'door' ? 'bg-accent' : d === 'replied' ? 'bg-ink' : d === 'visited' ? 'bg-ink-2/60' : 'bg-paper-3 ring-1 ring-inset ring-rule-2')}
        />
      ))}
      {row.sent > 60 && <span className="text-xs text-faint">+{row.sent - 60}</span>}
    </div>
  );
}

/** Outreach totals across all waves for the Today rail. */
export function ArmSnapshot({ graph }: { graph: Graph }) {
  const people = [...graph.people.values()].filter((p) => isCold(p.sends[0]?.arm));
  const list = waves(people.flatMap((p) => p.sends));
  if (!list.length) return null;
  const sent = people.filter((p) => p.stage >= 0);
  const at = (i: number) => sent.filter((p) => p.facts[i]).length;
  return (
    <div>
      <h2 className="mb-2 font-medium">
        <a href={href('/outreach', {})} className="link">
          Outreach
        </a>
        <span className="ml-2 text-sm font-normal text-muted">{plural(list.length, 'wave')}</span>
      </h2>
      <dl className="grid grid-cols-[1fr_auto] gap-y-1">
        {[
          ['Sent', sent.length],
          ['Visited', at(1)],
          ['Replied', at(3)],
          ['Door 1 or 2', at(4)],
          ['Call booked', at(5)],
        ].map(([k, n]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className={cx('num text-right', n === 0 && 'text-muted')}>{n}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
