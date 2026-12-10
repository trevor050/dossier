import { addBusinessDays } from '../dashboard/format.js';
export type WaitingOn = 'Us'|'Prospect'|'Nobody';
export const normalizeWaitingOn=(value:unknown):WaitingOn|null=>['Us','Prospect','Nobody'].find(x=>x.toLowerCase()===String(value??'').trim().toLowerCase()) as WaitingOn|undefined ?? null;
export const waitingDeadline=(at:string,days=5,timezone='UTC')=>addBusinessDays(Date.parse(at),days,timezone);
type Previous={next_step?:string|null;waiting_on?:WaitingOn|null;next_step_updated_at?:string|null;waiting_period_at?:string|null;waiting_task_epoch?:string|null};
const stamp=(value:unknown)=>{const n=value instanceof Date?value.getTime():typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(n)?new Date(n).toISOString():null;};
/** A missing attribute leaves stored state alone. Empty current attributes explicitly clear it. */
export function waitingFields(input:{nextStep?:string|null;waitingOn?:WaitingOn|null;nextStepUpdatedAt?:Date|null},previous:Previous|undefined,days:number,timezone:string,now=new Date()) {
 const next_step=input.nextStep===undefined?previous?.next_step??null:input.nextStep?.trim().slice(0,4000)||null;
 const waiting_on=input.waitingOn===undefined?previous?.waiting_on??null:normalizeWaitingOn(input.waitingOn);
 const supplied=stamp(input.nextStepUpdatedAt),oldAt=stamp(previous?.next_step_updated_at);
 const observed=input.nextStep!==undefined||input.waitingOn!==undefined;
 const changed=next_step!==(previous?.next_step??null)||waiting_on!==(previous?.waiting_on??null)||(supplied!==null&&supplied!==oldAt);
 const next_step_updated_at=observed&&(changed||!oldAt)?supplied??now.toISOString():oldAt;
 let waiting_period_at=stamp(previous?.waiting_period_at),waiting_task_epoch=stamp(previous?.waiting_task_epoch);
 if(waiting_on==='Prospect'&&(previous?.waiting_on!=='Prospect'||changed||!waiting_period_at)) {
  const start=next_step_updated_at??now.toISOString();
  // Only a new period after the previous deadline becomes a new task. Ordinary status/notes
  // changes and escalation within a period retain the original reply identity and handled state.
  if(waiting_period_at&&Date.parse(start)>=waitingDeadline(waiting_period_at,days,timezone))waiting_task_epoch=start;
  waiting_period_at=start;
 }
 return {next_step,waiting_on,next_step_updated_at,waiting_period_at,waiting_task_epoch};
}
