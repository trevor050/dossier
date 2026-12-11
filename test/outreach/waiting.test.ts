import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {createAdminHandler} from '../../src/server/admin/handler.js';
import {wavesReport} from '../../src/server/dashboard/graph.js';
import {mapEntry,type AttioEntry,type AttioRecord} from '../../src/server/outreach/attio.js';
import {createPgDb,createPgliteDb,type Db} from '../../src/server/db.js';
import {migrate} from '../../src/server/migrations.js';
import {createSite,updateSite,type Site} from '../../src/server/sites.js';
import {upsertSends,listSends,type SendInput} from '../../src/server/outreach/sends.js';
import {invalidateOutreach} from '../../src/server/outreach/model.js';
import {buildGraph,deriveTasks,ACT_NOW,type TaskInput} from '../../src/server/dashboard/model.js';
import {waitingDeadline,waitingFields} from '../../src/server/outreach/waiting.js';
import {evidenceId,listTasks,invalidateTasks,updateTask} from '../../src/server/dashboard/tasks.js';
const since='2026-12-04T15:00:00.000Z'; // Friday, 10:00 ET. Five full business days end after Dec 11, at Dec 12 00:00 ET.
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
 it('keeps the waiting status date separate from a later next-step edit',()=>{
  const raw=entry({next_step:[{value:'Edited wording',active_from:'2026-12-09T15:00:00Z'}],waiting_on:[{option:{title:'Prospect'},active_from:since}]} as any);
  const record=mapEntry(raw,person,undefined,{listSlug:'test'}).record;
  expect(record.nextStepUpdatedAt).toEqual(new Date('2026-12-09T15:00:00Z'));
  expect(record.waitingOnUpdatedAt).toEqual(new Date(since));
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
 it('escalates after the fifth full business day in the site timezone and respects a configured wait',()=>{
  expect(tasks('Prospect','2026-12-12T04:59:59Z')()[0]!.value).toBeLessThan(ACT_NOW);
  const due=tasks('Prospect','2026-12-12T05:00:00Z')()[0]!;
  expect(due.value).toBeGreaterThanOrEqual(ACT_NOW);expect(due.headline).toContain('Follow up: no response since Dec 4');
  expect(tasks('Prospect','2026-12-09T05:00:00Z')({waitBusinessDays:2} as any)[0]!.value).toBeGreaterThanOrEqual(ACT_NOW);
  const dst={next_step_updated_at:'2026-03-06T21:00:00Z',waiting_period_at:'2026-03-06T21:00:00Z'};
  expect(tasks('Prospect','2026-03-10T03:59:59Z',dst)({waitBusinessDays:1} as any)[0]!.value).toBeLessThan(ACT_NOW);
  expect(tasks('Prospect','2026-03-10T04:00:00Z',dst)({waitBusinessDays:1} as any)[0]!.value).toBeGreaterThanOrEqual(ACT_NOW);
 });
 it('counts a full midnight-start business day without adding an extra day',()=>{
  expect(new Date(waitingDeadline('2026-12-07T05:00:00Z',1,'America/New_York')).toISOString()).toBe('2026-12-08T05:00:00.000Z');
  expect(new Date(waitingDeadline('2026-12-07T05:00:01Z',1,'America/New_York')).toISOString()).toBe('2026-12-09T05:00:00.000Z');
 });
 it('does not turn forty cold sends waiting on prospects into waiting or follow-up tasks',()=>{
  for(const stage of ['Sent','Drafted','No reply']) {
    const sends=Array.from({length:40},(_,i)=>({id:i+1,email:`cold${i}@buyer.test`,name:'Cold contact',org:`Buyer ${i}`,campaign:'Wave 2',manifest:'attio:test',arm:'A',sent_at:stage==='Drafted'?null:'2026-12-04T15:00:00Z',stage,replied:false,door1:false,door2:false,call_booked:false,waiting_on:'Prospect',next_step:'Touch 2 due later',next_step_updated_at:since,waiting_period_at:since})) as any;
    expect(deriveTasks({graph:buildGraph(sends,[],[]),sends,signals:[],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[],timezone:'America/New_York',ref:Date.parse('2026-12-21T16:00:00Z')})).toEqual({tasks:[],upcoming:[]});
  }
 });
 it('gives the deadline follow-up its own per-period identity and Us its response epoch',()=>{
  const normal=tasks('Us','2026-12-07T16:00:00Z')()[0]!;
  expect(evidenceId(tasks('Prospect','2026-12-07T16:00:00Z')()[0]!)).toBe(evidenceId(normal));
  const followup=tasks('Prospect','2026-12-12T16:00:00Z')()[0]!;
  expect(evidenceId(followup)).not.toBe(evidenceId(normal));
  expect(evidenceId(tasks('Prospect','2026-12-13T16:00:00Z')()[0]!)).toBe(evidenceId(followup));
  const second=tasks('Prospect','2026-12-23T16:00:00Z',{waiting_period_at:'2026-12-15T15:00:00Z'})()[0]!;
  expect(evidenceId(second)).not.toBe(evidenceId(followup));
  expect(evidenceId(tasks('Us','2026-12-14T16:00:00Z',{waiting_task_epoch:'2026-12-14T15:00:00Z'})()[0]!)).not.toBe(evidenceId(normal));
 });
 it('uses waiting state on the newest Attio send, even when an older send carries the reply',()=>{
  const older={id:1,email:'pat@buyer.test',org:'Buyer Schools',campaign:'Old',manifest:'attio:test',external_id:'old',sent_at:'2026-12-01T15:00:00Z',replied:true,door2:true,stage:'Door 2',waiting_on:'Us'};
  const current={...older,id:2,external_id:'new',sent_at:'2026-12-03T15:00:00Z',replied:false,door2:false,stage:'Sent',waiting_on:'Nobody'};
  const manifest={...older,id:3,external_id:null,sent_at:'2026-12-05T15:00:00Z',waiting_on:'Us'};
  const sends=[older,current,manifest] as any;
  expect(deriveTasks({graph:buildGraph(sends,[],[]),sends,signals:[],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[]}).tasks).toEqual([]);
 });
 it('uses native current state without requiring an Attio entry id',()=>{
  const older={id:1,email:'pat@buyer.test',org:'Buyer Schools',campaign:'Old',manifest:'attio:test',external_id:'old',sent_at:'2026-12-01T15:00:00Z',replied:true,door2:true,stage:'Door 2',waiting_on:'Us'};
  const current={...older,id:2,external_id:null,manifest:'legacy.csv',native_updated_at:'2026-12-10T15:00:00Z',sent_at:'2026-12-03T15:00:00Z',waiting_on:'Nobody'};
  const sends=[older,current] as any;
  expect(deriveTasks({graph:buildGraph(sends,[],[]),sends,signals:[],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[]}).tasks).toEqual([]);
 });
 it('text edits preserve the period clock, while Prospect to Us creates a response epoch',()=>{
  const previous={next_step:'First',waiting_on:'Prospect',waiting_period_at:since,next_step_updated_at:since} as const;
  const edited=waitingFields({nextStep:'Edited',nextStepUpdatedAt:new Date('2026-12-09T15:00:00Z')},previous,5,'America/New_York');
  expect(edited.waiting_period_at).toBe(since);
  const answered=waitingFields({waitingOn:'Us',waitingOnUpdatedAt:new Date('2026-12-10T15:00:00Z')} as any,edited,5,'America/New_York');
  expect(answered.waiting_task_epoch).toBe('2026-12-10T15:00:00.000Z');
 });

});
for(const engine of ['PGlite',...(process.env.DOSSIER_TEST_PG?['Postgres']:[])])describe('stored waiting periods '+engine,()=>{
 let db:Db,site:Site;
 const id='waiting-'+engine.toLowerCase()+'-'+Date.now().toString(36);
 const record:SendInput={email:'pat@buyer.test',org:'Buyer Schools',name:'Pat',campaign:'Wave',arm:'A',externalId:'entry',sent:new Date('2026-12-01T15:00:00Z'),repliedAt:new Date('2026-12-02T15:00:00Z'),stage:'Door 2'};
 beforeAll(async()=>{process.env.DOSSIER_ADMIN_TOKEN='waiting-tests-token-012345678901234';db=engine==='PGlite'?await createPgliteDb():createPgDb(process.env.DOSSIER_TEST_PG!);await migrate(db);site=await createSite(db,{id,hosts:['waiting.test'],settings:{timezone:'America/New_York'}});});
 afterAll(async()=>{if(engine==='Postgres'){for(const table of ['task_state','sends','campaigns','links'])await db.query(`DELETE FROM ${table} WHERE site_id=$1`,[id]);await db.query('DELETE FROM sites WHERE id=$1',[id]);}await db.close();});
 const pull=async(patch:Record<string,unknown>)=>{await upsertSends(db,id,'attio:test',[{...record,...patch}],{outcomes:'sticky',links:'existing'});invalidateOutreach(db,id);invalidateTasks(db);return (await listSends(db,id))[0]!;};
 const todo=async(at:string)=>{invalidateTasks(db);invalidateOutreach(db,id);return listTasks(db,site,Date.parse(at));};
 it('does not let Done on a reply hide a deadline follow-up or a returned response',async()=>{
  const act=async(taskId:string,at:string)=>{const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(at));try{await updateTask(db,site,{id:taskId,state:'done'},'test');}finally{clock.mockRestore();}};
  await pull({waitingOn:'Us',nextStep:'Reply'});
  const base=(await todo('2026-12-03T16:00:00Z')).tasks[0]!;
  await act(base.id,'2026-12-03T16:00:00Z');
  await pull({waitingOn:'Prospect',nextStep:'Authorization sent',nextStepUpdatedAt:new Date(since),waitingOnUpdatedAt:new Date(since)});
  const waiting=(await todo('2026-12-07T16:00:00Z')).tasks.find(t=>t.id===base.id)!;
  expect(waiting.headline).toBe('Waiting on Buyer Schools');expect(waiting.state?.state).toBe('done');
  const followup=(await todo('2026-12-12T16:00:00Z')).tasks[0]!;
  expect(followup.id).not.toBe(base.id);expect(followup.state).toBeNull();expect(followup.value).toBeGreaterThanOrEqual(ACT_NOW);
  await act(followup.id,'2026-12-12T16:00:00Z');
  expect((await todo('2026-12-13T16:00:00Z')).tasks.find(t=>t.id===followup.id)?.state?.state).toBe('done');
  await pull({waitingOn:'Us',nextStep:'They answered',waitingOnUpdatedAt:new Date('2026-12-14T15:00:00Z')});
  const response=(await todo('2026-12-14T16:00:00Z')).tasks[0]!;
  expect(response.id).not.toBe(base.id);expect(response.id).not.toBe(followup.id);expect(response.state).toBeNull();expect(response.value).toBeGreaterThanOrEqual(ACT_NOW);expect(response.at).toBe(Date.parse('2026-12-14T15:00:00Z'));
  await act(response.id,'2026-12-14T16:00:00Z');
  const next=await pull({waitingOn:'Prospect',nextStep:'Second authorization',waitingOnUpdatedAt:new Date('2026-12-15T15:00:00Z')});
  expect(next.waiting_period_at).toBe('2026-12-15T15:00:00.000Z');
  const edit=await pull({nextStep:'Small wording edit',nextStepUpdatedAt:new Date('2026-12-16T15:00:00Z')});
  expect(edit.waiting_period_at).toBe(next.waiting_period_at);
  const second=(await todo('2026-12-23T16:00:00Z')).tasks[0]!;
  expect(second.id).not.toBe(followup.id);expect(second.state).toBeNull();
  const sends=await (await createAdminHandler({db})(new Request(`https://waiting.test/api/admin?api=sends&site=${id}`,{headers:{authorization:'Bearer waiting-tests-token-012345678901234'}}))).json() as any;
  expect(sends.sends[0]).toMatchObject({next_step:'Small wording edit',waiting_on:'Prospect',waiting_since:'2026-12-15T15:00:00.000Z'});
  const waves=await wavesReport(db,site);expect(waves.waves[0]!.sends[0]).toMatchObject({waiting_since:'2026-12-15T15:00:00.000Z'});
  await pull({waitingOn:'Nobody'});expect((await todo('2026-12-24T16:00:00Z')).counts.act_now).toBe(0);
 });
 it('uses sync time only on changes when Attio has no active_from, and accepts configurable policy/slugs',async()=>{
  const first=await pull({nextStep:'Fallback clock',waitingOn:'Prospect'});
  expect(Number.isFinite(Date.parse(first.next_step_updated_at!))).toBe(true);
  const second=await pull({nextStep:'Fallback clock',waitingOn:'Prospect'});expect(second.next_step_updated_at).toBe(first.next_step_updated_at);
  const updated=await updateSite(db,id,{settings:{attio_next_step_attribute:'follow_up',attio_waiting_on_attribute:'awaiting',outreach_wait_business_days:2}});
  expect(updated.settings).toMatchObject({attio_next_step_attribute:'follow_up',attio_waiting_on_attribute:'awaiting',outreach_wait_business_days:2});
 });
});
describe('prospect visits after the email',()=>{
 const run=(signal:Record<string,unknown>,ref:string)=>{
  const send={id:1,email:'adrian@district.test',org:'Morris District',name:'Adrian',campaign:'Wave 1',manifest:'attio:test',arm:'SNIPER',sent_at:'2026-12-09T12:45:00Z',stage:'Sent',replied:false,door1:false,door2:false,call_booked:false} as any;
  const sig={send_id:1,visits:1,engaged_seconds:5,pages:['/'],last_visit:'2026-12-10T19:57:00Z',lead_score:10,match_confidence:0.7,...signal} as any;
  return deriveTasks({graph:buildGraph([send],[sig],[]),sends:[send],signals:[sig],prospects:[],inbox:[],campaigns:null,content:null,overview:null,quality:null,siteHosts:[],timezone:'America/New_York',ref:Date.parse(ref)} as TaskInput).tasks.find(t=>t.kind==='came_back');
 };
 it('puts an engaged visit in Act now for about three days, even on a 70% town match',()=>{
  const engaged={engaged_seconds:121,pages:['/about','/about','/procurement']};
  expect(run(engaged,'2026-12-10T20:30:00Z')!.value).toBeGreaterThanOrEqual(ACT_NOW);
  expect(run(engaged,'2026-12-12T20:30:00Z')!.value).toBeGreaterThanOrEqual(ACT_NOW);
  expect(run(engaged,'2026-12-15T20:30:00Z')!.value).toBeLessThan(ACT_NOW);
 });
 it('keeps a quick single-page bounce as an observation',()=>{
  expect(run({},'2026-12-10T20:30:00Z')!.value).toBeLessThan(ACT_NOW);
 });
 it('ranks waiting on the prospect below a fresh engaged visit',()=>{
  expect(tasks('Prospect','2026-12-07T16:00:00Z')()[0]!.value).toBeLessThan(run({engaged_seconds:121,pages:['/procurement']},'2026-12-10T20:30:00Z')!.value);
 });
});
