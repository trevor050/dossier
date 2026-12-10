import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {mapEntry,type AttioEntry,type AttioRecord} from '../../src/server/outreach/attio.js';
import {createPgDb,createPgliteDb,type Db} from '../../src/server/db.js';
import {migrate} from '../../src/server/migrations.js';
import {createSite,updateSite,type Site} from '../../src/server/sites.js';
import {upsertSends,listSends,type SendInput} from '../../src/server/outreach/sends.js';
import {invalidateOutreach} from '../../src/server/outreach/model.js';
import {buildGraph,deriveTasks,ACT_NOW,type TaskInput} from '../../src/server/dashboard/model.js';
import {evidenceId,listTasks,invalidateTasks,updateTask} from '../../src/server/dashboard/tasks.js';
const since='2026-12-04T15:00:00.000Z'; // Friday, 10:00 ET. Fifth business date is Dec 11.
const person:AttioRecord={id:{record_id:'person'},values:{email_addresses:[{email_address:'pat@buyer.test'}]}};
const entry=(values:AttioEntry['entry_values']):AttioEntry=>({id:{entry_id:'entry'},parent_record_id:'person',entry_values:values});
describe('Attio waiting attributes',()=>{
 it('reads active values, their date and configurable slugs without requiring the attributes',()=>{
  const raw=entry({next_step:[{value:'Old',active_until:since},{value:'Authorization sent',active_from:since}],waiting_on:[{option:{title:'Prospect'},active_from:since}]} as any);
  expect(mapEntry(raw,person,undefined,{listSlug:'test'}).record).toMatchObject({nextStep:'Authorization sent',waitingOn:'Prospect',nextStepUpdatedAt:new Date(since)});
  expect(mapEntry(entry({}),person,undefined,{listSlug:'test'}).record).not.toHaveProperty('waitingOn');
  const custom=entry({follow_up:[{value:'Call next week',active_from:since}],awaiting:[{option:{title:'Us'},active_from:since}]} as any);
  expect(mapEntry(custom,person,undefined,{listSlug:'test',nextStepAttribute:'follow_up',waitingOnAttribute:'awaiting'} as any).record).toMatchObject({nextStep:'Call next week',waitingOn:'Us'});
  expect(mapEntry(entry({next_step:[],waiting_on:[]}),person,undefined,{listSlug:'test'}).record).toMatchObject({nextStep:null,waitingOn:null});
 });
});
function tasks(waitingOn:string|null,ref:string,extra:Record<string,unknown>={}) {
 const send={id:1,email:'pat@buyer.test',org:'Buyer Schools',name:'Pat',campaign:'Wave',manifest:'attio:test',arm:'A',sent_at:'2026-12-01T15:00:00Z',replied_at:'2026-12-02T15:00:00Z',replied:true,door2:true,stage:'Door 2',waiting_on:waitingOn,next_step:'Authorization sent; await signature',next_step_updated_at:since,waiting_period_at:since,...extra} as any;
 const input={graph:buildGraph([send],[],[]),sends:[send],signals:[],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[],timezone:'America/New_York',ref:Date.parse(ref)} as TaskInput;
 return (overrides:Partial<TaskInput>={})=>deriveTasks({...input,...overrides}).tasks;
}
describe('reply waiting transitions',()=>{
 it('keeps Us/empty actionable, puts Prospect in Worth knowing, and suppresses Nobody',()=>{
  for(const value of ['Us',null])expect(tasks(value,'2026-12-07T16:00:00Z')()[0]!.value).toBeGreaterThanOrEqual(ACT_NOW);
  const waiting=tasks('Prospect','2026-12-07T16:00:00Z')()[0]!;
  expect(waiting.value).toBeLessThan(ACT_NOW);expect(waiting.headline).toBe('Waiting on Buyer Schools');
  expect(waiting.evidence).toEqual(expect.arrayContaining([expect.objectContaining({text:'Authorization sent; await signature'}),expect.objectContaining({at:Date.parse(since)})]));
  expect(waiting.draft).toBeNull();expect(tasks('Nobody','2026-12-07T16:00:00Z')()).toHaveLength(0);
 });
 it('escalates on the fifth business date in the site timezone and respects a configured wait',()=>{
  expect(tasks('Prospect','2026-12-11T04:59:59Z')()[0]!.value).toBeLessThan(ACT_NOW);
  const due=tasks('Prospect','2026-12-11T05:00:00Z')()[0]!;
  expect(due.value).toBeGreaterThanOrEqual(ACT_NOW);expect(due.headline).toContain('Follow up: no response since Dec 4');
  expect(tasks('Prospect','2026-12-08T05:00:00Z')({waitBusinessDays:2} as any)[0]!.value).toBeGreaterThanOrEqual(ACT_NOW);
  const dst={next_step_updated_at:'2026-03-06T16:00:00Z',waiting_period_at:'2026-03-06T16:00:00Z'};
  expect(tasks('Prospect','2026-03-09T03:59:59Z',dst)({waitBusinessDays:1} as any)[0]!.value).toBeLessThan(ACT_NOW);
  expect(tasks('Prospect','2026-03-09T04:00:00Z',dst)({waitBusinessDays:1} as any)[0]!.value).toBeGreaterThanOrEqual(ACT_NOW);
 });
 it('does not turn forty cold sends waiting on prospects into waiting or follow-up tasks',()=>{
  for(const stage of ['Sent','Drafted','No reply']) {
    const sends=Array.from({length:40},(_,i)=>({id:i+1,email:`cold${i}@buyer.test`,name:'Cold contact',org:`Buyer ${i}`,campaign:'Wave 2',manifest:'attio:test',arm:'A',sent_at:stage==='Drafted'?null:'2026-12-04T15:00:00Z',stage,replied:false,door1:false,door2:false,call_booked:false,waiting_on:'Prospect',next_step:'Touch 2 due later',next_step_updated_at:since,waiting_period_at:since})) as any;
    expect(deriveTasks({graph:buildGraph(sends,[],[]),sends,signals:[],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[],timezone:'America/New_York',ref:Date.parse('2026-12-21T16:00:00Z')})).toEqual({tasks:[],upcoming:[]});
  }
 });
 it('preserves the reply identity throughout one period, but distinguishes a later period epoch',()=>{
  const normal=tasks('Us','2026-12-07T16:00:00Z')()[0]!;
  for(const [value,ref] of [['Prospect','2026-12-07T16:00:00Z'],['Prospect','2026-12-11T16:00:00Z'],['Us','2026-12-11T16:00:00Z']])expect(evidenceId(tasks(value!,ref!)()[0]!)).toBe(evidenceId(normal));
  expect(evidenceId(tasks('Prospect','2026-12-14T16:00:00Z',{waiting_task_epoch:'2026-12-14T15:00:00Z'})()[0]!)).not.toBe(evidenceId(normal));
 });
});
for(const engine of ['PGlite',...(process.env.DOSSIER_TEST_PG?['Postgres']:[])])describe('stored waiting periods '+engine,()=>{
 let db:Db,site:Site;
 const id='waiting-'+engine.toLowerCase()+'-'+Date.now().toString(36);
 const record:SendInput={email:'pat@buyer.test',org:'Buyer Schools',name:'Pat',campaign:'Wave',arm:'A',externalId:'entry',sent:new Date('2026-12-01T15:00:00Z'),repliedAt:new Date('2026-12-02T15:00:00Z'),stage:'Door 2'};
 beforeAll(async()=>{db=engine==='PGlite'?await createPgliteDb():createPgDb(process.env.DOSSIER_TEST_PG!);await migrate(db);site=await createSite(db,{id,hosts:['waiting.test'],settings:{timezone:'America/New_York'}});});
 afterAll(async()=>{if(engine==='Postgres'){for(const table of ['task_state','sends','campaigns','links'])await db.query(`DELETE FROM ${table} WHERE site_id=$1`,[id]);await db.query('DELETE FROM sites WHERE id=$1',[id]);}await db.close();});
 const pull=async(patch:Record<string,unknown>)=>{await upsertSends(db,id,'attio:test',[{...record,...patch}],{outcomes:'sticky',links:'existing'});invalidateOutreach(db,id);invalidateTasks(db);return (await listSends(db,id))[0]!;};
 const todo=async(at:string)=>{invalidateTasks(db);invalidateOutreach(db,id);return listTasks(db,site,Date.parse(at));};
 it('persists fields, preserves handled state through waiting/escalation and opens only a later period',async()=>{
  await pull({waitingOn:'Us',nextStep:'Reply'});
  const base=(await todo('2026-12-03T16:00:00Z')).tasks[0]!;
  await updateTask(db,site,{id:base.id,state:'done'},'test');
  await pull({waitingOn:'Prospect',nextStep:'Authorization sent',nextStepUpdatedAt:new Date(since)});
  const waiting=(await todo('2026-12-07T16:00:00Z')).tasks.find(t=>t.id===base.id)!;
  expect(waiting.headline).toBe('Waiting on Buyer Schools');expect(waiting.state?.state).toBe('done');
  expect((await todo('2026-12-11T16:00:00Z')).tasks.find(t=>t.id===base.id)?.state?.state).toBe('done');
  const next=await pull({waitingOn:'Prospect',nextStep:'Second authorization sent',nextStepUpdatedAt:new Date('2026-12-14T15:00:00Z')});
  expect(next).toMatchObject({next_step:'Second authorization sent',waiting_on:'Prospect',next_step_updated_at:'2026-12-14T15:00:00.000Z',waiting_task_epoch:'2026-12-14T15:00:00.000Z'});
  const fresh=(await todo('2026-12-14T16:00:00Z')).tasks[0]!;
  expect(fresh.id).not.toBe(base.id);expect(fresh.state).toBeNull();expect(fresh.value).toBeLessThan(ACT_NOW);
  expect((await todo('2026-12-21T16:00:00Z')).tasks[0]!.id).toBe(fresh.id);
  const repeated=await pull({waitingOn:'Prospect',nextStep:'Second authorization sent',nextStepUpdatedAt:new Date('2026-12-14T15:00:00Z')});expect(repeated.waiting_task_epoch).toBe(next.waiting_task_epoch);
  const absent=await pull({});expect(absent.waiting_on).toBe('Prospect');
  await pull({waitingOn:'Nobody'});expect((await todo('2026-12-22T16:00:00Z')).counts.act_now).toBe(0);
  await pull({waitingOn:null,nextStep:null});expect((await listSends(db,id))[0]).toMatchObject({waiting_on:null,next_step:null});
 });
 it('uses sync time only on changes when Attio has no active_from, and accepts configurable policy/slugs',async()=>{
  const first=await pull({nextStep:'Fallback clock',waitingOn:'Prospect'});
  expect(Number.isFinite(Date.parse(first.next_step_updated_at!))).toBe(true);
  const second=await pull({nextStep:'Fallback clock',waitingOn:'Prospect'});expect(second.next_step_updated_at).toBe(first.next_step_updated_at);
  const updated=await updateSite(db,id,{settings:{attio_next_step_attribute:'follow_up',attio_waiting_on_attribute:'awaiting',outreach_wait_business_days:2}});
  expect(updated.settings).toMatchObject({attio_next_step_attribute:'follow_up',attio_waiting_on_attribute:'awaiting',outreach_wait_business_days:2});
 });
});
