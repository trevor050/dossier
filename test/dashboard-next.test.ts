import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createPgDb, createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, siteConfig, type Site } from '../src/server/sites.js';
import { getConfig } from '../src/server/config.js';
import { upsertSends } from '../src/server/outreach/sends.js';
import { invalidateOutreach } from '../src/server/outreach/model.js';
import { listTasks, invalidateTasks, evidenceId } from '../src/server/dashboard/tasks.js';
import { addDeploy, buildDeploys, importDeploys, listDeploys, parseDeployLog } from '../src/server/dashboard/deploys.js';
import { compareAround, pageStats, viewsOf, type View } from '../src/server/dashboard/site.js';
import { buildGraph, deriveTasks } from '../src/server/dashboard/model.js';
import { compareReport, siteReport } from '../src/server/dashboard/site-report.js';
import * as explore from '../src/server/analytics/explore.js';
import { content, overview, quality, type ReportOpts } from '../src/server/analytics/report.js';
import { taskAnalytics } from '../src/server/dashboard/task-analytics.js';
import { writeVisit } from '../src/demo/visit-writer.js';
import { addBusinessDays } from '../src/server/dashboard/format.js';
import { dayKey } from '../src/server/analytics/range.js';

const TOKEN='next-tests-admin-token-0123456789';
const prefix='next-'+Date.now().toString(36);
const now=new Date();
for (const engine of ['PGlite',...(process.env.DOSSIER_TEST_PG?['Postgres']:[])]) describe(`next dashboard ${engine}`,()=>{
  let db:Db,site:Site,other:Site,admin:ReturnType<typeof createAdminHandler>,opts:ReportOpts;
  const request=(route:string,body?:unknown,siteId=site.id,auth=true)=>admin(new Request(`https://next.example/api/admin?api=${route}&site=${siteId}`,{
    method:body===undefined?'GET':'POST',headers:{...(auth?{authorization:`Bearer ${TOKEN}`}:{})},body:body===undefined?undefined:JSON.stringify(body)}));
  beforeAll(async()=>{
    process.env.DOSSIER_ADMIN_TOKEN=TOKEN;
    db=engine==='PGlite'?await createPgliteDb():createPgDb(process.env.DOSSIER_TEST_PG!);
    await migrate(db);
    site=await createSite(db,{id:prefix+'-a',name:'Next',hosts:['next.example'],settings:{timezone:'America/New_York',goals:'contact_sent:Contact',task_owners:{reply:'Gavin'}}});
    other=await createSite(db,{id:prefix+'-b',name:'Other',hosts:['other.example']});
    admin=createAdminHandler({db});
    opts={siteId:site.id,site,config:siteConfig(getConfig(),site),range:'90d',host:null,includeStaff:false,includeBots:false,quality:'all',now};
    await upsertSends(db,site.id,'attio:test',[{email:'pat@buyer.example',name:'Pat',org:'Buyer Schools',campaign:'Wave 1',arm:'DIRECT',sent:new Date(now.getTime()-2*86400000),outcomes:{replied:true},crmUrl:'https://app.attio.com/test/person/123'}],{outcomes:'sticky'});
    const pages=[{path:'/',at:0,active:20,sections:[['top',12,'Welcome']] as Array<[string,number,string?]>},{path:'/contact',at:30,active:15}];
    await writeVisit(db,site.id,{sid:prefix+'-one',vid:prefix+'-visitor',start:new Date(now.getTime()-3600000),host:'next.example',pages,events:[{at:40,type:'contact_sent'}]});
    await writeVisit(db,site.id,{sid:prefix+'-two',vid:prefix+'-visitor2',start:new Date(now.getTime()-7200000),host:'next.example',pages:[{path:'/',at:0,active:5}],landing:'/?utm_source=email&utm_medium=email&utm_campaign=unkn123'});
    await writeVisit(db,other.id,{sid:prefix+'-other',vid:prefix+'-otherperson',start:new Date(now.getTime()-3600000),host:'other.example',pages:[{path:'/private-other',at:0,active:4}]});
  });
  afterAll(async()=>{
    if(engine==='Postgres') {
      for(const table of ['task_state','deploys','send_manifest_rows','sends','campaigns','links','messages','message_threads','events','session_pages','sessions','visitors']) await db.query(`DELETE FROM ${table} WHERE site_id=ANY($1::text[])`,[[site.id,other.id]]);
      await db.query('DELETE FROM sites WHERE id=ANY($1::text[])',[[site.id,other.id]]);
    }
    await db.close();
  });
  it('requires auth and rejects cross-site task ids and cross-origin writes',async()=>{
    expect((await request('tasks',undefined,site.id,false)).status).toBe(401);
    const tasks=await listTasks(db,site);
    const task=tasks.tasks.find((t)=>t.kind==='reply')!;
    expect(task.owner).toBe('Gavin');expect(task.crm).toContain('app.attio.com');
    expect((await request('task',{id:task.id,state:'done'},other.id)).status).toBe(404);
    expect((await request('task',{id:task.id,state:'invalid'})).status).toBe(400);
    expect((await admin(new Request(`https://next.example/api/admin?api=task&site=${site.id}`,{method:'POST',headers:{authorization:`Bearer ${TOKEN}`,origin:'https://evil.example'},body:JSON.stringify({id:task.id,state:'done'})}))).status).toBe(403);
  });
  it('shares state between handlers, preserves concurrent patches, undoes, and keeps ids stable',async()=>{
    const first=await listTasks(db,site);const task=first.tasks.find((t)=>t.kind==='reply')!;
    await Promise.all([request('task',{id:task.id,state:'done'}),request('task',{id:task.id,owner:'Damien'})]);
    const second=createAdminHandler({db});
    const res=await second(new Request(`https://next.example/api/admin?api=tasks&site=${site.id}`,{headers:{authorization:`Bearer ${TOKEN}`}}));
    const json=await res.json() as Awaited<ReturnType<typeof listTasks>>;
    const saved=json.tasks.find((t)=>t.id===task.id)!;
    expect(saved.state?.state).toBe('done');expect(saved.owner).toBe('Damien');expect(saved.state?.updated_by).toBe('token');
    expect(json.counts.all).toBe(first.counts.all-1);
    expect((await request('task',{id:task.id,state:null,owner:null,until:null})).status).toBe(200);
    expect((await listTasks(db,site)).counts.all).toBe(first.counts.all);
    invalidateTasks(db);invalidateOutreach(db,site.id);
    expect((await listTasks(db,site)).tasks.find((t)=>t.kind==='reply')!.id).toBe(task.id);
    await db.query(`UPDATE sends SET door2=true WHERE site_id=$1`,[site.id]);
    invalidateTasks(db);invalidateOutreach(db,site.id);
    expect((await listTasks(db,site)).tasks.find((t)=>t.kind==='reply')!.id).not.toBe(task.id);
  });
  it('snoozes with a future boundary and rejects invalid state',async()=>{
    const task=(await listTasks(db,site)).tasks.find((t)=>t.kind==='reply')!;
    expect((await request('task',{id:task.id,state:'snoozed'})).status).toBe(400);
    const until=Date.now()+3600000;
    expect((await request('task',{id:task.id,state:'snoozed',until})).status).toBe(200);
    expect((await listTasks(db,site)).counts.act_now).toBe(0);
    expect((await request('task',{id:task.id,until:null})).status).toBe(400);
    expect((await request('task',{id:task.id,state:null,until:null})).status).toBe(200);
  });
  it('ports the page model exactly from the same visit stories, with real single-section silhouettes',async()=>{
    const data=await siteReport(db,opts);
    const legacy=await explore.visits(db,opts);
    expect(data.pages.map(({verdict,strip,from,clicks,...p})=>p)).toEqual(pageStats(viewsOf(legacy.stories)));
    expect(data.pages.find((p)=>p.key==='/')?.outcomes).toEqual({quick:1,read:0,onward:0,converted:1,untimed:0});
    expect(data.strips[0]?.sections).toHaveLength(1);
    const q=await quality(db,opts);
    expect(data.quality.vitals).toEqual(q.vitals);
    expect(data.quality.errors).toEqual(q.errors);
    expect(data.quality.not_found).toEqual(q.not_found);
    expect(JSON.stringify(data)).not.toContain('private-other');
    expect((await siteReport(db,{...opts,segment:'target'})).total).toBe(0);
  });
  it('loads task analytics once with the same facts as the reference reports',async()=>{
    const o={...opts,range:'30d' as const};
    const [current,c,t,q]=await Promise.all([taskAnalytics(db,o),content(db,o),overview(db,o),quality(db,{...o,range:'7d'})]);
    expect(current.content.pages).toEqual(c.pages);
    expect(current.overview.kpis).toEqual(t.kpis);
    expect(current.overview.channels).toEqual(t.channels);
    expect(current.overview.insights).toEqual(t.insights);
    expect(current.quality.vitals).toEqual(q.vitals);
    expect(current.quality.vitals_by_page).toEqual(q.vitals_by_page);
  });
  it('labels known link codes and unknown codes server-side',async()=>{
    const unknown=await explore.visits(db,opts);
    const source=unknown.stories.find((s)=>s.sid.endsWith('-two'))!.source;
    expect(source.label).toContain('unknown code unkn123');expect(source.link_label).toBeNull();
    await db.query(`INSERT INTO links(id,site_id,slug,label) VALUES($1,$2,$1,'Named campaign')`,[prefix+'code',site.id]);
    await writeVisit(db,site.id,{sid:prefix+'-linked',vid:prefix+'-linkedperson',start:new Date(now.getTime()-500000),host:'next.example',linkId:prefix+'code',pages:[{path:'/',at:0,active:9}]});
    const linked=(await explore.visits(db,opts)).stories.find((s)=>s.sid.endsWith('-linked'))!.source;
    expect(linked.link_id).toBe(prefix+'code');expect(linked.link_label).toBe('Named campaign');
  });
  it('imports exact deploys and grouped history idempotently and scopes the route',async()=>{
    const log='2026-12-04T12:00:00+00:00 site: healthy on ghcr.io/example/site:sha-abcdef1234567\n2026-12-05T12:00:00Z demo: healthy on image:sha-deadbeef';
    const raw={deploys:parseDeployLog(log),commits:[{at:'2026-12-04T10:00:00Z',sha:'a123456',title:'Home',files:['src/app/page.tsx']},{at:'2026-11-30T12:00:00Z',sha:'b123456',title:'Contact',files:['src/app/contact/page.tsx']}]};
    expect(raw.deploys).toHaveLength(1);
    expect((await importDeploys(db,site.id,raw,'America/New_York')).imported).toBe(2);
    await importDeploys(db,site.id,raw,'America/New_York');
    expect((await listDeploys(db,site.id)).deploys).toHaveLength(2);
    expect((await listDeploys(db,other.id)).deploys).toHaveLength(0);
    await expect(addDeploy(db,site.id,{sha:'bad',at:'bad'})).rejects.toThrow('invalid deploy');
    expect((await request('analytics.compare&at=2026-12-04T12:00:00Z&days=500')).status).toBe(400);
    const compared=await compareReport(db,opts,Date.parse('2026-12-04T12:00:00Z'),14,['/']);
    expect(compared.comparisons[0]?.tone).toBe('unknown');
    expect((await request('analytics.site&range=90d')).status).toBe(200);
    expect((await request('waves')).status).toBe(200);
  });
  it('serves both dashboards with query assets and preserves the token login cookie',async()=>{
    const classic=await admin(new Request('https://next.example/api/admin'));
    const next=await admin(new Request('https://next.example/api/admin?ui=next',{headers:{authorization:`Bearer ${TOKEN}`}}));
    expect(await classic.text()).toContain('id="app"');
    const html=await next.text();expect(html).toContain('id="root"');expect(html).toContain('?next_asset=assets/');
    const script=html.match(/src="([^"]+\.js)"/)![1]!;
    expect((await admin(new Request('https://next.example/api/admin'+script))).headers.get('content-type')).toContain('javascript');
    const login=await request('login',{token:TOKEN});expect(login.headers.get('set-cookie')).toContain('HttpOnly');
  });
});

describe('reference rule boundaries',()=>{
  it('compares independent visits and cuts both windows equally',()=>{
    const at=Date.parse('2026-12-01T00:00:00Z');
    const view=(sid:string,ts:number,outcome:View['outcome']):View=>({sid,ts,outcome,key:'/',path:'/',seconds:5,entry:true,exit:true,next:null,convertedAfter:false,mobile:false,target:false});
    const vs=[...Array.from({length:20},(_,i)=>view('before'+i,at-1000-i,'quick')),...Array.from({length:20},(_,i)=>view('after'+i,at+1000+i,'read'))];
    expect(compareAround(vs,at,14,['/'],at+86400000)[0]?.tone).toBe('better');
    const repeated=vs.map((v)=>({...v,sid:v.sid.startsWith('before')?'one':'two'}));
    expect(compareAround(repeated,at,14,['/'],at+86400000)[0]?.tone).toBe('unknown');
  });
  it('keeps simultaneous replies from different people distinct',()=>{
    const t={id:'reply:a@example.test',kind:'reply',group:'outreach',whoHref:'#/org/same',context:null,headline:'replied',evidence:[],due:null,at:123} as unknown as Parameters<typeof evidenceId>[0];
    expect(evidenceId(t)).not.toBe(evidenceId({...t,id:'reply:b@example.test'}));
  });
  it('uses site day boundaries and business days across DST, independent of server TZ',()=>{
    expect(dayKey(addBusinessDays(Date.parse('2026-03-06T23:00:00Z'),1,'America/New_York'),'America/New_York')).toBe('2026-03-09');
    const graph=buildGraph([],[],[]);
    expect(deriveTasks({graph,sends:[],signals:[],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[],timezone:'Pacific/Auckland'})).toEqual({tasks:[],upcoming:[]});
  });
  it('drops staff-only commits and maps grouped routes',()=>{
    expect(buildDeploys({deploys:[],commits:[{sha:'abcdef1',at:'2026-12-01T00:00:00Z',title:'Analytics',files:['src/app/page.tsx']}]})).toEqual([]);
  });
});
