import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { inTransaction } from '../db.js';
import type { Site } from '../sites.js';
import { getConfig } from '../config.js';
import { siteConfig } from '../sites.js';
import { HttpError } from '../http.js';
import { outreachModel } from '../outreach/model.js';
import { campaigns, isColdSend, prospects, sendAnalytics } from '../outreach/views.js';
import { inboxList } from '../admin/inbox.js';
import { type ReportOpts } from '../analytics/report.js';
import { ACT_NOW, TEAM, buildGraph, deriveTasks, type Task, type Teammate } from './model.js';
import type { TaskInput } from './model.js';
import { taskAnalytics } from './task-analytics.js';
import { DashboardCache, dashboardEpoch } from './cache.js';

const cache = new DashboardCache<Awaited<ReturnType<typeof compute>>>();
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,20);
export type TaskState = { state: 'done' | 'dismissed' | 'snoozed' | null; until: string | null; owner: Teammate | null; updated_by: string; updated_at: string };
type StateRow = TaskState & { task_id: string; task: Task };

/** Exclude generated timestamps: an identical observation must keep its id on every recompute. */
export function evidenceId(task: Task): string {
  const subject=task.kind==='send_due'||task.kind==='org_cluster'?task.whoHref:task.kind==='came_back'?task.draft?.to??task.whoHref:task.id;
  return `${task.id.split(':')[0]}:${digest([subject, task.kind, task.whoHref, task.context, task.headline, task.evidence, task.due,
    task.group === 'site' ? null : task.at])}`;
}

async function compute(db: Db, site: Site, now: number) {
  const config = siteConfig(getConfig(), site);
  const opts: ReportOpts = { siteId: site.id, site, config, range:'30d', host:null, includeBots:false, includeStaff:false, now:new Date(now) };
  const [model,messages,analytics] = await Promise.all([outreachModel(db,site,now),inboxList(db, site.id, {limit:1000}),taskAnalytics(db,opts)]);
  const signals = sendAnalytics(model);
  const pr = prospects(model,{from:now-3650*86_400_000,to:now+60_000}).prospects;
  const input = { graph:buildGraph(model.sends,signals,pr), sends:model.sends, signals, prospects:pr, inbox:messages.items,
    campaigns:campaigns(model,{from:now-3650*86_400_000,to:now+60_000}), content:analytics.content, overview:analytics.overview, quality:analytics.quality,
    siteHosts:site.hosts, timezone:site.settings.timezone, ref:now, isCold:(arm:string|null|undefined)=>isColdSend(model,{arm}) } as unknown as TaskInput;
  const result = deriveTasks(input);
  result.tasks = result.tasks.map((t) => ({...t, id:evidenceId(t), owner:(site.settings.task_owners?.[t.kind] ?? site.settings.task_owners?.[t.group] ?? t.owner) as Teammate}));
  return { ...result, generated:new Date(now).toISOString(), partial:[...(messages.next ? ['inbox (first 1000 items)'] : []),...(analytics.truncated ? ['analytics (row limit reached)'] : [])], graph:input.graph };
}

async function baseTasks(db: Db, site: Site, now: number) {
  return cache.get(db, JSON.stringify([site.id, dashboardEpoch(db), site.settings]), ()=>compute(db,site,now),now);
}
export function invalidateTasks(db: Db) { cache.clear(db); }

export async function listTasks(db: Db, site: Site, now = Date.now()) {
  const result = await baseTasks(db,site,now);
  const {rows} = await db.query<StateRow>(`SELECT task_id,state,until,owner,updated_by,updated_at,task FROM task_state
    WHERE site_id=$1 AND (task_id=ANY($2::text[]) OR updated_at>$3::timestamptz) ORDER BY updated_at DESC LIMIT 5000`,
    [site.id,result.tasks.map((t)=>t.id),new Date(now-2*86_400_000).toISOString()]);
  const states = new Map(rows.map((s)=>[s.task_id,{...s, updated_at:new Date(s.updated_at).toISOString(),until:s.until?new Date(s.until).toISOString():null}]));
  const tasks = [...result.tasks];
  const present = new Set(tasks.map((t)=>t.id));
  for (const s of rows) if (s.state && !present.has(s.task_id) && s.task) tasks.push(s.task);
  const joined = tasks.map((t)=>({ ...t, owner:states.get(t.id)?.owner ?? t.owner, state:states.get(t.id) ?? null }));
  const open = joined.filter((t)=>!t.state?.state || (t.state.state==='snoozed' && Date.parse(t.state.until ?? '')<=now));
  return { generated:result.generated, timezone:site.settings.timezone ?? 'UTC', tasks:joined, upcoming:result.upcoming, partial:result.partial,
    counts:{all:open.length,act_now:open.filter((t)=>t.value>=ACT_NOW).length,
      outreach:open.filter((t)=>t.group==='outreach').length,inbox:open.filter((t)=>t.group==='inbox').length,site:open.filter((t)=>t.group==='site').length,
      by_owner:Object.fromEntries(TEAM.map((o)=>[o,open.filter((t)=>t.owner===o).length]))} };
}

export async function updateTask(db: Db, site: Site, body: Record<string,unknown>, actor: string) {
  if (typeof body.id!=='string' || body.id.length>200) throw new HttpError(400,'invalid task id');
  const id = body.id;
  const has = (key:string)=>Object.hasOwn(body,key);
  if (has('state') && body.state!==null && !['done','dismissed','snoozed'].includes(String(body.state))) throw new HttpError(400,'invalid state');
  if (has('owner') && body.owner!==null && !TEAM.includes(body.owner as Teammate)) throw new HttpError(400,'invalid owner');
  if (!has('state')&&!has('owner')&&!has('until')) throw new HttpError(400,'empty patch');
  const until = body.until == null ? null : new Date(typeof body.until==='number'?body.until:String(body.until));
  if (until && !Number.isFinite(until.getTime())) throw new HttpError(400,'invalid until');
  if (body.state==='snoozed' && (!until || until.getTime()<=Date.now())) throw new HttpError(400,'snooze must end in the future');
  const result = await baseTasks(db,site,Date.now());
  let task = result.tasks.find((t)=>t.id===id);
  if (!task) {
    task = (await db.query<{task:Task}>(`SELECT task FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,id])).rows[0]?.task;
  }
  if (!task) throw new HttpError(404,'unknown task');
  return inTransaction(db,async (tx)=>{
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))`,[`dossier-task|${site.id}|${id}`]);
    const previous = (await tx.query<StateRow>(`SELECT * FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,id])).rows[0] ?? null;
    const nextState=has('state')?body.state:previous?.state;
    const nextUntil=has('until')||has('state')?until:previous?.until;
    if(nextState==='snoozed'&&!nextUntil) throw new HttpError(400,'snooze needs until');
    const {rows} = await tx.query<StateRow>(`INSERT INTO task_state(site_id,task_id,state,until,owner,updated_by,updated_at,task)
      VALUES($1,$2,$3,$4::timestamptz,$5,$6,NOW(),$7::jsonb)
      ON CONFLICT(site_id,task_id) DO UPDATE SET
      state=CASE WHEN $8::boolean THEN EXCLUDED.state ELSE task_state.state END,
      until=CASE WHEN $9::boolean OR $8::boolean THEN EXCLUDED.until ELSE task_state.until END,
      owner=CASE WHEN $10::boolean THEN EXCLUDED.owner ELSE task_state.owner END,
      updated_by=EXCLUDED.updated_by,updated_at=NOW(),task=EXCLUDED.task RETURNING *`,
      [site.id,id,body.state??null,until?.toISOString()??null,body.owner??null,actor,JSON.stringify(task),has('state'),has('until'),has('owner')]);
    return {ok:true,task_id:id,previous,state:rows[0]};
  });
}
