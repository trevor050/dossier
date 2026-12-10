import { addBusinessDays } from '../dashboard/format.js';
import { addDays,dayKey,dayStart } from '../analytics/range.js';
export type WaitingOn = 'Us'|'Prospect'|'Nobody';
export const normalizeWaitingOn=(value:unknown):WaitingOn|null=>['Us','Prospect','Nobody'].find(x=>x.toLowerCase()===String(value??'').trim().toLowerCase()) as WaitingOn|undefined ?? null;
/** Exclude the partial starting day; allow all of business day N before escalating. */
export function waitingDeadline(at:string,days=5,timezone='UTC'):number {
 const start=Date.parse(at),key=dayKey(start,timezone),weekday=new Date(key+'T12:00:00Z').getUTCDay();
 const fullStart=start===dayStart(key,timezone).getTime()&&weekday!==0&&weekday!==6;
 const last=addBusinessDays(start,days-(fullStart?1:0),timezone);
 return dayStart(addDays(dayKey(last,timezone),1),timezone).getTime();
}
type Previous={next_step?:string|null;waiting_on?:WaitingOn|null;next_step_updated_at?:string|null;waiting_period_at?:string|null;waiting_task_epoch?:string|null};
const stamp=(value:unknown)=>{const n=value instanceof Date?value.getTime():typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(n)?new Date(n).toISOString():null;};
/** A missing attribute preserves state; only entering Prospect starts a waiting period. */
export function waitingFields(input:{nextStep?:string|null;waitingOn?:WaitingOn|null;nextStepUpdatedAt?:Date|null;waitingOnUpdatedAt?:Date|null},previous:Previous|undefined,_days:number,_timezone:string,now=new Date()) {
 const next_step=input.nextStep===undefined?previous?.next_step??null:input.nextStep?.trim().slice(0,4000)||null;
 const waiting_on=input.waitingOn===undefined?previous?.waiting_on??null:normalizeWaitingOn(input.waitingOn);
 const supplied=stamp(input.nextStepUpdatedAt),oldAt=stamp(previous?.next_step_updated_at);
 const textChanged=next_step!==(previous?.next_step??null)||(supplied!==null&&supplied!==oldAt);
 const next_step_updated_at=input.nextStep!==undefined&&(textChanged||!oldAt)?supplied??now.toISOString():oldAt;
 const statusAt=stamp(input.waitingOnUpdatedAt);
 let waiting_period_at=stamp(previous?.waiting_period_at),waiting_task_epoch=stamp(previous?.waiting_task_epoch);
 if(waiting_on==='Prospect'&&(previous?.waiting_on!=='Prospect'||!waiting_period_at||statusAt&&statusAt!==waiting_period_at)) {
  // Attio's status active_from also detects an entire Us -> Prospect cycle between pulls.
  waiting_period_at=statusAt??now.toISOString();
 }
 if(waiting_on==='Us'&&(previous?.waiting_on==='Prospect'||!waiting_task_epoch&&waiting_period_at&&statusAt&&Date.parse(statusAt)>Date.parse(waiting_period_at))) {
  waiting_task_epoch=statusAt??now.toISOString();
 }
 return {next_step,waiting_on,next_step_updated_at,waiting_period_at,waiting_task_epoch};
}
