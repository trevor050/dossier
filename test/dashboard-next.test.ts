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
import { pageCatalog, pageKey, pagesFromFiles, compareAround, pageStats, viewsOf, type View } from '../src/server/dashboard/site.js';
import { buildGraph, deriveTasks } from '../src/server/dashboard/model.js';
import { aggregatePaths, compareReport, siteReport } from '../src/server/dashboard/site-report.js';
import * as explore from '../src/server/analytics/explore.js';
import { content, overview, quality, type ReportOpts } from '../src/server/analytics/report.js';
import { taskAnalytics } from '../src/server/dashboard/task-analytics.js';
import { writeVisit } from '../src/demo/visit-writer.js';
import { addBusinessDays } from '../src/server/dashboard/format.js';
import { deleteMessages } from '../src/server/admin/inbox.js';
import { deleteVisitors } from '../src/server/retention.js';
import { updateSite } from '../src/server/sites.js';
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
    site=await createSite(db,{id:prefix+'-a',name:'Next',hosts:['next.example'],settings:{timezone:'America/New_York',goals:'contact_sent:Contact',task_owners:{reply:'Casey'},team_members:'Casey,Blake'}});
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
    expect(task.owner).toBe('Casey');expect(task.crm).toContain('app.attio.com');
    expect((await request('task',{id:task.id,state:'done'},other.id)).status).toBe(404);
    expect((await request('task',{id:task.id,state:'invalid'})).status).toBe(400);
    expect((await admin(new Request(`https://next.example/api/admin?api=task&site=${site.id}`,{method:'POST',headers:{authorization:`Bearer ${TOKEN}`,origin:'https://evil.example'},body:JSON.stringify({id:task.id,state:'done'})}))).status).toBe(403);
  });
  it('shares state between handlers, preserves concurrent patches, undoes, and keeps ids stable',async()=>{
    const first=await listTasks(db,site);const task=first.tasks.find((t)=>t.kind==='reply')!;
    await Promise.all([request('task',{id:task.id,state:'done'}),request('task',{id:task.id,owner:'Blake'})]);
    const second=createAdminHandler({db});
    const res=await second(new Request(`https://next.example/api/admin?api=tasks&site=${site.id}`,{headers:{authorization:`Bearer ${TOKEN}`}}));
    const json=await res.json() as Awaited<ReturnType<typeof listTasks>>;
    const saved=json.tasks.find((t)=>t.id===task.id)!;
    expect(saved.state?.state).toBe('done');expect(saved.owner).toBe('Blake');expect(saved.state?.updated_by).toBe('token');
    expect(json.counts.all).toBe(first.counts.all-1);
    expect((await request('task',{id:task.id,state:null,owner:null,until:null})).status).toBe(200);
    expect((await listTasks(db,site)).counts.all).toBe(first.counts.all);
    invalidateTasks(db);invalidateOutreach(db,site.id);
    expect((await listTasks(db,site)).tasks.find((t)=>t.kind==='reply')!.id).toBe(task.id);
    await db.query(`UPDATE sends SET door2=true WHERE site_id=$1`,[site.id]);
    invalidateTasks(db);invalidateOutreach(db,site.id);
    expect((await listTasks(db,site)).tasks.find((t)=>t.kind==='reply')!.id).not.toBe(task.id);
  });
  it('keeps a handled reply stable after a page view and an operator stage edit',async()=>{
    const task=(await listTasks(db,site)).tasks.find(t=>t.kind==='reply')!;
    await request('task',{id:task.id,state:'done'});
    await writeVisit(db,site.id,{sid:prefix+'-later',vid:prefix+'-visitor',start:new Date(),host:'next.example',pages:[{path:'/pricing',at:0,active:12}]});
    await db.query(`UPDATE sends SET stage='Door 2 - operator note changed' WHERE site_id=$1`,[site.id]);
    invalidateTasks(db);invalidateOutreach(db,site.id);
    const after=(await listTasks(db,site)).tasks.find(t=>t.kind==='reply')!;
    expect(after.id).toBe(task.id);expect(after.state?.state).toBe('done');
    await request('task',{id:task.id,state:null});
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
  it('deduplicates repeated production log entries and never downgrades mapped commits',async()=>{
    const line='2026-12-04T12:00:00Z site: healthy on image:sha-abcdef1234567';
    const deploys=parseDeployLog(line+'\n'+line);
    expect(deploys).toHaveLength(1);
    const raw={deploys:[...deploys,...deploys],commits:[{at:'2026-12-04T10:00:00Z',sha:'abcdef1234567',title:'Home copy',files:['src/app/page.tsx']}]};
    const built=buildDeploys(raw);expect(built).toHaveLength(1);expect(built[0]?.pages).toEqual(['/']);
    await addDeploy(db,site.id,{...built[0]!,count:3});
    await addDeploy(db,site.id,{...built[0]!,count:0,pages:[],title:'empty retry'});
    expect((await listDeploys(db,site.id)).deploys.find(d=>d.sha==='abcdef1234567')).toMatchObject({count:3,pages:['/'],title:'Home copy'});
  });
  it('returns aggregates only and pages lazy page/path/sid evidence',async()=>{
    const aggregate=await siteReport(db,opts);
    expect(aggregate).not.toHaveProperty('stories');
    const row=aggregate.paths.converting[0]!;
    expect(row).not.toHaveProperty('sids');
    expect((await explore.visits(db,{...opts,pathId:row.id})).stories.every(s=>s.conversions.length>0)).toBe(true);
    const page=await explore.visits(db,{...opts,pageGroup:'/contact'});
    expect(page.stories.every(s=>s.steps.some(p=>p.kind==='page'&&p.path==='/contact'))).toBe(true);
    const sid=page.stories[0]!.sid;
    expect((await explore.visits(db,{...opts,sid})).stories.map(s=>s.sid)).toEqual([sid]);
    const story=(await explore.visits(db,opts)).stories[0]!;
    const large=aggregatePaths(Array.from({length:30000},(_,i)=>({...story,sid:'scale-'+i})));
    expect(JSON.stringify(large).length).toBeLessThan(1000);
    expect((await explore.visits(db,{...opts,mode:'converted'})).stories.every(s=>s.conversions.length>0)).toBe(true);
  });
  it('marks truncated comparisons unknown, caches them, and rejects unknown pages',async()=>{
    let reads=0;const counted:Db={...db,query:async(...args:Parameters<Db['query']>)=>{reads++;return db.query(...args);}};
    const at=now.getTime()-1800000;
    await writeVisit(db,site.id,{sid:prefix+'-details',vid:prefix+'-detailperson',start:new Date(now.getTime()-600000),host:'next.example',pages:[{path:'/',at:0,active:30}],events:[{at:1,type:'form_start'},{at:2,type:'form_start'},{at:3,type:'form_start'}]});
    const limited={...opts,maxKeptEvents:1};
    const a=await compareReport(counted,limited,at,7,['/']);
    expect(a.truncated).toBe(true);expect(a.comparisons.every(c=>c.tone==='unknown'&&c.verdict.includes('Incomplete'))).toBe(true);
    const first=reads;expect(await compareReport(counted,limited,at,7,['/'])).toEqual(a);expect(reads).toBe(first+1); // one cheap cross-process version read, no report reload
    expect((await request('analytics.compare&at='+encodeURIComponent(new Date(at).toISOString())+'&path=/unknown-page')).status).toBe(400);
  });
  it('keeps only handled snapshots, scrubs private payloads, and prunes unseen ids',async()=>{
    const task=(await listTasks(db,site)).tasks.find(t=>t.kind==='reply')!;
    await db.query(`DELETE FROM task_state WHERE site_id=$1`,[site.id]);
    // Upgrade a v12 record whose key was computed from mutable presentation text.
    await db.query(`INSERT INTO task_state(site_id,task_id,state,updated_by,task) VALUES($1,'old-display-hash','done','test',$2::jsonb)`,[site.id,JSON.stringify(task)]);
    const migrated=await listTasks(db,site);
    expect(migrated.tasks.find(t=>t.id===task.id)?.state?.state).toBe('done');
    const snapshot=(await db.query<{task:Record<string,unknown>}>(`SELECT task FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,task.id])).rows[0]!.task;
    expect(Object.keys(snapshot).sort()).toEqual(['id','kind','group','at','who','headline','owner'].sort());
    expect(JSON.stringify(snapshot)).not.toContain('pat@buyer.example');
    await db.query(`INSERT INTO task_state(site_id,task_id,state,until,updated_by,task,last_seen_at) VALUES
      ($1,'obsolete-snooze','snoozed',NOW()+INTERVAL '1 day','test',$2::jsonb,NOW()),
      ($1,'obsolete-done','done',NULL,'test',$3::jsonb,NOW()),
      ($1,'expired-snapshot','done',NULL,'test',$3::jsonb,NOW()-INTERVAL '31 days')`,[site.id,JSON.stringify({...snapshot,id:'obsolete-snooze'}),JSON.stringify({...snapshot,id:'obsolete-done'})]);
    const ids=(await listTasks(db,site)).tasks.map(t=>t.id);
    expect(ids).toContain('obsolete-done');expect(ids).not.toContain('obsolete-snooze');
    expect((await db.query(`SELECT 1 FROM task_state WHERE site_id=$1 AND task_id='expired-snapshot'`,[site.id])).rows).toHaveLength(0);
  });
  it('deletes task snapshots with their message or visitor source and blocks demo writes',async()=>{
    for(const suffix of ['message','visitor']) {
      const id=prefix+'-'+suffix;
      const vid=prefix+'-source-'+suffix;
      await writeVisit(db,site.id,{sid:id,vid,start:new Date(),pages:[{path:'/',at:0,active:3}],host:'next.example'});
      await db.query(`INSERT INTO messages(id,site_id,kind,name,email,body,visitor_id,created_at) VALUES($1,$2,'form','Person','private@example.test','private body',$3,NOW())`,[id,site.id,vid]);
      invalidateTasks(db);
      const task=(await listTasks(db,site)).tasks.find(t=>t.sourceMessage==='m:'+id)!;
      expect((await request('task',{id:task.id,state:'done'})).status).toBe(200);
      const demo=createAdminHandler({db,demo:true});
      expect((await demo(new Request(`https://next.example/api/admin?api=task&site=${site.id}`,{method:'POST',body:JSON.stringify({id:task.id,state:null})}))).status).toBe(403);
      const saved=(await db.query<{task:unknown;source_vids:string[];source_messages:string[]}>(`SELECT task,source_vids,source_messages FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,task.id])).rows[0]!;
      expect(JSON.stringify(saved.task)).not.toMatch(/private body|private@example/);
      expect(saved.source_messages).toContain(id);expect(saved.source_vids).toContain(vid);
      if(suffix==='message')await deleteMessages(db,site.id,{key:'m:'+id});else await deleteVisitors(db,[vid]);
      expect((await db.query(`SELECT 1 FROM task_state WHERE site_id=$1 AND task_id=$2`,[site.id,task.id])).rows).toHaveLength(0);
    }
  });
  it('accepts arbitrary configured team names and injects a safe instance default site',async()=>{
    const updated=await updateSite(db,other.id,{settings:{task_owners:{reply:'Alex'},team_members:'Alex,Sam',page_groups:[{label:'Products',match:'/products/*'}],deploy_mapping:{ignore_titles:['Internal only'],file_pages:[{prefix:'src/catalog',page:'/products/*'}]}}});
    expect(updated.settings.task_owners?.reply).toBe('Alex');
    await db.query(`INSERT INTO task_state(site_id,task_id,owner,updated_by,task) VALUES($1,'arbitrary-team','Alex','test','{}')`,[other.id]);
    process.env.DOSSIER_DEFAULT_SITE='acme</script>';
    const response=await admin(new Request('https://next.example/api/admin?ui=next',{headers:{authorization:`Bearer ${TOKEN}`}}));
    const html=await response.text();expect(html).toContain('acme&#60;/script&#62;');expect(html).toContain('name="dossier-default-site"');expect(html).not.toContain('<script>window.');expect(html).not.toContain('acme</script>');
    delete process.env.DOSSIER_DEFAULT_SITE;
  });
  it('returns 400 for malformed asset mounts without throwing',async()=>{
    const response=await admin(new Request('https://next.example/bad%zz/admin?next_asset=assets/index-nonexistent.js'));
    expect(response.status).toBe(404);
    const html=await (await admin(new Request('https://next.example/api/admin?ui=next',{headers:{authorization:`Bearer ${TOKEN}`}}))).text();
    const asset=html.match(/src="([^" ]+\.js)"/)![1]!;
    expect((await admin(new Request('https://next.example/bad%zz/admin'+asset))).status).toBe(400);
  });
  it('uses a stable sid tie break while paging equal start times',async()=>{
    const ids=Array.from({length:45},(_,i)=>prefix+'-tie-'+String(44-i).padStart(2,'0'));
    for(const sid of ids)await writeVisit(db,site.id,{sid,vid:sid,start:new Date(now.getTime()-500000),host:'next.example',pages:[{path:'/tie',at:0,active:4}]});
    const first=await explore.visits(db,{...opts,page:'/tie'}),second=await explore.visits(db,{...opts,page:'/tie',offset:40});
    expect([...first.stories,...second.stories].map(s=>s.sid)).toEqual([...ids].sort());
  });
  it('serves both dashboards with query assets and preserves the token login cookie',async()=>{
    const signedOut=await admin(new Request('https://next.example/api/admin'));
    const classic=await admin(new Request('https://next.example/api/admin?ui=classic',{headers:{authorization:`Bearer ${TOKEN}`}}));
    const next=await admin(new Request('https://next.example/api/admin',{headers:{authorization:`Bearer ${TOKEN}`}}));
    const legacyFlag=await admin(new Request('https://next.example/api/admin?ui=next',{headers:{authorization:`Bearer ${TOKEN}`}}));
    expect(await signedOut.text()).toContain('id="app"');
    expect(await classic.text()).toContain('id="app"');
    expect(await legacyFlag.text()).toContain('id="root"');
    const html=await next.text();expect(html).toContain('id="root"');expect(html).toContain('?next_asset=assets/');
    const script=html.match(/src="([^"]+\.js)"/)![1]!;
    const asset=await admin(new Request('https://next.example/api/admin'+script));
    expect(asset.headers.get('content-type')).toContain('javascript');
    const js=await asset.text();expect(js).not.toContain('./?next_asset=');
    const chunk=js.match(/\/api\/admin\?next_asset=assets\/[^\"'` )]+\.js/);
    if(chunk)expect((await admin(new Request('https://next.example'+chunk[0]))).status).toBe(200);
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
  it('signs inbox reply drafts with the configured inbox owner, unsigned without one',()=>{
    const ref=Date.parse('2026-12-09T15:00:00Z');
    const msg={key:'m:1',kind:'form',at:new Date(ref-3_600_000).toISOString(),name:'Pat Doe',email:'pat@example.test',org:null,network_org:null,phone:null,topic_label:'Contact',subject:null,preview:'Hello',delivery:'sent',staff:false,page:'/contact',host:'www.example.test'};
    const input=(signer:string|null)=>({graph:buildGraph([],[],[]),sends:[],signals:[],prospects:[],inbox:[msg],campaigns:null,content:null,overview:null,quality:null,siteHosts:['www.example.test'],siteName:'Example Co',timezone:'America/New_York',ref,inboxSigner:signer}) as unknown as Parameters<typeof deriveTasks>[0];
    const draft=(signer:string|null)=>deriveTasks(input(signer)).tasks.find(t=>t.kind==='inbox')!.draft!;
    expect(draft('Blake').body.endsWith('\n\nBest,\nBlake')).toBe(true);
    expect(draft(null).body.endsWith('\n\nBest,')).toBe(true);
    expect(draft(null).subject).toBe('Re: your message to Example Co');
  });
  it('distinguishes insight subjects while normalizing volatile error counters and addresses',()=>{
    const input={graph:buildGraph([],[],[]),sends:[],signals:[],prospects:[],inbox:[],campaigns:null,content:null,quality:null,siteHosts:[],overview:{insights:[
      {category:'Errors',score:55,bad:true,html:'JS error in 20 visits: <b>TypeError a at 0xabcdef12 line 34</b>'},
      {category:'Errors',score:53,bad:true,html:'JS error in 18 visits: <b>ReferenceError b</b>'},
      {category:'Broken link',score:55,bad:true,html:'<b>/old-a</b> returned 404 10 times'},
      {category:'Broken link',score:53,bad:true,html:'<b>/old-b</b> returned 404 8 times'},
    ]}} as unknown as Parameters<typeof deriveTasks>[0];
    const tasks=deriveTasks(input).tasks;
    expect(new Set(tasks.map(evidenceId)).size).toBe(4);
    input.overview!.insights[0]!.html='JS error in 21 visits: <b>TypeError a at 0x1234abcd line 98</b>';
    expect(evidenceId(deriveTasks(input).tasks[0]!)).toBe(evidenceId(tasks[0]!));
  });
  it('uses neutral page and deploy defaults with per-site overrides',()=>{
    expect(pageKey('/services/security')).toBe('/services/security');
    const catalog=pageCatalog([{label:'Products',match:'/products/*'}]);
    expect(pageKey('/products/widget',catalog)).toBe('/products/*');
    expect(pagesFromFiles(['src/components/Team.tsx'])).toEqual(['site-wide']);
    expect(pagesFromFiles(['src/components/Team.tsx'],'',{file_pages:[{prefix:'src/components/Team',page:'/team'}]})).toEqual(['/team']);
  });
  it('drops staff-only commits and maps grouped routes',()=>{
    expect(buildDeploys({deploys:[],commits:[{sha:'abcdef1',at:'2026-12-01T00:00:00Z',title:'Analytics',files:['src/app/page.tsx']}]},'UTC',{ignore_titles:['Analytics']})).toEqual([]);
  });
});
