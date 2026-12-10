import type {Db} from './db.js';
import {invalidateSites} from './sites.js';
const seen=new WeakMap<Db,Map<string,string>>();
/** Always read the database: imports and maintenance commonly run in other processes. */
export async function dataVersion(db:Db,siteId:string):Promise<string> {
 const version=(await db.query<{version:string}>(`SELECT version::text AS version FROM site_data_versions WHERE site_id=$1`,[siteId])).rows[0]?.version??'missing';
 let sites=seen.get(db);if(!sites)seen.set(db,sites=new Map());
 if(sites.get(siteId)!==version) {
  invalidateSites(db);
  if(sites.size>=1000)sites.delete(sites.keys().next().value!);
  sites.set(siteId,version);
 }
 return version;
}
