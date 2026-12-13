import type { Db } from '../db.js';
import { loadSites, moduleOn } from '../sites.js';

/** Only codes present in the bounded session result are looked up. Named links win. */
export async function resolveCodes(db:Db,siteId:string,codes:string[]) {
  const unique=[...new Set(codes.map((c)=>c.toLowerCase()))].slice(0,100000);
  const map=new Map<string,{id:string;label:string|null}>();
  // Outreach sends name their links; a site with the outreach module off never reads them.
  const site=(await loadSites(db)).find((s)=>s.id===siteId);
  const outreach=!site||moduleOn(site,'outreach');
  for (let i=0;i<unique.length;i+=2000) {
    const part=unique.slice(i,i+2000);
    const {rows}=await db.query<{id:string;slug:string;label:string|null}>(`SELECT id,slug,label FROM links WHERE site_id=$1 AND (id=ANY($2::text[]) OR slug=ANY($2::text[])) LIMIT 4000`,[siteId,part]);
    const sends=!outreach?{rows:[] as Array<{link_id:string;label:string}>}:await db.query<{link_id:string;label:string}>(`SELECT link_id,MAX(NULLIF(concat_ws(', ',NULLIF(name,''),NULLIF(org,'')),'')) AS label FROM sends
      WHERE site_id=$1 AND link_id=ANY($2::text[]) AND superseded_by IS NULL AND NOT excluded GROUP BY link_id HAVING COUNT(DISTINCT lower(email))<=1 LIMIT 2000`,[siteId,part]);
    for (const s of sends.rows) map.set(s.link_id.toLowerCase(),{id:s.link_id,label:s.label||null});
    for (const l of rows) for (const c of [l.id,l.slug]) map.set(c.toLowerCase(),{id:l.id,label:l.label || map.get(l.id.toLowerCase())?.label || null});
  }
  return map;
}
export function resolvedSource(label:string,code:string|null,linkLabel:string|null):string {
  const match=label.match(/^(Email|Link|Campaign): ([A-Za-z0-9_-]{4,32})$/);
  if (!match) return label;
  const prefix=match[1]==='Email'?'Email link':'Link';
  return linkLabel?`${prefix}: ${linkLabel}`:`${prefix} (unknown code ${code??match[2]})`;
}
