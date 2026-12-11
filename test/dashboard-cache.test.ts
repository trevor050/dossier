import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {inTransaction,createPgDb,createPgliteDb,type Db} from '../src/server/db.js';
import {dataVersion} from '../src/server/data-version.js';
import {createSite,type Site} from '../src/server/sites.js';
import {migrate} from '../src/server/migrations.js';
import {upsertSends} from '../src/server/outreach/sends.js';
import {createAdminHandler} from '../src/server/admin/handler.js';
import {writeVisit} from '../src/demo/visit-writer.js';
import {DashboardCache} from '../src/server/dashboard/cache.js';
import {waveKey} from '../src/server/dashboard/model.js';
const token='cache-test-token-012345678901234567890';
it('does not turn a missing campaign into a manifest-named wave',()=>{
 expect(waveKey({campaign:null,arm:'A',manifest:'attio:legacy'} as any)).toBe('Unassigned');
 expect(waveKey({campaign:'Wave 2',arm:'A',manifest:'attio:legacy'} as any)).toBe('Wave 2');
});
it('awaits a fresh result after the hard sixty-second TTL',async()=>{
 const cache=new DashboardCache<{value:number}>(),db={} as Db;let value=0;
 const build=async()=>({value:++value});
 expect(await cache.get(db,'site',build,0)).toEqual({value:1});
 expect(await cache.get(db,'site',build,59999)).toEqual({value:1});
 expect(await cache.get(db,'site',build,60000)).toEqual({value:2});
});
for(const engine of ['PGlite',...(process.env.DOSSIER_TEST_PG?['Postgres']:[])])describe('cross-process report invalidation '+engine,()=>{
 let reader:Db,writer:Db,site:Site,admin:ReturnType<typeof createAdminHandler>;
 const id='cache-'+engine.toLowerCase()+'-'+Date.now().toString(36),at=Date.now()-1800000;
 const get=async(api:string)=>{const r=await admin(new Request(`https://cache.test/api/admin?api=${api}&site=${id}`,{headers:{authorization:'Bearer '+token}}));expect(r.status).toBe(200);return r.json() as Promise<any>;};
 beforeAll(async()=>{
  process.env.DOSSIER_ADMIN_TOKEN=token;
  reader=engine==='PGlite'?await createPgliteDb():createPgDb(process.env.DOSSIER_TEST_PG!);await migrate(reader);
  // PGlite has one embedded engine; separate Db objects still exercise independent cache identities.
  writer=engine==='Postgres'?createPgDb(process.env.DOSSIER_TEST_PG!):{...reader,query:reader.query.bind(reader),exec:reader.exec.bind(reader)};
  site=await createSite(writer,{id,hosts:['cache.test']});admin=createAdminHandler({db:reader});
  await upsertSends(writer,id,'attio:legacy',[{email:'pat@buyer.test',org:'Buyer Schools',campaign:'Wave 1',arm:'A',sent:new Date(Date.now()-86400000),stage:'Replied'}],{outcomes:'sticky',links:'existing'});
  await writeVisit(writer,id,{sid:id+'-before',vid:id+'-person',start:new Date(at-1800000),host:'cache.test',pages:[{path:'/',at:0,active:10}]});
 });
 afterAll(async()=>{
  for(const table of ['task_state','deploys','sends','campaigns','links','messages','events','session_pages','sessions','visitors'])await writer.query(`DELETE FROM ${table} WHERE site_id=$1`,[id]);await writer.query('DELETE FROM sites WHERE id=$1',[id]);
  if(engine==='Postgres')await writer.close();await reader.close();
 });
 it('reflects a second connection send update/delete and campaign rename on the very next request',async()=>{
  expect((await get('waves')).waves[0].key).toBe('Wave 1');
  const task=(await get('tasks')).tasks.find((t:any)=>t.kind==='reply');expect(task.value).toBeGreaterThanOrEqual(70);
  const legacyVersion=(await reader.query<{v:string}>(`SELECT data_version::text v FROM sites WHERE id=$1`,[id])).rows[0]!.v;
  await writer.query(`UPDATE sends SET waiting_on='Prospect',next_step='Await signature',next_step_updated_at=NOW(),waiting_period_at=NOW() WHERE site_id=$1`,[id]);
  expect((await reader.query<{v:string}>(`SELECT data_version::text v FROM sites WHERE id=$1`,[id])).rows[0]!.v).toBe(legacyVersion);
  expect((await get('tasks')).tasks.find((t:any)=>t.id===task.id)).toMatchObject({headline:'Waiting on Buyer Schools',value:25});
  await writer.query(`UPDATE campaigns SET name='Renamed wave' WHERE site_id=$1`,[id]);
  expect((await get('waves')).waves[0].key).toBe('Renamed wave');
  await writer.query(`DELETE FROM sends WHERE site_id=$1`,[id]);
  expect((await get('waves')).waves).toEqual([]);
 });
 it('keeps cache hits during traffic and refreshes traffic reports at the sixty-second TTL',async()=>{
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try {
    expect((await get('analytics.site&range=90d&qt=all')).total).toBe(1);
    const compare=`analytics.compare&at=${encodeURIComponent(new Date(at).toISOString())}&days=7&path=%2F&qt=all`;
    expect((await get(compare)).comparisons[0].after.visits).toBe(0);
    const version=await dataVersion(reader,id);
    await writeVisit(writer,id,{sid:id+'-after',vid:id+'-second',start:new Date(at+600000),host:'cache.test',pages:[{path:'/',at:0,active:20}]});
    expect(await dataVersion(reader,id)).toBe(version);
    expect((await get('analytics.site&range=90d&qt=all')).total).toBe(1);
    expect((await get(compare)).comparisons[0].after.visits).toBe(0);
    clock.mockReturnValue(now+60001);
    expect((await get('analytics.site&range=90d&qt=all')).total).toBe(2);
    expect((await get(compare)).comparisons[0].after.visits).toBe(1);
  }finally{clock.mockRestore();}
 });
 it('refreshes site settings from another process and scopes version bumps to the changed site',async()=>{
  const before=(await reader.query<{v:string}>(`SELECT version::text v FROM site_data_versions WHERE site_id=$1`,[id])).rows[0]!.v;
  await writer.query(`UPDATE sites SET name='Renamed site' WHERE id=$1`,[id]);
  expect((await get('outreach.graph')).site_name).toBe('Renamed site');
  const other=await createSite(writer,{id:id+'-other',hosts:['other-cache.test']});
  const current=(await reader.query<{v:string}>(`SELECT version::text v FROM site_data_versions WHERE site_id=$1`,[id])).rows[0]!.v;
  expect(current).not.toBe(before);
  await writer.query(`INSERT INTO messages(id,site_id,kind,body,created_at)VALUES($1,$2,'form','Other',NOW())`,[id+'-other-message',other.id]);
  expect((await reader.query<{v:string}>(`SELECT version::text v FROM site_data_versions WHERE site_id=$1`,[id])).rows[0]!.v).toBe(current);
  await writer.query('DELETE FROM messages WHERE site_id=$1',[other.id]);await writer.query('DELETE FROM sites WHERE id=$1',[other.id]);
 });
 it.runIf(engine==='Postgres')('does not block a beacon while an import holds the version counter lock',async()=>{
   await inTransaction(writer,async tx=>{
     await tx.query(`UPDATE site_data_versions SET version=version+1 WHERE site_id=$1`,[id]);
     const beacon=writeVisit(reader,id,{sid:id+'-unblocked',vid:id+'-unblockedperson',start:new Date(),host:'cache.test',pages:[{path:'/',at:0,active:5}]});
     let timer:ReturnType<typeof setTimeout>|undefined;
     try{await Promise.race([beacon,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Beacon blocked by import counter')),1500);})]);}
     finally{clearTimeout(timer);}
   });
 });
 it('refreshes cached inbox tasks when another connection inserts a message',async()=>{
  const before=(await get('tasks')).counts.inbox;
  await writer.query(`INSERT INTO messages(id,site_id,kind,body,created_at)VALUES($1,$2,'form','Question',NOW())`,[id+'-message',site.id]);
  expect((await get('tasks')).counts.inbox).toBe(before+1);
 });
});
