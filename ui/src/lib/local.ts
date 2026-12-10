import { fixtureMode, postTask } from './api';
import { useSyncExternalStore } from 'react';
import type { Teammate } from './model';

/**
 * Prototype-only task state (done, dismissed, snoozed, assignee) kept in this browser.
 * The real version is shared server state: see "Task state" in docs/design/v0.5-ui.md.
 */
export type TaskState = { state?: 'done' | 'dismissed' | 'snoozed'; at?: number; until?: number; owner?: Teammate };
type Store = { error?: Error; tasks: Record<string, TaskState>; me: Teammate; last?: { id: string; label: string; at: number; prev: TaskState | undefined } };

const KEY = 'dossier.ui.v1';
let store: Store = load();
const subs = new Set<() => void>();

function load(): Store {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) { const saved=JSON.parse(raw) as Partial<Store>; return {tasks:{},me:saved.me??'Trevor'}; }
  } catch {
    /* storage unavailable: memory only */
  }
  return { tasks: {}, me: 'Trevor' };
}

function save(next: Store) {
  store = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(fixtureMode === 'off' ? {me:next.me} : next));
  } catch {
    /* memory only */
  }
  for (const f of subs) f();
}

export function useLocal(): Store {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => store,
  );
}

let pending = 0;
let queue=Promise.resolve();
export function hydrateTaskStates(tasks:Record<string,TaskState>) {
  if (pending) return;
  save({...store,tasks,error:undefined});
}
function persist(id:string,next:TaskState|null,previous:TaskState|undefined) {
  if (fixtureMode!=='off') return;
  pending++;
  queue=queue.then(()=>postTask(id,next)).catch((err)=>{
    const tasks={...store.tasks};
    if (previous) tasks[id]=previous;else delete tasks[id];
    save({...store,tasks,error:err instanceof Error?err:new Error(String(err))});
  }).finally(()=>{pending--;});
}
export function setTask(id: string, patch: TaskState | null, label?: string) {
  const tasks = { ...store.tasks };
  const prev = tasks[id];
  if (patch === null) delete tasks[id];
  else tasks[id] = { ...tasks[id], ...patch };
  persist(id,patch===null?null:tasks[id]!,prev);
  save({ ...store, error:undefined, tasks, last: label ? { id, label, at: Date.now(), prev } : store.last });
}

export function undoLast() {
  const l = store.last;
  if (!l) return;
  const tasks = { ...store.tasks };
  if (l.prev) tasks[l.id] = l.prev;
  else delete tasks[l.id];
  persist(l.id,l.prev??null,store.tasks[l.id]);
  save({ ...store, error:undefined, tasks, last: undefined });
}

export function clearLast() {
  if (store.last) save({ ...store, last: undefined });
}

export function setMe(me: Teammate) {
  save({ ...store, me });
}

export function isHidden(s: TaskState | undefined, ref = Date.now()): boolean {
  if (!s?.state) return false;
  if (s.state === 'snoozed') return (s.until ?? 0) > ref;
  return true;
}
