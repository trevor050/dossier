/**
 * Site model: per-page outcomes, verdicts, paths, problems and before/after comparisons,
 * computed from visit stories (every page step of every visit). Pure; the reference for the
 * `analytics.site` contract in docs/design/v0.5-ui.md.
 */
import { pageLabel, secs } from './format.js';
import type { Story } from './types.js';

const DAY = 86_400_000;
export const QUICK_S = 10;
/** Below this many views a page gets no verdict and no percentages. */
export const MIN_VIEWS = 8;
/** Below this many views on either side a before/after comparison says "too few to tell". */
export const MIN_COMPARE = 20;

export type KeyPage = { key: string; label: string; match: (path: string) => boolean };
export const KEY_PAGES: KeyPage[] = [{key:'/',label:'Home',match:p=>p==='/'}];
export function pageCatalog(groups:Array<{label:string;match:string}>=[]):KeyPage[] {
  return [...new Set(groups.map(g=>g.label))].map(label=>{
    const patterns=groups.filter(g=>g.label===label).map(g=>g.match);
    return {key:patterns[0]!,label,match:(p:string)=>patterns.some(pattern=>pattern.endsWith('*')?p.startsWith(pattern.slice(0,-1)):p===pattern)};
  });
}

export function pageKey(path: string, catalog=KEY_PAGES): string {
  return catalog.find((k) => k.match(path))?.key ?? path;
}
export function keyLabel(key: string, catalog=KEY_PAGES): string {
  return catalog.find((k) => k.key === key)?.label ?? pageLabel(key);
}

export type Outcome = 'quick' | 'read' | 'onward' | 'converted' | 'untimed';
export const OUTCOME_LABEL: Record<Outcome, string> = {
  quick: `Left within ${QUICK_S}s`,
  read: `Stayed ${QUICK_S}s+, then left`,
  onward: 'Went to another page',
  converted: 'Converted after',
  untimed: 'Left, no timing',
};

export type View = {
  sid: string;
  key: string;
  path: string;
  ts: number;
  seconds: number | null;
  entry: boolean;
  exit: boolean;
  next: string | null;
  convertedAfter: boolean;
  outcome: Outcome;
  mobile: boolean;
  target: boolean;
};

export function viewsOf(stories: Story[], catalog=KEY_PAGES): View[] {
  const out: View[] = [];
  for (const s of stories) {
    const pages = s.steps.filter((x): x is Extract<Story['steps'][number], { kind: 'page' }> => x.kind === 'page');
    const convAt = s.steps.filter((x) => x.kind === 'event' && x.conversion).map((x) => Date.parse(x.ts));
    const mobile = /mobile|tablet|ios|android/i.test(s.who.device ?? '');
    const target = s.who.segment === 'target';
    pages.forEach((p, i) => {
      const ts = Date.parse(p.ts);
      const exit = i === pages.length - 1;
      const next = exit ? null : pages[i + 1]!.path;
      const convertedAfter = convAt.some((c) => c >= ts - 1000);
      const seconds = p.seconds;
      const outcome: Outcome = convertedAfter ? 'converted' : !exit ? 'onward' : seconds == null ? 'untimed' : seconds < QUICK_S ? 'quick' : 'read';
      out.push({ sid: s.sid, key: pageKey(p.path,catalog), path: p.path, ts, seconds, entry: i === 0, exit, next, convertedAfter, outcome, mobile, target });
    });
  }
  return out;
}

export type PageStat = {
  key: string;
  label: string;
  views: number;
  visits: number;
  entries: number;
  outcomes: Record<Outcome, number>;
  medianSeconds: number | null;
  next: Array<[string, number]>;
  mobile: { views: number; quick: number };
  desktop: { views: number; quick: number };
  paths: Array<[string, number]>;
};

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

function count<T>(xs: T[], f: (x: T) => string | null): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const x of xs) {
    const k = f(x);
    if (k != null) m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m].sort((a, b) => b[1] - a[1]);
}

export function pageStats(views: View[], catalog=KEY_PAGES): PageStat[] {
  const by = new Map<string, View[]>();
  for (const v of views) {
    const l = by.get(v.key);
    if (l) l.push(v);
    else by.set(v.key, [v]);
  }
  return [...by].map(([key, vs]) => {
    const outcomes: Record<Outcome, number> = { quick: 0, read: 0, onward: 0, converted: 0, untimed: 0 };
    for (const v of vs) outcomes[v.outcome]++;
    const m = vs.filter((v) => v.mobile);
    const d = vs.filter((v) => !v.mobile);
    return {
      key,
      label: keyLabel(key,catalog),
      views: vs.length,
      visits: new Set(vs.map((v) => v.sid)).size,
      entries: vs.filter((v) => v.entry).length,
      outcomes,
      medianSeconds: median(vs.map((v) => v.seconds).filter((x): x is number => x != null)),
      next: count(vs, (v) => (v.next && pageKey(v.next,catalog) !== key ? keyLabel(pageKey(v.next,catalog),catalog) : null)),
      mobile: { views: m.length, quick: m.filter((v) => v.outcome === 'quick').length },
      desktop: { views: d.length, quick: d.filter((v) => v.outcome === 'quick').length },
      paths: count(vs, (v) => v.path),
    };
  });
}

export type Strip = { path: string; n: number; sections: Array<{ order: number; key: string; label: string; seen_share: number; median_seconds: number | null }> };

/** One data-derived sentence. No adjectives the numbers do not support. */
export function verdict(p: PageStat, strip?: Strip | null): string {
  if (p.views < MIN_VIEWS) return `Too few views to judge (${p.views}).`;
  const o = p.outcomes;
  const modes: Array<[Outcome, number, string]> = [
    ['quick', o.quick, `${o.quick} of ${p.views} left within ${QUICK_S}s`],
    ['read', o.read, `${o.read} of ${p.views} stayed ${QUICK_S}s or more, then left`],
    ['onward', o.onward, `${o.onward} of ${p.views} went on${p.next[0] ? `, most to ${p.next[0][0]}` : ''}`],
    ['converted', o.converted, `${o.converted} of ${p.views} led to a conversion`],
    ['untimed', o.untimed, `${o.untimed} of ${p.views} left with no timing`],
  ];
  modes.sort((a,b)=>b[1]-a[1]);
  const lead=modes[0]!;
  const second=modes.find((m)=>m[0]!==lead[0] && m[0]!=='converted' && m[1]/p.views>=0.2);
  const conv=lead[0]==='converted'?null:o.converted?`${o.converted} led to a conversion`:'none led to a conversion';
  let s=[lead[2],second?.[2],conv].filter(Boolean).join('; ')+'.';
  // Section reach only when the sample comes from this page's own views.
  if (strip && strip.n >= 5 && strip.n <= p.views && strip.sections.length > 1) {
    const last = strip.sections[strip.sections.length - 1]!;
    s += ` ${Math.round(last.seen_share * strip.n)} of ${strip.n} tracked views reached ${last.label}.`;
  }
  return s;
}

// ---- paths -------------------------------------------------------------------------------

export type PathRow = { steps: string[]; end: string; count: number; sids: string[]; id:string };

const dedupe = (xs: string[]) => xs.filter((x, i) => x !== xs[i - 1]);

export function paths(stories: Story[], catalog=KEY_PAGES): { converting: PathRow[]; convertingTotal: number; leaving: PathRow[]; leavingTotal: number } {
  const conv = new Map<string, PathRow>();
  const leave = new Map<string, PathRow>();
  let ct = 0;
  let lt = 0;
  for (const s of stories) {
    const firstConv = s.steps.find((x) => x.kind === 'event' && x.conversion);
    const pages = s.steps.filter((x) => x.kind === 'page') as Array<Extract<Story['steps'][number], { kind: 'page' }>>;
    if (!pages.length) continue;
    if (firstConv && firstConv.kind === 'event') {
      ct++;
      const before = dedupe(pages.filter((p) => Date.parse(p.ts) <= Date.parse(firstConv.ts) + 1000).map((p) => keyLabel(pageKey(p.path,catalog),catalog))).slice(-3);
      const key = `${before.join('>')}|${firstConv.label}`;
      const r = conv.get(key) ?? { steps: before, end: firstConv.label, count: 0, sids: [],id:JSON.stringify(["convert",before,firstConv.label]) };
      r.count++;
      r.sids.push(s.sid);
      conv.set(key, r);
    } else {
      lt++;
      const last = pages[pages.length - 1]!;
      const trail = dedupe(pages.map((p) => keyLabel(pageKey(p.path,catalog),catalog))).slice(-2);
      const end = last.seconds == null ? 'Left' : last.seconds < QUICK_S ? `Left within ${QUICK_S}s` : `Left after ${secs(last.seconds)}`;
      const bucket = last.seconds == null ? 'Left' : last.seconds < QUICK_S ? 'quick' : last.seconds < 60 ? 'under a minute' : 'a minute or more';
      const key = `${trail.join('>')}|${bucket}`;
      const r = leave.get(key) ?? { steps: trail, end: bucket === 'quick' ? `Left within ${QUICK_S}s` : bucket === 'Left' ? end : `Left after ${bucket}`, count: 0, sids: [],id:JSON.stringify(["leave",trail,bucket]) };
      r.count++;
      r.sids.push(s.sid);
      leave.set(key, r);
    }
  }
  const sort = (m: Map<string, PathRow>) => [...m.values()].sort((a, b) => b.count - a.count);
  return { converting: sort(conv), convertingTotal: ct, leaving: sort(leave), leavingTotal: lt };
}

// ---- before / after ----------------------------------------------------------------------

export type Side = { views: number; visits: number; quickVisits: number; converted: number; medianSeconds: number | null };
export type Compare = { key: string; label: string; before: Side; after: Side; verdict: string; tone: 'better' | 'worse' | 'same' | 'unknown'; days: number };

/** Per visit: did any view of this page in the visit end it within 10 s. Visits are the independent unit. */
function side(vs: View[]): Side {
  const bySid = new Map<string, View[]>();
  for (const v of vs) bySid.set(v.sid, [...(bySid.get(v.sid) ?? []), v]);
  return {
    views: vs.length,
    visits: bySid.size,
    quickVisits: [...bySid.values()].filter((l) => l.some((v) => v.outcome === 'quick')).length,
    converted: [...bySid.values()].filter((l) => l.some((v) => v.outcome === 'converted')).length,
    medianSeconds: median(vs.map((v) => v.seconds).filter((x): x is number => x != null)),
  };
}

/** Two-proportion z. */
export function z(a: number, n: number, b: number, m: number): number {
  if (!n || !m) return 0;
  const p = (a + b) / (n + m);
  const se = Math.sqrt(p * (1 - p) * (1 / n + 1 / m));
  return se === 0 ? 0 : (b / m - a / n) / se;
}

/** Equal windows on both sides: the "after" side is cut at now, and "before" is cut to match. */
export function compareAround(views: View[], at: number, days: number, keys: string[], until = Date.now(), catalog=KEY_PAGES): Compare[] {
  const span = Math.max(0, Math.min(days * DAY, until - at));
  const lo = at - span;
  const hi = at + span;
  const shownDays = Math.max(1, Math.round(span / DAY));
  return keys.map((key) => {
    const vs = views.filter((v) => v.key === key);
    const before = side(vs.filter((v) => v.ts >= lo && v.ts < at));
    const after = side(vs.filter((v) => v.ts >= at && v.ts < hi));
    let verdict: string;
    let tone: Compare['tone'] = 'unknown';
    if (before.visits < MIN_COMPARE || after.visits < MIN_COMPARE) {
      verdict = `Too few visits to tell (${before.visits} before, ${after.visits} after; ${MIN_COMPARE} each needed).`;
    } else {
      const zz = z(before.quickVisits, before.visits, after.quickVisits, after.visits);
      const desc = `${before.quickVisits} of ${before.visits} visits left within ${QUICK_S}s before, ${after.quickVisits} of ${after.visits} after`;
      if (Math.abs(zz) < 1.96) {
        verdict = `No clear change: ${desc}.`;
        tone = 'same';
      } else if (zz < 0) {
        verdict = `Fewer left fast: ${desc}.`;
        tone = 'better';
      } else {
        verdict = `More left fast: ${desc}.`;
        tone = 'worse';
      }
    }
    return { key, label: keyLabel(key,catalog), before, after, verdict, tone, days: shownDays };
  });
}

// ---- deploys -----------------------------------------------------------------------------

export type Deploy = { at: string; sha: string; title: string; exact: boolean; count: number; pages: string[] };

// ---- problems ----------------------------------------------------------------------------

export type Problem = { id: string; affected: number; unit: string; title: string; detail: string; href: string | null; kind: 'loss' | 'speed' | 'broken' | 'mobile' };

type QualityLike = {
  vitals: Array<{ metric: string; p75: number | null; good: number; poor: number; samples: number; mobile?: number | null; mobile_samples?: number; desktop?: number | null; desktop_samples?: number }>;
  vitals_by_page: Array<{ path: string; lcp: number | null; inp?: number | null; loads: number }>;
  errors?: Array<{ message?: string; key?: string; count?: number; visits?: number; page?: string; path?: string }>;
  not_found?: Array<{ path?: string; key?: string; visits?: number; count?: number; internal?: number | boolean; from?: string; referrers?: Array<{ key: string; visits: number }> }>;
};

export function problems(stats: PageStat[], q: QualityLike | null): Problem[] {
  const out: Problem[] = [];
  for (const p of stats) {
    if (p.outcomes.quick >= 10 && p.outcomes.quick / p.views >= 0.25) {
      out.push({
        id: `quick:${p.key}`,
        affected: p.outcomes.quick,
        unit: 'views',
        kind: 'loss',
        title: `${p.label}: ${p.outcomes.quick} of ${p.views} views left within ${QUICK_S}s`,
        detail: `Median time on page ${secs(p.medianSeconds)}.`,
        href: `#/site/page?p=${encodeURIComponent(p.key)}`,
      });
    }
    const m = p.mobile;
    const d = p.desktop;
    // Only a gap that is unlikely to be chance: 6+ fast phone exits and a one-sided z of 1.65.
    if (m.views >= 8 && d.views >= 8 && m.quick >= 6 && z(d.quick, d.views, m.quick, m.views) >= 1.65) {
      out.push({
        id: `mobile:${p.key}`,
        affected: m.quick,
        unit: 'phone views',
        kind: 'mobile',
        title: `${p.label} on phones: ${m.quick} of ${m.views} left within ${QUICK_S}s`,
        detail: `On desktop ${d.quick} of ${d.views}. Check the layout at phone width.`,
        href: `#/site/page?p=${encodeURIComponent(p.key)}`,
      });
    }
  }
  for (const v of q?.vitals_by_page ?? []) {
    if ((v.lcp ?? 0) > 2500 && v.loads >= 5) {
      out.push({
        id: `lcp:${v.path}`,
        affected: Math.max(1, Math.round(v.loads * 0.25)),
        unit: 'slow loads',
        kind: 'speed',
        title: `${pageLabel(v.path)}: main content shows after ${((v.lcp ?? 0) / 1000).toFixed(1)} s for 1 in 4 loads`,
        detail: `The slowest quarter of ${v.loads} measured loads. Under 2.5 s is the bar.`,
        href: `#/site/page?p=${encodeURIComponent(pageKey(v.path))}`,
      });
    }
  }
  for (const n of q?.not_found ?? []) {
    const visits = n.visits ?? n.count ?? 0;
    const path = n.path ?? n.key ?? '?';
    out.push({
      id: `404:${path}`,
      affected: visits,
      unit: 'visits',
      kind: 'broken',
      title: `Page not found: ${path}`,
      detail: n.referrers?.length ? `From ${n.referrers.slice(0, 3).map((r) => `${r.key} (${r.visits})`).join(', ')}` : n.from ? `From ${n.from}` : n.internal ? 'From our own links' : 'Referrer unknown',
      href: null,
    });
  }
  for (const e of q?.errors ?? []) {
    out.push({
      id: `err:${e.message ?? e.key}`,
      affected: e.visits ?? e.count ?? 0,
      unit: 'visits',
      kind: 'broken',
      title: `Script error: ${(e.message ?? e.key ?? 'unknown').slice(0, 90)}`,
      detail: e.page ?? e.path ?? '',
      href: null,
    });
  }
  return out.sort((a, b) => b.affected - a.affected);
}

/** Pages a list of changed repo files touches. Shared code counts as site-wide. */
/** Commits that change tracking, staff tools or CI, not what visitors see. */
export type DeployMapping={ignore_titles?:string[];ignore_files?:string[];file_pages?:Array<{prefix:string;page:string}>};
export function pagesFromFiles(files:string[],title='',mapping:DeployMapping={}):string[] {
  if((mapping.ignore_titles??[]).some(x=>x.startsWith('^')?title.toLowerCase().startsWith(x.slice(1).toLowerCase()):title.toLowerCase().includes(x.toLowerCase())))return [];
  const out=new Set<string>();
  for(const file of files) {
    if(mapping.ignore_files?.some(x=>file.includes(x)))continue;
    const configured=mapping.file_pages?.find(x=>x.prefix.startsWith('*')?file.includes(x.prefix.slice(1)):file.startsWith(x.prefix));
    if(configured){out.add(configured.page);continue;}
    if(!/^(src|app|pages|public)\//.test(file)||/\.test\.|\/api\//.test(file))continue;
    const app=file.match(/^(?:src\/)?app\/(.*)page\.[jt]sx?$/);
    if(app){const route='/'+app[1]!.replace(/\([^)]*\)\//g,'').replace(/\/$/,'');out.add(route.includes('[')?'site-wide':route);}
    else out.add('site-wide');
  }
  return [...out];
}
