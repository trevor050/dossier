import type { Db } from '../db.js';
import { inTransaction } from '../db.js';
import { HttpError } from '../http.js';
import { dayKey, validTimezone } from '../analytics/range.js';
import { pagesFromFiles, type Deploy, type DeployMapping } from './site.js';

export type Commit = { at:string; sha:string; title:string; files:string[] };
export type DeployRaw = { at:string; sha:string };

export function parseDeployLog(text:string): DeployRaw[] {
  return uniqueDeploys(text.split('\n').flatMap((line)=>{
    const m = line.match(/^(\S+) site: healthy on \S+:sha-([0-9a-f]{7,40})/);
    return m && Number.isFinite(Date.parse(m[1]!)) ? [{at:new Date(m[1]!).toISOString(),sha:m[2]!}] : [];
  }));
}
const uniqueDeploys=(rows:DeployRaw[])=>[...new Map(rows.map(r=>[`${r.sha}:${r.at}`,r])).values()];

/** Historical prototype heuristic: exact deploy timestamps, local-day commit history before the log. */
export function buildDeploys(raw: {deploys:DeployRaw[];commits:Commit[]}, timezone='UTC',mapping:DeployMapping={}): Deploy[] {
  const commits = [...raw.commits].sort((a,b)=>a.at.localeCompare(b.at));
  const exact = uniqueDeploys(raw.deploys).sort((a,b)=>a.at.localeCompare(b.at));
  const first = exact[0] ? Date.parse(exact[0].at) : Infinity;
  let prev = first-86_400_000;
  const out:Deploy[]=[];
  for (const d of exact) {
    const facing=commits.filter((c)=>Date.parse(c.at)>prev && Date.parse(c.at)<=Date.parse(d.at) && pagesFromFiles(c.files,c.title,mapping).length);
    prev=Date.parse(d.at);
    if (!facing.length) {
      // A new logged deployment may precede the next private-repository history refresh.
      // Retain its exact production timestamp and explicitly unknown page mapping.
      const commit=commits.find((c)=>c.sha.startsWith(d.sha)||d.sha.startsWith(c.sha));
      if (!commit) {
        out.push({...d,title:'Production deploy (changed files unavailable)',exact:true,count:0,pages:['site-wide']});
      } else {
        out.push({...d,title:commit.title,exact:true,count:0,pages:[]});
      }
      continue;
    }
    out.push({...d,title:facing[facing.length-1]!.title,exact:true,count:facing.length,pages:[...new Set(facing.flatMap((c)=>pagesFromFiles(c.files,c.title,mapping)))]});
  }
  const byDay=new Map<string,Commit[]>();
  for (const c of commits) {
    if (Date.parse(c.at)>=first-86_400_000 || !pagesFromFiles(c.files,c.title,mapping).length) continue;
    const key=dayKey(Date.parse(c.at),validTimezone(timezone));
    byDay.set(key,[...(byDay.get(key)??[]),c]);
  }
  for (const cs of byDay.values()) {
    const last=cs[cs.length-1]!;
    out.push({at:last.at,sha:last.sha,title:last.title,exact:false,count:cs.length,pages:[...new Set(cs.flatMap((c)=>pagesFromFiles(c.files,c.title,mapping)))]});
  }
  return out.sort((a,b)=>b.at.localeCompare(a.at));
}

export async function addDeploy(db:Db, siteId:string, value:unknown) {
  if (!value || typeof value!=='object') throw new HttpError(400,'invalid deploy');
  const d=value as Deploy;
  if (!/^[0-9a-f]{7,40}$/i.test(d.sha??'') || !Number.isFinite(Date.parse(d.at)) || typeof d.title!=='string' || d.title.length>500) throw new HttpError(400,'invalid deploy');
  if (!Array.isArray(d.pages) || d.pages.length>100 || d.pages.some((p)=>typeof p!=='string'||p.length>300||!(/^(\/|site-wide$)/.test(p)))) throw new HttpError(400,'invalid deploy pages');
  await db.query(`INSERT INTO deploys(site_id,sha,at,title,exact,pages,commits) VALUES($1,$2,$3::timestamptz,$4,$5,$6::jsonb,$7)
    ON CONFLICT(site_id,sha,at) DO UPDATE SET title=EXCLUDED.title,exact=EXCLUDED.exact,pages=EXCLUDED.pages,commits=EXCLUDED.commits WHERE EXCLUDED.commits>0 OR deploys.commits=0`,
    [siteId,d.sha.toLowerCase(),new Date(d.at).toISOString(),d.title,d.exact===true,JSON.stringify(d.pages),Math.min(10000,Math.max(0,Math.trunc(d.count)||0))]);
}
export async function importDeploys(db:Db,siteId:string,raw:{deploys:DeployRaw[];commits:Commit[]},timezone:string,mapping:DeployMapping={}) {
  const rows=buildDeploys(raw,timezone,mapping);
  if (rows.length>5000) throw new HttpError(400,'too many deploys');
  await inTransaction(db,async(tx)=>{for (const row of rows) await addDeploy(tx,siteId,row);});
  return {imported:rows.length,exact:rows.filter((r)=>r.exact).length};
}
export async function listDeploys(db:Db,siteId:string) {
  const {rows}=await db.query<Deploy>(`SELECT at,sha,title,exact,pages,commits AS count FROM deploys WHERE site_id=$1 ORDER BY at DESC LIMIT 1000`,[siteId]);
  return {deploys:rows.map((d)=>({...d,at:new Date(d.at).toISOString()}))};
}
