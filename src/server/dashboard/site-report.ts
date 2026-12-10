import { dataVersion } from '../data-version.js';
import type { Db } from '../db.js';
import { story } from '../analytics/explore.js';
import { firstSessionAt, qualityPopulation, CONTACT_CONVERSIONS } from '../analytics/visits.js';
import { loadSegment, filterQuality, sectionData, vitalSamples, vitalSummary, vitalsByPage, errors, notFound, type ReportOpts } from '../analytics/report.js';
import { labeler } from '../analytics/segments.js';
import { resolveWindow, validTimezone } from '../analytics/range.js';
import { compareAround, pageStats, paths, problems, verdict, viewsOf, type View, pageCatalog } from './site.js';
import { HttpError } from '../http.js';
import { DashboardCache } from './cache.js';

const cache = new DashboardCache<Awaited<ReturnType<typeof buildSite>>>();
const compareCache=new DashboardCache<Awaited<ReturnType<typeof buildCompare>>>();
const EVENTS = ['form_start', 'form_submit', 'form_invalid', 'web_vitals', 'js_error', 'not_found'];

async function load(db: Db, o: ReportOpts, from: Date, to: Date) {
  const loaded = await loadSegment(db, {...o,quality:'all'}, { siteId: o.siteId, from, to, includeBots: o.includeBots, includeStaff: o.includeStaff,
    host: o.host, goals: o.config.goals, ownHosts: o.site.hosts, tz: validTimezone(o.site.settings.timezone), clicks: true,
    ...(o.maxKeptEvents?{maxKeptEvents:o.maxKeptEvents}:{}),eventTypes: [...EVENTS, ...o.config.goals.map((g) => g.name)] });
  const L = labeler(o.site.settings, new Map([...o.config.goals.map((g): [string, string] => [g.name, g.label]), ...Object.entries(CONTACT_CONVERSIONS)]));
  const visits=filterQuality(loaded.visits,o.quality,o.includeBots);
  return { ...loaded, visits, population:qualityPopulation(loaded.visits,visits), L, stories: visits.map((v) => story(v, L)).sort((a,b)=>b.start.localeCompare(a.start)) };
}

async function buildSite(db: Db, o: ReportOpts) {
  const w = resolveWindow(o.range, o.site.settings.timezone, o.now ?? new Date(), await firstSessionAt(db, o.siteId));
  const data = await load(db, o, w.from, w.to);
  const samples=vitalSamples(data.visits);
  const q={population:data.population,vitals:vitalSummary(samples),vitals_by_page:vitalsByPage(samples),errors:errors(data.visits),not_found:notFound(data.visits)};
  const catalog=pageCatalog(o.site.settings.page_groups);
  const views = viewsOf(data.stories,catalog);
  const pages = pageStats(views,catalog);
  const rawPaths = [...new Set(data.visits.flatMap((v) => v.views.map((p) => p.path)))];
  const strips = rawPaths.map((path) => ({ path, d: sectionData(data.visits, path) })).filter((x) => x.d).map(({path, d}) => ({
    path, n: d!.n, sections: d!.sections.map((s) => ({ ...s, label: data.L.section(s.key, s.label) })),
  }));
  const scorecards = pages.map((p) => {
    const members = new Set(p.paths.map(([path]) => path));
    const from = new Map<string, Set<string>>();
    const clicks = new Map<string, { label: string; target: string; type: string; clicks: number; sids: Set<string> }>();
    for (const v of data.visits) {
      v.views.forEach((pv, i) => {
        if (!members.has(pv.path)) return;
        const key = i ? v.views[i - 1]!.path : `${v.attribution.channel} · ${v.attribution.source} (entry)`;
        if (!from.has(key)) from.set(key, new Set());
        from.get(key)!.add(v.sid);
      });
      for (const c of v.clicks) {
        if (!members.has(c.page)) continue;
        const key = `${c.label}|${c.target}|${c.type}`;
        const row = clicks.get(key) ?? { label: c.label, target: c.target, type: c.type, clicks: 0, sids: new Set<string>() };
        row.clicks++; row.sids.add(v.sid); clicks.set(key, row);
      }
    }
    // A strip belongs to one actual page, never merge unrelated service sections into a fake funnel.
    const strip = strips.find((s) => s.path === p.paths[0]?.[0]) ?? null;
    return { ...p, verdict: verdict(p, strip), strip,
      from: [...from].map(([key, sids]) => ({ key, visits: sids.size })).sort((a,b) => b.visits-a.visits),
      clicks: [...clicks.values()].map(({sids, ...r}) => ({...r, visits:sids.size})).sort((a,b)=>b.visits-a.visits),
    };
  });
  const affected = problems(pages, q).map((p) => {
    if (p.kind === 'speed') {
      const path=p.id.slice(4);
      const slow=data.visits.filter((v)=>v.events.some((e)=>e.type==='web_vitals' && e.page===path && Number(e.data?.lcp)>2500));
      return {...p,affected:slow.length,unit:'visits'};
    }
    const page = p.id.replace(/^(quick|mobile|lcp):/, '');
    const impacted = views.filter((v) => (v.key === page || v.path === page) && v.outcome === 'quick' && (p.kind !== 'mobile' || v.mobile));
    return impacted.length ? { ...p, affected: new Set(impacted.map((v) => v.sid)).size, unit: 'visits' } : p;
  }).sort((a,b) => b.affected-a.affected);
  return {
    generated: w.to.toISOString(), timezone: w.tz, window: { from: w.from.toISOString(), to: w.to.toISOString() },
    total: data.stories.length, truncated: data.truncated,
    pages: scorecards, strips, paths: aggregatePaths(data.stories,catalog), problems: affected,
    quality: q, page_groups:o.site.settings.page_groups??[],
    summary: { visits:data.stories.length, people: new Set(data.stories.map((s)=>s.vid)).size,
      converted:data.stories.filter((s)=>s.conversions.length).length,deep:data.stories.filter(s=>s.steps.filter(x=>x.kind==='page').length>1||(s.engaged??0)>=30).length },
    gaps: [
      ...(!strips.length ? ['No section data in this range.'] : []),
      ...(!q.vitals_by_page.length ? ['No Web Vitals in this range.'] : []),
      ...(o.segment === 'target' && !data.stories.length ? ['No target networks matched; organization names may be unavailable.'] : []),
    ],
  };
}

export async function siteReport(db: Db, o: ReportOpts) {
  if (o.now) return buildSite(db, o);
  return cache.get(db, JSON.stringify([o.siteId,await dataVersion(db,o.siteId), o.range, o.segment, o.quality, o.host, o.includeBots, o.includeStaff, o.site.settings]), () => buildSite(db,o));
}

async function buildCompare(db: Db, o: ReportOpts, at: number, days: number, keys: string[]) {
  const now = o.now?.getTime() ?? Date.now();
  const span = Math.max(0, Math.min(days * 86_400_000, now - at));
  // Include a session that began earlier but had a page view inside a comparison window.
  const data = await load(db, o, new Date(at-span-86_400_000), new Date(at+span));
  const catalog=pageCatalog(o.site.settings.page_groups);
  const views: View[] = viewsOf(data.stories,catalog);
  const known=new Set((await siteReport(db,o)).pages.map(p=>p.key));
  if(keys.some(k=>!known.has(k)))throw new HttpError(400,'unknown comparison page');
  return { at: new Date(at).toISOString(), from: new Date(at-span).toISOString(), to: new Date(at+span).toISOString(),
    truncated: data.truncated, comparisons: compareAround(views, at, days, keys, now,catalog).map(c=>data.truncated?{...c,tone:'unknown' as const,verdict:'Incomplete visit window; too few visits to tell reliably.'}:c) };
}

export async function compareReport(db:Db,o:ReportOpts,at:number,days:number,keys:string[]) {
  return compareCache.get(db,JSON.stringify([o.siteId,await dataVersion(db,o.siteId),at,days,o.segment,o.quality,o.host,o.includeBots,o.includeStaff,o.site.settings,[...keys].sort(),o.maxKeptEvents]),()=>buildCompare(db,o,at,days,keys));
}
export function aggregatePaths(stories:Parameters<typeof paths>[0],catalog=pageCatalog()) {
  const all=paths(stories,catalog);
  return {...all,converting:all.converting.slice(0,200).map(({sids,...row})=>row),leaving:all.leaving.slice(0,200).map(({sids,...row})=>row)};
}
