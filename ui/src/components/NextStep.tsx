import { dayTime } from '../lib/format';
import type { Send } from '../lib/types';

/** CRM ground truth, independently of inferred site activity or pipeline stage. */
export function NextStep({sends}:{sends:Send[]}) {
 const send=sends.find(s=>s.next_step||s.waiting_on);
 if(!send)return null;
 return <span className="mt-1 block break-words text-sm text-ink-2">
   {send.waiting_on&&<span className="block text-muted">{send.waiting_on==='Nobody'?'No further action':`Waiting on ${send.waiting_on==='Us'?'us':'prospect'}`}</span>}
   {send.next_step&&<span className="block">{send.next_step}</span>}
   {send.next_step_updated_at&&<time className="block text-xs text-muted" dateTime={send.next_step_updated_at}>Updated {dayTime(send.next_step_updated_at)}</time>}
 </span>;
}
