import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {tierOf, type Visit, loadVisits} from '../src/server/analytics/visits.js';
import {createPgDb,createPgliteDb,type Db} from '../src/server/db.js';
import {migrate} from '../src/server/migrations.js';
import {createSite,siteConfig,type Site} from '../src/server/sites.js';
import {writeVisit} from '../src/demo/visit-writer.js';
import {quality,overview,type ReportOpts} from '../src/server/analytics/report.js';
import {siteReport} from '../src/server/dashboard/site-report.js';
import {getConfig} from '../src/server/config.js';
const sample=():Visit=>({isBot:false,conversions:new Map(),who:'unknown',geo:{country:'US',city:null,region:null},interactions:0,engaged:30,views:[{path:'/',ts:1,active:30,scroll:0,sections:null}],device:{type:'desktop',os:'Windows',browser:'Chrome',width:1920},landingRaw:'/?utm_source=email&utm_medium=rewritten&utm_campaign=signature',attribution:{channel:'Email',source:'email',campaign:null},clicks:[],events:[]} as unknown as Visit);
describe('likely email scanner tier',()=>{
 it('labels the bounded email/tracked-link fingerprint, including fractional edge times',()=>{
  for(const seconds of [14,14.3,14.8,15,30,47.3,50])expect(tierOf({...sample(),engaged:seconds},['US'])[0]).toBe('email-scanner');
  expect(tierOf({...sample(),landingRaw:'/',attribution:{channel:'Direct',source:'',campaign:null},linkTagged:true},['US'])[0]).toBe('email-scanner');
 });
 it('never treats an arbitrary campaign name or a direct desktop reader as email provenance',()=>{
  expect(tierOf({...sample(),landingRaw:'/?utm_source=social&utm_campaign=random123',attribution:{channel:'Social',source:'x',campaign:null}},['US'])[0]).toBe('engaged');
 });
 for(const [name,change] of [
  ['click',{interactions:1}],['pointer/key',{interactions:2}],['scroll',{views:[{...sample().views[0]!,scroll:1}]}],
  ['missing scroll',{views:[{...sample().views[0]!,scroll:null}]}],['phone',{device:{...sample().device,type:'mobile'}}],
  ['second page',{views:[...sample().views,{...sample().views[0]!,path:'/contact'}]}],
  ['section progress',{views:[{...sample().views[0]!,sections:[{key:'top',seconds:12},{key:'details',seconds:1}]}]}],
  ['form',{events:[{type:'form_start'}]}],['conversion',{conversions:new Map([['contact',{ts:1,page:'/'}]])}],
  ['unknown width',{device:{...sample().device,width:null}}],['other width',{device:{...sample().device,width:1512}}],
  ['long read',{engaged:90}],['short visit',{engaged:5}],['missing timing',{engaged:null}],['Mac',{device:{...sample().device,os:'macOS'}}],
 ] as Array<[string,Partial<Visit>]>) it(`preserves human escape: ${name}`,()=>expect(tierOf({...sample(),...change},['US'])[0]).not.toBe('email-scanner'));
});
for(const engine of ['PGlite',...(process.env.DOSSIER_TEST_PG?['Postgres']:[])])describe('scanner population in reports '+engine,()=>{
 let db:Db,site:Site,opts:ReportOpts;
 beforeAll(async()=>{
  db=engine==='PGlite'?await createPgliteDb():createPgDb(process.env.DOSSIER_TEST_PG!);await migrate(db);site=await createSite(db,{id:'scanner',hosts:['scanner.example']});
  const start=new Date(Date.now()-3600000);const ua='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
  for(const [id,scroll] of [['sandbox',0],['reader',13]] as const)await writeVisit(db,site.id,{sid:'scanner-'+id,vid:'visitor-'+id,start,ua,screen:'1920x1080',landing:'/?utm_source=email',pages:[{path:'/',at:0,active:30,scroll}]});
  opts={siteId:site.id,site,config:siteConfig(getConfig(),site),range:'90d',host:null,includeBots:false,includeStaff:false,now:new Date()};
 });
 afterAll(async()=>{if(engine==='Postgres'){for(const table of ['events','session_pages','sessions','visitors'])await db.query(`DELETE FROM ${table} WHERE site_id=$1`,[site.id]);await db.query(`DELETE FROM sites WHERE id=$1`,[site.id]);}await db.close();});
 it('excludes scanners by default, retains all visits and exposes the count independent of the filter',async()=>{
  expect((await overview(db,opts)).kpis.visits).toBe(1);
  expect((await overview(db,{...opts,quality:'all'})).kpis.visits).toBe(2);
  expect((await quality(db,opts)).population).toMatchObject({total:2,included:1,tiers:expect.arrayContaining([expect.objectContaining({key:'email-scanner',label:'Email scanner (likely)',visits:1,included:0,reasons:[expect.objectContaining({visits:1})]})])});
  expect((await siteReport(db,opts)).total).toBe(1);
  expect((await siteReport(db,opts)).quality.population.total).toBe(2);
 });
 it('does not change the tier when a report omits click/event detail',async()=>{
  const q={siteId:site.id,from:new Date(Date.now()-86400000),to:new Date(),includeBots:false,includeStaff:false,host:null,goals:[],ownHosts:site.hosts};
  const a=await loadVisits(db,q),b=await loadVisits(db,{...q,clicks:true,eventTypes:['form_start']});
  expect(a.visits.map(v=>v.tier)).toEqual(b.visits.map(v=>v.tier));
 });
});
