import { fixtureMode, postTask } from './api';
import { useSyncExternalStore } from 'react';
import type { Teammate } from './model';

/**
 * Prototype-only task state (done, dismissed, snoozed, assignee) kept in this browser.
 * The real version is shared server state: see "Task state" in docs/design/v0.5-ui.md.
 */
export type TaskState = { state?: 'done' | 'dismissed' | 'snoozed'; at?: number; until?: number; owner?: Teammate };
export type TaskPatch = {state?:TaskState['state']|null;until?:number|null;owner?:Teammate|null};
type Store = { error?: Error; tasks: Record<string, TaskState>; me: Teammate; last?: { id: string; label: string; at: number; prev: TaskPatch } };

const KEY = 'dossier.ui.v1';
let store: Store = load();
const subs = new Set<() => void>();

function load(): Store {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) { const saved=JSON.parse(raw) as Partial<Store>; return {tasks:{},me:saved.me??'Unassigned'}; }
  } catch {
    /* storage unavailable: memory only */
  }
  return { tasks: {}, me: 'Unassigned' };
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
function apply(id:string,patch:TaskPatch) {
  const task={...store.tasks[id]};
  for(const key of Object.keys(patch) as Array<keyof TaskPatch>) {
    if(patch[key]==null) delete task[key];
    else Object.assign(task,{[key]:patch[key]});
  }
  return {...store.tasks,[id]:task};
}
function previousFields(id:string,patch:TaskPatch):TaskPatch {
  return Object.fromEntries(Object.keys(patch).map(key=>[key,store.tasks[id]?.[key as keyof TaskPatch]??null]));
}
function persist(id:string,patch:TaskPatch,previous:TaskPatch) {
  if (fixtureMode!=='off') return;
  pending++;
  queue=queue.then(()=>postTask(id,patch)).catch((err)=>{
    save({...store,tasks:apply(id,previous),error:err instanceof Error?err:new Error(String(err))});
  }).finally(()=>{pending--;});
}
export function setTask(id:string,change:TaskState|null,label?:string) {
  const patch:TaskPatch=change===null?{state:null,until:null}:Object.fromEntries(Object.entries(change).filter(([k])=>k!=='at').map(([k,v])=>[k,v??null]));
  // A state transition owns its snooze boundary, assignment owns only the assignee.
  if(Object.hasOwn(patch,'state')&&!Object.hasOwn(patch,'until')) patch.until=null;
  const prev=previousFields(id,patch);
  persist(id,patch,prev);
  save({...store,error:undefined,tasks:apply(id,patch),last:label?{id,label,at:Date.now(),prev}:store.last});
}
export function undoLast() {
  const l=store.last;
  if(!l)return;
  persist(l.id,l.prev,previousFields(l.id,l.prev));
  save({...store,error:undefined,tasks:apply(l.id,l.prev),last:undefined});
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
