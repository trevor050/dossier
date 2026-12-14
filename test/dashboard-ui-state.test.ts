import {describe,it,expect} from 'vitest';
import {build} from 'esbuild';
import {readFileSync} from 'node:fs';

describe('task UI concurrent patches',()=>{
 it('posts changed keys and undoes only the action fields, even from a stale tab',async()=>{
  const saved:Record<string,unknown>={state:'done',owner:'Casey'};
  const requests:Record<string,unknown>[]=[];
  const api=readFileSync('ui/src/lib/api.ts','utf8');
  const post=api.slice(api.indexOf('export async function postTask'),api.indexOf('\nexport type SiteData'));
  const bundle=await build({entryPoints:['ui/src/lib/local.ts'],bundle:true,format:'cjs',platform:'node',write:false,plugins:[{name:'ui-test',setup(b){
   b.onResolve({filter:/^\.\/api$/},()=>({path:'api',namespace:'mock'}));
   b.onResolve({filter:/^react$/},()=>({path:'react',namespace:'mock'}));
   b.onLoad({filter:/.*/,namespace:'mock'},({path})=>({contents:path==='api'?`export const fixtureMode='off'; const __DOSSIER_EMBED__=false,base=()=>'/api/admin',SITE='test'; class ApiError extends Error{}; ${post}`:'export function useSyncExternalStore(sub,get){return get();}',loader:'ts'}));
  }}]});
  const module={exports:{} as Record<string,any>};
  const exports=module.exports;
  const fetch=async (_url:string,opts:{body:string})=>{const {id,...patch}=JSON.parse(opts.body);requests.push(patch);Object.assign(saved,patch);return {ok:true};};
  new Function('module','fetch','localStorage',bundle.outputFiles[0]!.text)(module,fetch,{getItem:()=>null,setItem:()=>{}});
  Object.assign(exports,module.exports);
  const flush=()=>new Promise<void>(r=>setImmediate(r));
  // The other tab already marked done; this tab has never fetched that state.
  exports.setTask('one',{owner:'Alex'},'assign');await flush();
  expect(requests[0]).toEqual({owner:'Alex'});expect(saved.state).toBe('done');
  exports.undoLast();await flush();expect(saved.state).toBe('done');expect(requests[1]).toEqual({owner:null});
  exports.hydrateTaskStates({one:{}});
  exports.setTask('one',{state:'done'},'done');await flush();
  // Another tab assigns while this tab's undo is still available.
  saved.owner='Blake';exports.hydrateTaskStates({one:{state:'done',owner:'Blake'}});
  exports.undoLast();await flush();expect(saved).toMatchObject({state:null,until:null,owner:'Blake'});
  expect(requests[3]).toEqual({state:null,until:null});
  // Handled-list restore uses explicit undefined keys, which must serialize as clears.
  exports.setTask('one',{state:undefined,until:undefined});await flush();expect(requests[4]).toEqual({state:null,until:null});
 });
});
