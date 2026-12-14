import { dataVersion } from '../data-version.js';
import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { inTransaction } from '../db.js';
import { moduleOn, type Site } from '../sites.js';
import { getConfig } from '../config.js';
import { siteConfig } from '../sites.js';
import { HttpError } from '../http.js';
import { outreachModel } from '../outreach/model.js';
import { campaigns, isColdSend, prospects, sendAnalytics } from '../outreach/views.js';
import { inboxList } from '../admin/inbox.js';
import { type ReportOpts } from '../analytics/report.js';
import { ACT_NOW, buildGraph, deriveTasks, type Task, type Teammate } from './model.js';
import type { TaskInput } from './model.js';
import { taskAnalytics } from './task-analytics.js';
import { DashboardCache, dashboardEpoch } from './cache.js';

const cache = new DashboardCache<Awaited<ReturnType<typeof compute>>>();
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,20);
export type TaskState = { state: 'done' | 'dismissed' | 'snoozed' | null; until: string | null; owner: Teammate | null; updated_by: string; updated_at: string };
type StateRow = TaskState & { task_id: string; task: Task };

/** Identity contains source keys and coarse observation buckets, never display copy. */
export function evidenceId(task: Task): string {
  return `${task.kind}:${digest([task.kind,task.identity??[task.id]])}`;
}
export function handledSnapshot(task:Task) {
  return {id:task.id,kind:task.kind,group:task.group,at:task.at,
    who:task.who.includes('@')?'Website visitor':task.who,headline:task.kind==='inbox'?'Website message':task.headline,
    owner:task.owner};
}
export const teamFor=(site:Site)=>[...new Set(['Unassigned',...(site.settings.team_members??'').split(',').map(x=>x.trim()).filter(Boolean),...Object.values(site.settings.task_owners??{})])];

async function compute(db: Db, site: Site, now: number) {
  const config = siteConfig(getConfig(), site);
  const opts: ReportOpts = { siteId: site.id, site, config, range:'30d', host:null, includeBots:false, includeStaff:false, now:new Date(now) };
  // The outreach model is empty when outreach is off; the inbox is not read when it is off.
  const noInbox = { items: [], next: null } as Pick<Awaited<ReturnType<typeof inboxList>>, 'items' | 'next'>;
  const [model,messages,analytics] = await Promise.all([outreachModel(db,site,now),moduleOn(site,'inbox') ? inboxList(db, site.id, {limit:1000}) : noInbox,taskAnalytics(db,opts)]);
  const signals = sendAnalytics(model);
  const pr = prospects(model,{from:now-3650*86_400_000,to:now+60_000}).prospects;
  const input = { graph:buildGraph(model.sends,signals,pr), sends:model.sends, signals, prospects:pr, inbox:messages.items,
    campaigns:campaigns(model,{from:now-3650*86_400_000,to:now+60_000}), content:analytics.content, overview:analytics.overview, quality:analytics.quality,
    siteHosts:site.hosts, siteName:site.name, pageGroups:site.settings.page_groups, timezone:site.settings.timezone, waitBusinessDays:site.settings.outreach_wait_business_days, ref:now, isCold:(arm:string|null|undefined)=>isColdSend(model,{arm}),
    teammateFor:(email:string|null)=>teammateFor(site,email), inboxSigner:site.settings.task_owners?.inbox ?? null } as unknown as TaskInput;
  const result = deriveTasks(input);
  result.tasks = result.tasks.map((t) => ({...t, id:evidenceId(t), owner:(site.settings.task_owners?.[t.kind] ?? site.settings.task_owners?.[t.group] ?? 'Unassigned') as Teammate}));
  return { ...result, generated:new Date(now).toISOString(), partial:[...(messages.next ? ['inbox (first 1000 items)'] : []),...(analytics.truncated ? ['analytics (row limit reached)'] : [])], graph:input.graph, records:model.records, personPids:Object.fromEntries([...model.book.byEmail].map(([email,p])=>[email,p.pid])) };
}

async function baseTasks(db: Db, site: Site, now: number) {
  return cache.get(db, JSON.stringify([site.id, await dataVersion(db,site.id),dashboardEpoch(db), site.settings]), ()=>compute(db,site,now),now);
}
/**
 * The teammate a signed-in email belongs to: an explicit `team_emails` entry, else the teammate
 * whose name the email's local part starts with (alex@ → Alex), else the only teammate whose
 * initial it starts with (ajones@ → Alex). Null when nothing matches unambiguously.
 */
export function teammateFor(site: Site, email: string | null): string | null {
  if (!email) return null;
  const e = email.toLowerCase();
  const named = site.settings.team_emails?.[e];
  if (named) return named;
  const team = teamFor(site).filter((m) => m !== 'Unassigned');
  const local = e.slice(0, e.indexOf('@')).replace(/[^a-z]/g, '');
  if (!local) return null;
  const byName = team.filter((m) => local.startsWith(m.toLowerCase().replace(/[^a-z]/g, '')));
  if (byName.length === 1) return byName[0] ?? null;
  const byInitial = team.filter((m) => m[0]?.toLowerCase() === local[0]);
  return byInitial.length === 1 ? (byInitial[0] ?? null) : null;
}

export function invalidateTasks(db: Db) { cache.clear(db); }

export async function listTasks(db: Db, site: Site, now = Date.now()) {
  const result = await baseTasks(db,site,now);
  // Upgrade pre-identity snapshots before stripping their old private payloads. Ambiguous matches
  // remain handled under the legacy id rather than assigning an action to the wrong person.
  const legacy=(await db.query<StateRow>(`SELECT * FROM task_state WHERE site_id=$1 AND task ? 'draft' LIMIT 5000`,[site.id])).rows;
  for(const row of legacy) {
    const candidates=result.tasks.filter(t=>{
      const old=row.task;
      if(t.kind!==old.kind)return false;
      if(t.kind==='inbox')return t.links[0]?.href===old.links?.[0]?.href;
      if(old.draft?.to&&t.draft?.to!==old.draft.to)return false;
      if(!old.draft?.to&&t.whoHref!==old.whoHref)return false;
      if(t.kind==='reply')return t.headline===old.headline;
      if(t.kind==='came_back'||t.kind==='scan')return t.at===old.at;
      if(t.kind==='site_fix')return t.context===old.context||t.who==='Page speed'&&old.who==='Page speed';
      return true;
    });
    const id=candidates.length===1?candidates[0]!.id:row.task_id;
    await db.query(`UPDATE task_state SET task_id=$3,task=$4::jsonb WHERE site_id=$1 AND task_id=$2 AND NOT EXISTS(SELECT 1 FROM task_state WHERE site_id=$1 AND task_id=$3 AND task_id<>$2)`,[site.id,row.task_id,id,JSON.stringify(handledSnapshot({...row.task,id}))]);
    if(id!==row.task_id)await db.query(`DELETE FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,row.task_id]);
  }
  await db.query(`UPDATE task_state SET last_seen_at=$3::timestamptz WHERE site_id=$1 AND task_id=ANY($2::text[])`,[site.id,result.tasks.map(t=>t.id),new Date(now).toISOString()]);
  await db.query(`DELETE FROM task_state WHERE site_id=$1 AND task_id IN(SELECT task_id FROM task_state WHERE site_id=$1 AND last_seen_at<$2::timestamptz LIMIT 1000)`,[site.id,new Date(now-30*86_400_000).toISOString()]);
  const {rows} = await db.query<StateRow>(`SELECT task_id,state,until,owner,updated_by,updated_at,task FROM task_state
    WHERE site_id=$1 AND (task_id=ANY($2::text[]) OR updated_at>$3::timestamptz) ORDER BY updated_at DESC LIMIT 5000`,
    [site.id,result.tasks.map((t)=>t.id),new Date(now-2*86_400_000).toISOString()]);
  const states = new Map(rows.map((s)=>[s.task_id,{...s, updated_at:new Date(s.updated_at).toISOString(),until:s.until?new Date(s.until).toISOString():null}]));
  const tasks = [...result.tasks];
  const present = new Set(tasks.map((t)=>t.id));
  for (const s of rows) if ((s.state==='done'||s.state==='dismissed') && !present.has(s.task_id) && s.task) tasks.push(Object.assign({value:0,due:null,whoHref:null,context:null,evidence:[],next:'',draft:null,crm:null,links:[]},s.task));
  const joined = tasks.map((t)=>({ ...t, owner:states.get(t.id)?.owner ?? t.owner, state:states.get(t.id) ?? null }));
  const open = joined.filter((t)=>!t.state?.state || (t.state.state==='snoozed' && Date.parse(t.state.until ?? '')<=now));
  return { generated:result.generated, timezone:site.settings.timezone ?? 'UTC', tasks:joined, upcoming:result.upcoming, partial:result.partial,
    counts:{all:open.length,act_now:open.filter((t)=>t.value>=ACT_NOW).length,
      outreach:open.filter((t)=>t.group==='outreach').length,inbox:open.filter((t)=>t.group==='inbox').length,site:open.filter((t)=>t.group==='site').length,
      by_owner:Object.fromEntries(teamFor(site).map((o)=>[o,open.filter((t)=>t.owner===o).length]))} };
}

export async function updateTask(db: Db, site: Site, body: Record<string,unknown>, actor: string) {
  if (typeof body.id!=='string' || body.id.length>200) throw new HttpError(400,'invalid task id');
  const id = body.id;
  const has = (key:string)=>Object.hasOwn(body,key);
  if (has('state') && body.state!==null && !['done','dismissed','snoozed'].includes(String(body.state))) throw new HttpError(400,'invalid state');
  if (has('owner') && body.owner!==null && (typeof body.owner!=='string'||body.owner.length>80||!teamFor(site).includes(body.owner))) throw new HttpError(400,'invalid owner');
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
  const people=new Set((task.sourcePeople??[]).map(key=>result.personPids[key]).filter(Boolean));
  const sids=[...new Set([...(task.sourceSids??[]),...result.records.filter(r=>r.pid&&people.has(r.pid)&&r.sid).map(r=>r.sid!)])];
  const sourceVids=(await db.query<{vid:string}>(`SELECT DISTINCT vid FROM sessions WHERE site_id=$1 AND sid=ANY($2::text[]) LIMIT 5000`,[site.id,sids])).rows.map(r=>r.vid);
  const sourceMessages=task.sourceMessage?(await db.query<{id:string;visitor_id:string|null}>(`SELECT id,visitor_id FROM messages WHERE site_id=$1 AND (id=$2 OR thread=$3) LIMIT 1000`,[site.id,task.sourceMessage.startsWith('m:')?task.sourceMessage.slice(2):null,task.sourceMessage.startsWith('t:')?task.sourceMessage.slice(2):null])).rows:[];
  sourceVids.push(...sourceMessages.map(r=>r.visitor_id).filter((v):v is string=>!!v));
  return inTransaction(db,async (tx)=>{
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))`,[`dossier-task|${site.id}|${id}`]);
    const previous = (await tx.query<StateRow>(`SELECT * FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,id])).rows[0] ?? null;
    const nextState=has('state')?body.state:previous?.state;
    const nextUntil=has('until')||has('state')?until:previous?.until;
    if(nextState==='snoozed'&&!nextUntil) throw new HttpError(400,'snooze needs until');
    const {rows} = await tx.query<StateRow>(`INSERT INTO task_state(site_id,task_id,state,until,owner,updated_by,updated_at,task,source_vids,source_messages)
      VALUES($1,$2,$3,$4::timestamptz,$5,$6,NOW(),$7::jsonb,$11::text[],$12::text[])
      ON CONFLICT(site_id,task_id) DO UPDATE SET
      state=CASE WHEN $8::boolean THEN EXCLUDED.state ELSE task_state.state END,
      until=CASE WHEN $9::boolean OR $8::boolean THEN EXCLUDED.until ELSE task_state.until END,
      owner=CASE WHEN $10::boolean THEN EXCLUDED.owner ELSE task_state.owner END,
      updated_by=EXCLUDED.updated_by,updated_at=NOW(),task=EXCLUDED.task,source_vids=CASE WHEN cardinality(EXCLUDED.source_vids)>0 THEN EXCLUDED.source_vids ELSE task_state.source_vids END,source_messages=CASE WHEN cardinality(EXCLUDED.source_messages)>0 THEN EXCLUDED.source_messages ELSE task_state.source_messages END RETURNING *`,
      [site.id,id,body.state??null,until?.toISOString()??null,body.owner??null,actor,JSON.stringify(handledSnapshot(task)),has('state'),has('until'),has('owner'),sourceVids,sourceMessages.map(r=>r.id)]);
    return {ok:true,task_id:id,previous,state:rows[0]};
  });
}
