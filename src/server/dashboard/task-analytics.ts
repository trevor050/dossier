import type { Db } from '../db.js';
import { channelRows, insights, kpis, loadSegment, pageRow, pageStats, vitalSamples, vitalSummary, vitalsByPage, QUALITY_EVENTS, FORM_EVENTS, type ReportOpts } from '../analytics/report.js';
import { firstSessionAt, unattachedGoals } from '../analytics/visits.js';
import { resolveWindow } from '../analytics/range.js';

/** One current visit load supplies page, traffic and seven-day speed facts for the task rules. */
export async function taskAnalytics(db:Db,o:ReportOpts) {
  const now=o.now??new Date();
  const w=resolveWindow('30d',o.site.settings.timezone,now,null);
  const speedWindow=resolveWindow('7d',o.site.settings.timezone,now,null);
  const base={siteId:o.siteId,includeBots:o.includeBots,includeStaff:o.includeStaff,host:o.host,goals:o.config.goals,ownHosts:o.site.hosts,tz:w.tz};
  // The current window does not depend on first-data history. Start its work immediately.
  const currentLoad=loadSegment(db,o,{...base,from:w.from,to:w.to,eventTypes:[...QUALITY_EVENTS,...FORM_EVENTS]});
  const orphanLoad=unattachedGoals(db,{...base,from:w.from,to:w.to});
  const historyLoad=firstSessionAt(db,o.siteId).then(first=>{
    const prior=resolveWindow('30d',o.site.settings.timezone,now,first).prev;
    return Promise.all([prior?loadSegment(db,o,{...base,...prior}):null,prior?unattachedGoals(db,{...base,...prior}):null]);
  });
  const [current,orphans,[prior,previousOrphans]]=await Promise.all([currentLoad,orphanLoad,historyLoad]);
  const visits=current.visits;
  const samples=vitalSamples(visits.filter((v)=>v.start>speedWindow.from.getTime()));
  return {
    content:{pages:[...pageStats(visits).values()].filter((p)=>p.views).map(pageRow).sort((a,b)=>b.views-a.views).slice(0,500)},
    overview:{kpis:kpis(visits,[...orphans.values()].reduce((a,b)=>a+b,0)),channels:channelRows(visits),
      insights:insights(visits,prior?kpis(prior.visits,[...(previousOrphans?.values()??[])].reduce((a,b)=>a+b,0)):null)},
    quality:{vitals:vitalSummary(samples),vitals_by_page:vitalsByPage(samples)},
    truncated:current.truncated||!!prior?.truncated,
  };
}
