import { openDb } from './common.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import { databaseUrl } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { getSite } from '../server/sites.js';
import { addDeploy, importDeploys, parseDeployLog, type Commit, type DeployRaw } from '../server/dashboard/deploys.js';

const run=promisify(execFile);
const HELP='dossier deploys add --site <id> --sha <sha> --at <ISO> [--title <text>] [--pages /,/contact]\ndossier deploys import --site <id> [--file <history.json>] [--log <deploy.log>] [--repo owner/repo] [--since <ISO>]';
const read=async(file:string)=>{
  if ((await stat(file)).size>64*1024*1024) throw new Error('deploy input exceeds 64 MiB');
  return readFile(file,'utf8');
};

/** Bounded gh API reads; no token is read, printed, or stored by this importer. */
export async function githubHistory(repo:string,since:string):Promise<Commit[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isFinite(Date.parse(since))) throw new Error('invalid repo or since');
  const api=async(path:string)=>JSON.parse((await run('gh',['api',path],{timeout:30000,maxBuffer:8*1024*1024})).stdout) as any;
  const commits:Commit[]=[];
  for (let page=1;page<=10;page++) {
    const rows=await api(`repos/${repo}/commits?sha=main&since=${encodeURIComponent(since)}&per_page=100&page=${page}`);
    for (const r of rows) {
      const files:string[]=[];
      for (let fp=1;fp<=30;fp++) {
        const detail=await api(`repos/${repo}/commits/${r.sha}?per_page=100&page=${fp}`);
        files.push(...detail.files.map((f:{filename:string})=>f.filename));
        if (detail.files.length<100) break;
        if (fp===30) throw new Error('commit exceeds 3000 changed files');
      }
      commits.push({sha:r.sha,at:r.commit.committer.date,title:r.commit.message.split('\n')[0],files});
    }
    if (rows.length<100) return commits;
  }
  throw new Error('history exceeds 1000 commits; choose a later --since');
}

export async function deploysCommand(args:string[]) {
  const opt=(name:string)=>{const i=args.indexOf('--'+name);return i<0?undefined:args[i+1];};
  if (!args[0] || args.includes('--help')) {console.log(HELP);return;}
  const url=databaseUrl();if(!url) throw new Error('DATABASE_URL is required');
  const db=await openDb(url);
  try {
    await assertSchemaReady(db);
    const site=await getSite(db,opt('site')??'default');if(!site) throw new Error('unknown site');
    if (args[0]==='add') {
      await addDeploy(db,site.id,{sha:opt('sha'),at:opt('at'),title:opt('title')??'Production deploy',exact:true,pages:(opt('pages')??'site-wide').split(','),count:1});
      console.log('Deploy recorded.');return;
    }
    if (args[0]!=='import') throw new Error(HELP);
    const file=opt('file');
    const raw:{deploys:DeployRaw[];commits:Commit[]}=file?JSON.parse(await read(file)):{deploys:[],commits:[]};
    if (opt('log')) raw.deploys=parseDeployLog(await read(opt('log')!));
    if (opt('repo')) raw.commits=await githubHistory(opt('repo')!,opt('since')??'2026-11-01T00:00:00Z');
    if (!file&&!opt('repo')) throw new Error('import needs --file or --repo for page mapping');
    if (!Array.isArray(raw.deploys)||!Array.isArray(raw.commits)||raw.commits.length>1000||raw.deploys.length>5000) throw new Error('invalid or oversized history');
    console.log(JSON.stringify(await importDeploys(db,site.id,raw,site.settings.timezone??'UTC',site.settings.deploy_mapping)));
  } finally {await db.close();}
}
