import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { outreachModel } from '../outreach/model.js';
import { isColdSend, prospectDetail, prospects, sendAnalytics } from '../outreach/views.js';
import { buildGraph, waveKey, type Graph } from './model.js';
import { inboxList } from '../admin/inbox.js';
import { listTasks } from './tasks.js';

const jsonGraph=(graph:Graph)=>({people:[...graph.people.values()],orgs:[...graph.orgs.values()]});
export async function graphReport(db:Db,site:Site) {
  const m=await outreachModel(db,site);
  const signals=sendAnalytics(m);
  const pr=prospects(m,{from:m.generated-3650*86_400_000,to:m.generated+60_000}).prospects;
  return {...jsonGraph(buildGraph(m.sends,signals,pr)),sends:m.sends,signals,prospects:pr,team:[...new Set(['Unassigned',...(site.settings.team_members??'').split(',').map(x=>x.trim()).filter(Boolean),...Object.values(site.settings.task_owners??{})])],site_name:site.name,non_cold_arms:[...m.nonColdArms],timezone:site.settings.timezone??'UTC'};
}
export async function wavesReport(db:Db,site:Site) {
  const m=await outreachModel(db,site);
  const signals=sendAnalytics(m);
  const keys=[...new Set(m.sends.map(waveKey))];
  return {sends:m.sends,waves:keys.map((key)=>{
    const graph=buildGraph(m.sends.filter((s)=>waveKey(s)===key),signals,[]);
    const people=[...graph.people.values()];
    const cold=people.filter((p)=>isColdSend(m,p.sends[0]!));
    const other=people.filter((p)=>!isColdSend(m,p.sends[0]!));
    const counts=(ps:typeof people)=>({people:ps.length,pending:ps.filter((p)=>p.stage<0).length,
      facts:['sent','visited','engaged','replied','door','call','won'].map((stage,i)=>({stage,count:ps.filter((p)=>p.facts[i]).length}))});
    return {key,sends:m.sends.filter(s=>waveKey(s)===key),cold:counts(cold),non_cold:counts(other)};
  })};
}
export async function orgReport(db:Db,site:Site,key:string) {
  const m=await outreachModel(db,site);
  const graph=await graphReport(db,site);
  const org=graph.orgs.find((o)=>o.key===key);
  if(!org) return null;
  const emails=new Set(org.people.map((p)=>p.email?.toLowerCase()).filter(Boolean));
  const domains=new Set([...emails].map((e)=>e!.split('@')[1]));
  // Public mailbox domains cannot establish an organization.
  for (const d of ['gmail.com','outlook.com','hotmail.com','yahoo.com','icloud.com','aol.com','live.com','proton.me','protonmail.com']) domains.delete(d);
  const inbox=await inboxList(db,site.id,{limit:1000});
  const tasks=await listTasks(db,site);
  return {org,people:org.people,sends:org.people.flatMap((p)=>p.sends),
    visits:org.people.flatMap((p)=>p.prospect?prospectDetail(m,p.prospect.pid)?.visits??[]:[]),
    inbox:inbox.items.filter((i)=>i.email&&(emails.has(i.email.toLowerCase())||domains.has(i.email.toLowerCase().split('@')[1]))),
    tasks:tasks.tasks.filter((t)=>t.whoHref===`#/org/${encodeURIComponent(key)}`),truncated:!!inbox.next};
}
