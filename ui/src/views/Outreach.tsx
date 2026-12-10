import { useMemo, useState } from 'react';
import { Button, Empty, ErrorNote, ListSkeleton, PageHead, Segmented, StageTrack, cx } from '../components/ui';
import { useGraph } from '../lib/data';
import { ago, day, plural, secs } from '../lib/format';
import { armRows, isCold, STAGES, waveKey, waves, type Graph, type Person } from '../lib/model';
import { href, patchQuery, useRoute } from '../lib/route';

type StageFilter = 'all' | 'moving' | 'replied' | 'quiet' | 'planned' | 'out';

function peopleInWave(graph: Graph, wave: string): Person[] {
  return [...graph.people.values()].filter((p) => p.sends.some((s) => waveKey(s) === wave));
}

export function Outreach() {
  const { graph, sends, loading, error, refetch } = useGraph();
  const route = useRoute();
  const all = useMemo(() => waves(sends), [sends]);
  const wave = route.query.get('w') ?? all[0]?.id ?? '';
  const arm = route.query.get('arm') ?? '';
  const sf = (route.query.get('s') as StageFilter) || 'all';
  const people = useMemo(() => (graph ? peopleInWave(graph, wave).sort((a, b) => b.heat - a.heat) : []), [graph, wave]);
  const arms = useMemo(() => armRows(people), [people]);
  const inArm = arm ? people.filter((p) => (p.sends[0]?.arm ?? p.sends[0]?.campaign ?? 'No arm') === arm) : people;
  const filtered = inArm.filter((p) => {
    switch (sf) {
      case 'moving':
        return p.status === 'active' && p.stage >= 1 && p.stage < 3;
      case 'replied':
        return p.stage >= 3;
      case 'quiet':
        return p.status === 'active' && p.stage === 0;
      case 'planned':
        return p.status === 'planned';
      case 'out':
        return p.status === 'out';
      default:
        return true;
    }
  });
  const c = (f: (p: Person) => boolean) => inArm.filter(f).length;

  if (error) return <ErrorNote error={error} retry={refetch} />;
  const label = all.find((w) => w.id === wave)?.label ?? 'Outreach';

  return (
    <div>
      <PageHead
        title={label}
        sub={loading ? ' ' : `${plural(people.length, 'prospect')}${arm ? `, ${arm}` : ''}`}
        right={
          all.length > 1 ? (
            <label className="flex items-center gap-2 text-sm">
              <span className="text-muted">Wave</span>
              <select
                value={wave}
                onChange={(e) => patchQuery({ w: e.target.value, arm: null }, false)}
                className="h-9 max-w-[16rem] rounded-[var(--radius-input)] border border-rule-2 bg-cotton px-2 text-sm"
              >
                {all.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.label} ({w.count})
                  </option>
                ))}
              </select>
            </label>
          ) : null
        }
      />

      {loading || !graph ? (
        <ListSkeleton rows={6} />
      ) : people.length === 0 ? (
        <Empty title="No sends in this wave yet.">Import a manifest or let the Attio sync run.</Empty>
      ) : (
        <div className="grid gap-x-12 gap-y-10 xl:grid-cols-[minmax(0,1fr)_340px]">
          <section aria-labelledby="board-h" className="min-w-0">
            <h2 id="board-h" className="sr-only">
              Prospects, hottest first
            </h2>
            <Funnel people={inArm} />
            <div className="mt-6 mb-3 flex flex-wrap items-center justify-between gap-3">
              <Segmented<StageFilter>
                label="Filter by stage"
                value={sf}
                onChange={(v) => patchQuery({ s: v === 'all' ? null : v })}
                options={[
                  { value: 'all', label: 'All', count: inArm.length },
                  { value: 'moving', label: 'Visited, no reply', count: c((p) => p.status === 'active' && p.stage >= 1 && p.stage < 3) },
                  { value: 'replied', label: 'Replied', count: c((p) => p.stage >= 3) },
                  { value: 'quiet', label: 'No response', count: c((p) => p.status === 'active' && p.stage === 0) },
                  { value: 'planned', label: 'Not sent', count: c((p) => p.status === 'planned') },
                  { value: 'out', label: 'Out', count: c((p) => p.status === 'out') },
                ]}
              />
              {arm && (
                <a href={href('/outreach', { w: wave })} className="link text-sm text-muted">
                  Clear pitch filter
                </a>
              )}
            </div>
            {filtered.length === 0 ? <Empty title="Nobody at this stage." /> : <Board people={filtered} />}
          </section>
          <aside aria-labelledby="arms-h" className="min-w-0">
            <Arms rows={arms} wave={wave} active={arm} />
          </aside>
        </div>
      )}
    </div>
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
            <div className={cx('num text-xl leading-none', n === 0 && 'text-muted')}>{n}</div>
            <div className="mt-1 text-sm text-muted">{s}</div>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-sm text-muted">
        Cold outreach only.{planned ? ` ${planned} more drafted, not sent.` : ''} Visits count from the send on.
      </p>
    </div>
  );
}

function Board({ people: all }: { people: Person[] }) {
  const [n, setN] = useState(30);
  const people = all.slice(0, n);
  return (
    <div>
      <div className="hidden grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_9.5rem_minmax(0,1fr)] gap-4 border-b border-rule pb-2 text-sm text-muted md:grid">
        <span>Organization</span>
        <span>Pitch</span>
        <span>Stage</span>
        <span>On the site</span>
      </div>
      <ul className="divide-y divide-rule border-b border-rule md:border-t-0">
        {people.map((p) => {
          const s = p.sends[0];
          const sig = p.signal;
          const visits = Math.max(sig?.visits ?? 0, p.prospect?.visits ?? 0);
          const stageLabel = p.status === 'out' ? p.outReason : p.stage < 0 ? `Planned ${day(s?.planned_at)}` : (s?.stage && p.stage >= 3 ? s.stage : STAGES[p.stage]);
          return (
            <li key={p.key} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 py-3 md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_9.5rem_minmax(0,1fr)] md:items-center">
              <div className="min-w-0">
                <a href={p.orgKey ? `#/org/${encodeURIComponent(p.orgKey)}` : `#/person/${encodeURIComponent(p.key)}`} className="block truncate font-medium hover:underline hover:decoration-rule-2 hover:underline-offset-3">
                  {p.org ?? p.name ?? p.email}
                </a>
                <span className="block truncate text-sm text-muted">{[p.name, p.title].filter(Boolean).join(', ') || p.email}</span>
              </div>
              <span className="col-start-1 truncate text-sm text-muted md:col-start-auto md:text-ink-2">{s?.arm ?? s?.campaign ?? 'No arm'}</span>
              <div className="col-start-2 row-span-2 row-start-1 flex flex-col items-end gap-1.5 md:col-start-auto md:row-span-1 md:row-start-auto md:items-start">
                <StageTrack stage={p.stage} facts={p.facts} out={p.status === 'out'} compact />
                <span className={cx('text-sm', p.stage >= 4 ? 'font-medium text-accent-2' : p.status === 'out' ? 'text-faint' : 'text-ink-2')}>{stageLabel}</span>
              </div>
              <span className={cx('col-span-2 text-sm text-muted md:col-span-1', !visits && p.stage < 3 && 'max-md:hidden')}>
                {visits ? (
                  <>
                    {plural(visits, 'visit')}, {secs(Math.max(sig?.engaged_seconds ?? 0, p.prospect?.engaged ?? 0))}
                    {sig?.scanned_own_domain ? ', scanned domain' : ''}
                    <span className="text-faint">, {ago(sig?.last_visit ?? p.prospect?.last)}</span>
                  </>
                ) : p.stage >= 3 ? (
                  <span>Replied, no tracked visit</span>
                ) : (
                  <span className="text-faint">None</span>
                )}
              </span>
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

/** Pitch comparison as raw counts with a dot per prospect, so small samples look small. */
function Arms({ rows, wave, active }: { rows: ReturnType<typeof armRows>; wave: string; active: string }) {
  const cold = rows.filter((r) => r.cold);
  const other = rows.filter((r) => !r.cold);
  const total = cold.reduce((a, r) => a + r.sent, 0);
  return (
    <div>
      <h2 id="arms-h" className="font-medium">
        Pitches
      </h2>
      <p className="mt-0.5 mb-4 text-sm text-muted">{total < 60 ? `Too few sends to call a winner (${total} cold). Read these as anecdotes.` : `${total} cold sends.`}</p>
      <div className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Dot legend">
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-paper-3 ring-1 ring-inset ring-rule-2" />Sent</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-ink-2/60" />Visited</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-ink" />Replied</span>
        <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-accent" />Door or later</span>
      </div>
      <ArmList rows={cold} wave={wave} active={active} />
      {other.length > 0 && (
        <>
          <h3 className="mt-6 mb-2 text-sm font-medium text-muted">Not cold outreach</h3>
          <ArmList rows={other} wave={wave} active={active} />
        </>
      )}
    </div>
  );
}

function ArmList({ rows, wave, active }: { rows: ReturnType<typeof armRows>; wave: string; active: string }) {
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
        </li>
      ))}
    </ul>
  );
}

/** One dot per sent prospect, filled to the furthest stage group reached. */
function Dots({ row }: { row: ReturnType<typeof armRows>[number] }) {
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

/** Compact wave progress for the Today rail. */
export function ArmSnapshot({ graph }: { graph: Graph }) {
  const sends = [...graph.people.values()].flatMap((p) => p.sends);
  const w = waves(sends)[0];
  if (!w) return null;
  const people = peopleInWave(graph, w.id).filter((p) => isCold(p.sends[0]?.arm));
  const sent = people.filter((p) => p.stage >= 0);
  const at = (i: number) => sent.filter((p) => p.facts[i]).length;
  return (
    <div>
      <h2 className="mb-2 font-medium">
        <a href={href('/outreach', { w: w.id })} className="link">
          {w.label}
        </a>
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
