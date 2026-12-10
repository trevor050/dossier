// Compare a private admin snapshot with the frozen UI prototype. Only counts/differences are printed.
// Snapshot shape: {tasks, site, visits, sends, send_analytics, prospects, inbox, campaigns, content, overview, quality}.
// Usage: node scripts/dashboard-next-parity.mjs <snapshot.json> [reference-sha]
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const snapshot=JSON.parse(readFileSync(process.argv[2],'utf8'));
const sha=process.argv[3]??'cd69c11';
const dir=resolve('.local/prototype-reference');mkdirSync(dir,{recursive:true});
for(const file of ['model','site','types','format']) {
  let source=execFileSync('git',['show',`${sha}:ui/src/lib/${file}.ts`],{encoding:'utf8'});
  source=source.replace("import { ATTIO_URL } from './api';",'const ATTIO_URL=null;');
  writeFileSync(resolve(dir,file+'.ts'),source);
}
async function load(name) {
  const result=await build({entryPoints:[resolve(dir,name+'.ts')],bundle:true,format:'esm',platform:'node',write:false,define:{'import.meta.env':JSON.stringify({VITE_TZ:snapshot.tasks.timezone??'UTC'})}});
  return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
}
const [site,model]=await Promise.all([load('site'),load('model')]);
const counts=(ts)=>Object.fromEntries([...new Set(ts.map((t)=>t.kind))].sort().map((k)=>[k,ts.filter((t)=>t.kind===k).length]));
const old=model.deriveTasks({graph:model.buildGraph(snapshot.sends.sends,snapshot.send_analytics.sends,snapshot.prospects.prospects),sends:snapshot.sends.sends,signals:snapshot.send_analytics.sends,prospects:snapshot.prospects.prospects,inbox:snapshot.inbox.items,campaigns:snapshot.campaigns,content:snapshot.content,overview:snapshot.overview,quality:snapshot.quality,siteHosts:snapshot.hosts??['aeneastech.com','www.aeneastech.com'],ref:Date.parse(snapshot.tasks.generated)});
const oldStats=site.pageStats(site.viewsOf(snapshot.visits.stories));
const clean=(xs)=>xs.map((p)=>({...p,next:[...p.next].sort((a,b)=>a[0].localeCompare(b[0])),paths:[...p.paths].sort((a,b)=>a[0].localeCompare(b[0]))})).sort((a,b)=>a.key.localeCompare(b.key));
const serverStats=snapshot.site.pages.map(({verdict,strip,from,clicks,...p})=>p);
const oldClean=clean(oldStats),newClean=clean(serverStats);
const diffs=oldClean.filter((p,i)=>JSON.stringify(p)!==JSON.stringify(newClean[i])).map((p)=>p.key);
const taskDiffs=old.tasks.flatMap((task)=>{
  const next=snapshot.tasks.tasks.find((t)=>t.kind===task.kind&&t.whoHref===task.whoHref&&t.who===task.who);
  if(!next)return [{kind:task.kind,change:'missing server task'}];
  const fields=['value','at','headline','next','owner'];
  const changed=fields.filter((f)=>JSON.stringify(task[f])!==JSON.stringify(next[f]));
  return changed.length?[{kind:task.kind,fields:changed}]:[];
});
console.log(JSON.stringify({reference:sha,visits:{prototype:snapshot.visits.stories.length,server:snapshot.site.total},pages:{prototype:oldStats.length,server:serverStats.length,differences:diffs},tasks:{prototype:counts(old.tasks),server:counts(snapshot.tasks.tasks),differences:taskDiffs},notes:['Evidence-fingerprinted task ids intentionally differ.','Server verdict includes untimed exits and the second mode; raw outcome counts are compared.','Server task days use the site timezone; frozen prototype send-due grouping used the viewer day.','Server draft topics use credited send pages and non-cold policy uses the site setting.']},null,2));
if(diffs.length || oldStats.length!==serverStats.length)process.exitCode=1;
