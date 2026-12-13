import { errorSubject } from './insight-identity.js';
import type { DossierConfig } from '../config.js';
import type { Db } from '../db.js';
import type { FunnelDef, Site } from '../sites.js';
import { normPath } from './channel.js';
import { addDays, buckets, dayKey, dayStart, hourKey, resolveWindow, type RangeKey, type Window } from './range.js';
import { countBy, groupBy, median, quantile, rating, ratio, VITAL_NAMES, VITALS, type VitalName } from './stats.js';
import { CONTACT_CONVERSIONS, qualityPopulation, firstSessionAt, HUMAN_TIERS, loadVisits, trackingSince, unattachedGoals, type Visit, type VisitQuery } from './visits.js';

export const homeCountries = (site: Site) => (site.settings.home_countries ? site.settings.home_countries.split(',') : []);
/** `labels` entries `source:<code>` -> label, keyed by the lowercase code (e.g. an email signature's utm_campaign). */
export const sourceLabels = (site: Site) =>
  Object.fromEntries(Object.entries(site.settings.labels ?? {}).filter(([k]) => k.startsWith('source:')).map(([k, v]) => [k.slice(7).toLowerCase(), v]));
export const networkAllow = (site: Site) => (site.settings.network_allow ? site.settings.network_allow.split(',').map(Number) : []);
import { segmentCatalog, segmentFacts, targetSegments, WHO_LABELS, whoSegment } from './segments.js';
import { prospectLens } from './prospects.js';

/** Load visits and keep the selected segment. Unsegmented aggregates may skip prospect names. */
export async function loadSegment(
  db: Db,
  o: Pick<ReportOpts, 'segment' | 'site' | 'quality'>,
  q: VisitQuery,
  { prospects = true }: { prospects?: boolean } = {},
) {
  const [loaded, lens] = await Promise.all([
    loadVisits(db, { homeCountries: homeCountries(o.site), networkAllow: networkAllow(o.site), sourceLabels: sourceLabels(o.site), ...q }),
    o.segment || prospects ? prospectLens(db, o.site) : null,
  ]);
  if (lens) for (const v of loaded.visits) v.prospect = lens.sids.get(v.sid) ?? null;
  const res={...loaded,visits:filterQuality(loaded.visits,o.quality,q.includeBots)};
  if (!o.segment) return res;
  const seg = segmentCatalog(targetSegments(o.site.settings)).find((s) => s.key === o.segment);
  if (!seg) return { ...res, visits: [] };
  return { ...res, visits: res.visits.filter((v) => seg.test(segmentFacts(v))) };
}

export function filterQuality(visits:Visit[],quality:ReportOpts['quality']='humans',includeBots=false) {
  return visits.filter((v)=>(includeBots||!v.isBot) && (quality==='all'||(quality==='engaged'?v.tier==='engaged'||v.tier==='converted':HUMAN_TIERS.has(v.tier)||(v.isBot&&includeBots))));
}

/**
 * Site analytics views. Each exported function answers one dashboard tab for one site,
 * range and filter set. Definitions (shown as hover help in the dashboard):
 *
 * - Visit: a session (30 minutes of inactivity ends it).
 * - People: distinct visitor ids. Cookieless visitors get a new id each day, so a returning
 *   anonymous visitor counts once per day.
 * - Page view: a page load, or an in-app navigation to another page.
 * - Engaged time: time the page was the visible tab while the visitor was active.
 * - Bounce: a single page view with under 10 s engaged time (or no timing).
 * - Engaged visit: 10 s+ engaged time or 2+ page views.
 * - Conversion: a configured goal event (browser or server), or a phone/email link click.
 *   Each type counts once per visit.
 */

export type ReportOpts = {
  siteId: string;
  site: Site;
  config: DossierConfig;
  range: RangeKey;
  host: string | null;
  includeBots: boolean;
  includeStaff: boolean;
  /** Segment key (see segments.ts `segmentCatalog`); null = everyone. */
  segment?: string | null;
  /** Quality filter: likely humans (default), every visit, or engaged visits only. */
  quality?: 'humans' | 'all' | 'engaged';
  /** Test hook: cap on detail rows per load (default in visits.ts). */
  maxKeptEvents?: number;
  now?: Date;
};

const LIMIT = 200;
const BOUNCE_SECONDS = 10;

const isBounce = (v: Visit) => v.views.length <= 1 && (v.engaged == null || v.engaged < BOUNCE_SECONDS);
const isEngaged = (v: Visit) => (v.engaged ?? 0) >= BOUNCE_SECONDS || v.views.length >= 2;
const converted = (v: Visit) => v.conversions.size > 0;

async function setup(db: Db, o: ReportOpts) {
  const now = o.now ?? new Date();
  const first = await firstSessionAt(db, o.siteId);
  const w = resolveWindow(o.range, o.site.settings.timezone, now, first);
  const base: Omit<VisitQuery, 'from' | 'to'> = {
    siteId: o.siteId,
    includeBots: o.includeBots,
    includeStaff: o.includeStaff,
    host: o.host,
    goals: o.config.goals,
    ownHosts: o.site.hosts,
    tz: w.tz,
    ...(o.maxKeptEvents ? { maxKeptEvents: o.maxKeptEvents } : {}),
  };
  const labels = new Map<string, string>([...o.config.goals.map((g): [string, string] => [g.name, g.label]), ...Object.entries(CONTACT_CONVERSIONS)]);
  return { w, base, first, labels };
}

function windowInfo(w: Window, first: Date | null, truncated: boolean) {
  return {
    range: w.range,
    tz: w.tz,
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    hourly: w.hourly,
    prev: w.prev ? { from: w.prev.from.toISOString(), to: w.prev.to.toISOString() } : null,
    first_data: first?.toISOString() ?? null,
    truncated,
  };
}

// ---- KPIs --------------------------------------------------------------------

export type Kpis = {
  visits: number;
  people: number;
  pageviews: number;
  median_engaged: number | null;
  bounce_rate: number | null;
  conversions: number;
  conversion_rate: number | null;
  engaged_rate: number | null;
};

export function kpis(visits: Visit[], orphans = 0): Kpis {
  const timed = visits.filter((v) => v.engaged != null).map((v) => v.engaged!);
  return {
    visits: visits.length,
    people: new Set(visits.map((v) => v.vid)).size,
    pageviews: visits.reduce((n, v) => n + v.views.length, 0),
    median_engaged: median(timed),
    bounce_rate: ratio(visits.filter(isBounce).length, visits.length),
    conversions: visits.reduce((n, v) => n + v.conversions.size, 0) + orphans,
    conversion_rate: ratio(visits.filter(converted).length, visits.length),
    engaged_rate: ratio(visits.filter(isEngaged).length, visits.length),
  };
}

// ---- per page ------------------------------------------------------------------

type PageAcc = {
  path: string;
  views: number;
  sids: Set<string>;
  entries: number;
  bounces: number;
  exits: number;
  active: number[];
  scroll: number[];
  assisted: number;
  convHere: number;
  entryConversions: number;
};

export function pageStats(visits: Visit[]): Map<string, PageAcc> {
  const pages = new Map<string, PageAcc>();
  const get = (path: string) => {
    let p = pages.get(path);
    if (!p) {
      p = { path, views: 0, sids: new Set(), entries: 0, bounces: 0, exits: 0, active: [], scroll: [], assisted: 0, convHere: 0, entryConversions: 0 };
      pages.set(path, p);
    }
    return p;
  };
  for (const v of visits) {
    v.views.forEach((pv, i) => {
      const p = get(pv.path);
      p.views++;
      p.sids.add(v.sid);
      if (pv.active != null) p.active.push(pv.active);
      if (pv.scroll != null) p.scroll.push(pv.scroll);
      if (i === 0) {
        p.entries++;
        if (isBounce(v)) p.bounces++;
        if (converted(v)) p.entryConversions++;
      }
      if (i === v.views.length - 1) p.exits++;
    });
    if (converted(v)) for (const path of new Set(v.views.map((x) => x.path))) get(path).assisted++;
    for (const c of v.conversions.values()) get(c.page).convHere++;
  }
  return pages;
}

export function pageRow(p: PageAcc) {
  return {
    path: p.path,
    views: p.views,
    visits: p.sids.size,
    entries: p.entries,
    exits: p.exits,
    bounce_rate: ratio(p.bounces, p.entries),
    exit_rate: ratio(p.exits, p.views),
    median_engaged: median(p.active),
    avg_scroll: p.scroll.length ? p.scroll.reduce((a, b) => a + b, 0) / p.scroll.length : null,
    median_scroll: median(p.scroll),
    reached_75: ratio(p.scroll.filter((s) => s >= 75).length, p.scroll.length),
    assisted: p.assisted,
    conversions_here: p.convHere,
    entry_conversion_rate: ratio(p.entryConversions, p.entries),
  };
}

// ---- sections ---------------------------------------------------------------------

/** Section attention for one page: sections in page order with reach, drop-off and time. */
export function sectionData(visits: Visit[], path: string) {
  let n = 0;
  const acc = new Map<string, { key: string; label: string | null; seen: number; seconds: number[]; total: number; pos: number; posN: number }>();
  for (const v of visits) {
    for (const pv of v.views) {
      if (pv.path !== path || !pv.sections?.length) continue;
      n++;
      pv.sections.forEach((d, i) => {
        let a = acc.get(d.key);
        if (!a) {
          a = { key: d.key, label: null, seen: 0, seconds: [], total: 0, pos: 0, posN: 0 };
          acc.set(d.key, a);
        }
        if (d.label) a.label = d.label;
        // List order is the order the reader reached the sections: a proxy for page position.
        a.pos += i / Math.max(1, pv.sections!.length - 1);
        a.posN++;
        if (d.seconds > 0) {
          a.seen++;
          a.seconds.push(d.seconds);
          a.total += d.seconds;
        }
      });
    }
  }
  if (!n) return null;
  const total = [...acc.values()].reduce((s, a) => s + a.total, 0);
  const list = [...acc.values()]
    .map((a) => ({ ...a, position: a.pos / a.posN }))
    .sort((a, b) => a.position - b.position)
    .slice(0, 40);
  let prev: number | null = null;
  return {
    n,
    sections: list.map((a, i) => {
      const share = a.seen / n;
      const change = prev == null ? null : share - prev;
      prev = share;
      return {
        order: i + 1,
        key: a.key,
        label: a.label ?? a.key,
        seen_share: share,
        change,
        median_seconds: median(a.seconds),
        attention_share: ratio(a.total, total),
      };
    }),
  };
}

function sectionPages(visits: Visit[]) {
  const counts = new Map<string, number>();
  for (const v of visits) for (const pv of v.views) if (pv.sections?.length) counts.set(pv.path, (counts.get(pv.path) ?? 0) + 1);
  return [...counts.entries()].map(([path, n]) => ({ path, n })).sort((a, b) => b.n - a.n);
}

// ---- events: forms, errors, 404s, vitals ------------------------------------------------

export const QUALITY_EVENTS = ['web_vitals', 'js_error', 'not_found'];
export const FORM_EVENTS = ['form_start', 'form_submit', 'form_invalid'];
export const CHAT_STEPS: Array<[string, string]> = [
  ['chat_click', 'Clicked chat'],
  ['chat_ready', 'Widget loaded'],
  ['chat_open', 'Opened'],
  ['chat_start', 'Conversation started'],
  ['chat_message', 'Visitor message'],
  ['chat_reply', 'Reply shown'],
];
const CHAT_EVENTS = [...CHAT_STEPS.map(([t]) => t), 'chat_fail'];

function forms(visits: Visit[]) {
  const acc = new Map<string, { form: string; started: Set<string>; submitted: Set<string>; invalid: Set<string>; converted: Set<string> }>();
  const before: number[] = [];
  for (const v of visits) {
    for (const e of v.events) {
      if (!FORM_EVENTS.includes(e.type)) continue;
      const form = String(e.data?.form ?? 'form').slice(0, 60);
      let a = acc.get(form);
      if (!a) {
        a = { form, started: new Set(), submitted: new Set(), invalid: new Set(), converted: new Set() };
        acc.set(form, a);
      }
      if (e.type === 'form_start') {
        a.started.add(v.sid);
        const engagedMs = Number(e.data?.engaged_ms);
        if (Number.isFinite(engagedMs)) before.push(engagedMs / 1000);
      } else if (e.type === 'form_submit') a.submitted.add(v.sid);
      else a.invalid.add(v.sid);
      if (converted(v)) a.converted.add(v.sid);
    }
  }
  return {
    median_engaged_before_start: median(before),
    forms: [...acc.values()]
      .map((a) => ({
        form: a.form,
        started: a.started.size,
        submitted: a.submitted.size,
        invalid: a.invalid.size,
        converted: a.converted.size,
        submit_rate: ratio([...a.submitted].filter((s) => a.started.has(s)).length, a.started.size),
        abandon_rate: a.started.size ? 1 - [...a.submitted].filter((s) => a.started.has(s)).length / a.started.size : null,
      }))
      .sort((a, b) => b.started - a.started || b.submitted - a.submitted),
  };
}

export function errors(visits: Visit[]) {
  const acc = new Map<string, { message: string; source: string; count: number; sids: Set<string>; pages: Map<string, number>; last: number }>();
  for (const v of visits) {
    for (const e of v.events) {
      if (e.type !== 'js_error') continue;
      const message = String(e.data?.message ?? 'Unknown error').slice(0, 300);
      const source = e.data?.source ? `${String(e.data.source).slice(0, 120)}${e.data.line != null ? `:${e.data.line}` : ''}` : e.data?.unhandled ? 'unhandled rejection' : '';
      const key = `${message}\n${source}`;
      let a = acc.get(key);
      if (!a) {
        a = { message, source, count: 0, sids: new Set(), pages: new Map(), last: 0 };
        acc.set(key, a);
      }
      a.count++;
      a.sids.add(v.sid);
      a.pages.set(e.page, (a.pages.get(e.page) ?? 0) + 1);
      a.last = Math.max(a.last, e.ts);
    }
  }
  return [...acc.values()]
    .map((a) => ({
      message: a.message,
      source: a.source,
      count: a.count,
      visits: a.sids.size,
      top_page: [...a.pages.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null,
      last: new Date(a.last).toISOString(),
    }))
    .sort((a, b) => b.visits - a.visits || b.count - a.count)
    .slice(0, LIMIT);
}

export function notFound(visits: Visit[]) {
  const acc = new Map<string, { path: string; from: string; internal: boolean; hits: number; sids: Set<string>; last: number }>();
  for (const v of visits) {
    for (const e of v.events) {
      if (e.type !== 'not_found') continue;
      const path = normPath(String(e.data?.path ?? e.page));
      const ref = typeof e.data?.referrer === 'string' ? e.data.referrer : null;
      const internal = ref === 'internal';
      const from = internal ? 'internal link' : ref ? ref.replace(/^www\./, '') : 'direct / unknown';
      const key = `${path}\n${from}`;
      let a = acc.get(key);
      if (!a) {
        a = { path, from, internal, hits: 0, sids: new Set(), last: 0 };
        acc.set(key, a);
      }
      a.hits++;
      a.sids.add(v.sid);
      a.last = Math.max(a.last, e.ts);
    }
  }
  return [...acc.values()]
    .map((a) => ({ path: a.path, from: a.from, internal: a.internal, hits: a.hits, visits: a.sids.size, last: new Date(a.last).toISOString() }))
    .sort((a, b) => b.hits - a.hits)
    .slice(0, LIMIT);
}

export const VITALS_MIN_SAMPLES = 10;

type VitalSample = { metric: VitalName; value: number; path: string; device: string };

export function vitalSamples(visits: Visit[]): VitalSample[] {
  const out: VitalSample[] = [];
  for (const v of visits) {
    const device = v.device.type === 'desktop' ? 'desktop' : 'mobile';
    for (const e of v.events) {
      if (e.type !== 'web_vitals' || !e.data) continue;
      const path = normPath(typeof e.data.path === 'string' ? e.data.path : e.page);
      for (const m of VITAL_NAMES) {
        const value = Number(e.data[m.toLowerCase()]);
        if (Number.isFinite(value) && value >= 0) out.push({ metric: m, value, path, device });
      }
    }
  }
  return out;
}

export function vitalSummary(samples: VitalSample[]) {
  return VITAL_NAMES.map((m) => {
    const all = samples.filter((s) => s.metric === m);
    if (!all.length) return null;
    const p75 = (list: VitalSample[]) => quantile(list.map((s) => s.value), 0.75);
    const mobile = all.filter((s) => s.device === 'mobile');
    const desktop = all.filter((s) => s.device === 'desktop');
    return {
      metric: m,
      good: VITALS[m][0],
      poor: VITALS[m][1],
      p75: p75(all),
      // A rating from a handful of page loads is noise: rate only from VITALS_MIN_SAMPLES up.
      rating: all.length >= VITALS_MIN_SAMPLES ? rating(m, p75(all)) : null,
      mobile: p75(mobile),
      mobile_samples: mobile.length,
      desktop: p75(desktop),
      desktop_samples: desktop.length,
      good_share: ratio(all.filter((s) => s.value <= VITALS[m][0]).length, all.length),
      samples: all.length,
    };
  }).filter((x): x is NonNullable<typeof x> => x != null);
}

export function vitalsByPage(samples: VitalSample[]) {
  const byPage = groupBy(samples, (s) => s.path);
  return [...byPage.entries()]
    .map(([path, list]) => {
      const p = (m: VitalName) => quantile(list.filter((s) => s.metric === m).map((s) => s.value), 0.75);
      return {
        path,
        lcp: p('LCP'),
        inp: p('INP'),
        cls: p('CLS'),
        fcp: p('FCP'),
        ttfb: p('TTFB'),
        loads: Math.max(...VITAL_NAMES.map((m) => list.filter((s) => s.metric === m).length)),
      };
    })
    .sort((a, b) => b.loads - a.loads)
    .slice(0, LIMIT);
}

// ---- insights ------------------------------------------------------------------------

export type Insight = { key?:string; score: number; bad: boolean; category: string; tab: string; html: string; page?: string };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pctS = (v: number | null, d = 0) => (v == null ? '–' : `${(v * 100).toFixed(d)}%`);
const durS = (s: number | null) => (s == null ? '–' : s < 10 ? `${s.toFixed(1)}s` : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`);
const vfmt = (m: VitalName, v: number) => (m === 'CLS' ? v.toFixed(2) : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);

/**
 * Plain-language findings, each gated on a sample size big enough to mean something.
 * At most two per category and six overall, strongest first.
 */
export function insights(visits: Visit[], prev: Kpis | null): Insight[] {
  const out: Insight[] = [];
  const n = visits.length;
  const site = kpis(visits);
  const siteCR = site.conversion_rate ?? 0;
  const pages = pageStats(visits);

  for (const p of pages.values()) {
    const er = p.exits / p.views;
    if (p.views >= 30 && er >= 0.5) {
      const med = median(p.active);
      out.push({
        score: 40 * er + (med != null && med < 15 ? 15 : 0) + Math.min(20, p.views / 20),
        bad: true,
        category: 'Content',key:'exit:'+p.path,
        tab: 'content',
        page: p.path,
        html: `<b>${esc(p.path)}</b> ends the visit for ${pctS(er)} of its ${p.views} views${med != null ? `, median engaged time ${durS(med)}` : ''}.`,
      });
    }
    if (p.entries >= 30 && p.bounces / p.entries >= 0.7) {
      const br = p.bounces / p.entries;
      out.push({
        score: 35 * br + Math.min(20, p.entries / 20),
        bad: true,
        category: 'Landing',key:'landing:'+p.path,
        tab: 'acquisition',
        html: `${pctS(br)} of the ${p.entries} visits landing on <b>${esc(p.path)}</b> leave within 10 s without a second page.`,
      });
    }
  }

  const sources = groupBy(visits, (v) => `${v.attribution.channel}\n${v.attribution.source}`);
  const convVisits = visits.filter(converted).length;
  for (const [key, list] of sources) {
    const [channel, source] = key.split('\n') as [string, string];
    const conv = list.filter(converted).length;
    if (convVisits >= 3 && list.length >= 30 && list.length / n >= 0.1 && conv === 0) {
      out.push({
        score: 45 + Math.min(20, list.length / 10),
        bad: true,
        category: 'Acquisition',key:'source:'+key,
        tab: 'acquisition',
        html: `<b>${esc(source)}</b> (${esc(channel)}) brings ${pctS(list.length / n)} of visits (n=${list.length}) but none converted.`,
      });
    }
    const cr = conv / list.length;
    if (list.length >= 20 && conv > 0 && cr >= 2 * siteCR && siteCR > 0) {
      out.push({
        score: 40 + Math.min(20, list.length / 10),
        bad: false,
        category: 'Acquisition',key:'source:'+key,
        tab: 'acquisition',
        html: `Visits from <b>${esc(source)}</b> convert at ${pctS(cr, 1)} (n=${list.length}) vs ${pctS(siteCR, 1)} site-wide. Worth more of this traffic.`,
      });
    }
  }

  for (const { path, n: reports } of sectionPages(visits)) {
    if (reports < 30) continue;
    const d = sectionData(visits, path);
    if (!d) continue;
    let worst: { i: number; change: number } | null = null;
    d.sections.forEach((s, i) => {
      if (s.change != null && (!worst || s.change < worst.change)) worst = { i, change: s.change };
    });
    const w = worst as { i: number; change: number } | null;
    if (w && w.change <= -0.2) {
      const above = d.sections[w.i - 1]!;
      const at = d.sections[w.i]!;
      out.push({
        score: 45 + Math.min(25, (-100 * w.change) / 2),
        bad: true,
        category: 'Attention',key:'section:'+path+':'+at.key,
        tab: 'content',
        page: path,
        html: `On <b>${esc(path)}</b>, ${pctS(above.seen_share)} see “${esc(above.label)}” but only ${pctS(at.seen_share)} reach “${esc(at.label)}” (n=${d.n}).`,
      });
    }
  }

  for (const f of forms(visits).forms) {
    if (f.started >= 10 && f.abandon_rate != null && f.abandon_rate >= 0.5) {
      out.push({
        score: 40 + 40 * f.abandon_rate,
        bad: true,
        category: 'Forms',key:'form:'+f.form,
        tab: 'funnels',
        html: `The <b>${esc(f.form)}</b> form is abandoned by ${pctS(f.abandon_rate)} of visitors who start it (n=${f.started}).`,
      });
    }
  }

  const internal404 = new Map<string, number>();
  for (const r of notFound(visits)) if (r.internal) internal404.set(r.path, (internal404.get(r.path) ?? 0) + r.hits);
  for (const [path, hits] of internal404) {
    if (hits >= 3) out.push({ score: 45 + hits, bad: true, category: 'Broken link',key:'broken:'+path,page:path, tab: 'quality', html: `<b>${esc(path)}</b> returned 404 ${hits} times from links on the site's own pages.` });
  }
  for (const e of errors(visits)) {
    if (e.visits >= 5) out.push({ score: 35 + Math.min(25, e.visits), bad: true, category: 'Errors',key:'error:'+errorSubject(e.message), tab: 'quality', html: `JS error in ${e.visits} visits: <b>${esc(e.message.slice(0, 90))}</b>` });
  }

  const samples = vitalSamples(visits);
  for (const m of ['LCP', 'INP', 'CLS'] as VitalName[]) {
    for (const [key, list] of groupBy(samples.filter((s) => s.metric === m), (s) => `${s.path}\n${s.device}`)) {
      if (list.length < 20) continue;
      const p75 = quantile(list.map((s) => s.value), 0.75)!;
      if (p75 <= VITALS[m][1]) continue;
      const [path, device] = key.split('\n') as [string, string];
      out.push({
        score: 45 + Math.min(25, list.length / 10),
        bad: true,
        category: 'Speed',key:'vital:'+m+':'+path+':'+device,
        tab: 'quality',
        html: `${device === 'mobile' ? 'Mobile' : 'Desktop'} ${m} p75 is <b>${vfmt(m, p75)}</b> on <b>${esc(path)}</b> (n=${list.length}), rated poor.`,
      });
    }
  }

  if (prev && n >= 50 && prev.visits >= 50 && Math.abs(n - prev.visits) / prev.visits >= 0.3) {
    const change = Math.abs(n - prev.visits) / prev.visits;
    out.push({
      score: 30 + Math.min(30, (100 * change) / 5),
      bad: n < prev.visits,
      category: 'Traffic',key:'traffic',
      tab: 'overview',
      html: `Visits are ${n > prev.visits ? 'up' : 'down'} ${pctS(change)} vs the prior period (${n} vs ${prev.visits}).`,
    });
  }

  const mobile = visits.filter((v) => v.device.type === 'mobile');
  const desktop = visits.filter((v) => v.device.type === 'desktop');
  if (mobile.length >= 30 && desktop.length >= 30) {
    const mb = mobile.filter(isBounce).length / mobile.length;
    const db = desktop.filter(isBounce).length / desktop.length;
    if (mb - db >= 0.2) {
      out.push({
        score: 40 + (100 * (mb - db)) / 2,
        bad: true,
        category: 'Mobile',key:'mobile-bounce',
        tab: 'audience',
        html: `Mobile visits bounce ${pctS(mb)} vs ${pctS(db)} on desktop (n=${mobile.length} / ${desktop.length}).`,
      });
    }
  }

  out.sort((a, b) => b.score - a.score);
  const per = new Map<string, number>();
  const res: Insight[] = [];
  for (const x of out) {
    const c = (per.get(x.category) ?? 0) + 1;
    per.set(x.category, c);
    if (c <= 2 && res.length < 6) res.push({ ...x, score: Math.round(x.score) });
  }
  return res;
}

// ---- views ---------------------------------------------------------------------------

export function channelRows(visits: Visit[]) {
  return [...groupBy(visits, (v) => v.attribution.channel).entries()]
    .map(([channel, list]) => ({
      channel,
      visits: list.length,
      engaged_rate: ratio(list.filter(isEngaged).length, list.length),
      bounce_rate: ratio(list.filter(isBounce).length, list.length),
      conversions: list.filter(converted).length,
      conversion_rate: ratio(list.filter(converted).length, list.length),
    }))
    .sort((a, b) => b.visits - a.visits);
}

function trend(visits: Visit[], w: Window) {
  const keys = buckets(w);
  const acc = new Map(keys.map((k) => [k, { key: k, visits: 0, pageviews: 0, conversions: 0 }]));
  for (const v of visits) {
    const k = w.hourly ? hourKey(v.start, w.tz) : dayKey(v.start, w.tz);
    const a = acc.get(k);
    if (!a) continue;
    a.visits++;
    a.pageviews += v.views.length;
    a.conversions += v.conversions.size;
  }
  return [...acc.values()];
}

/**
 * Visits and conversions per bucket for the chart, with the previous period index-aligned.
 * For an hourly window (today) the keys run to the end of the day: hours still ahead are null,
 * and the previous series is the whole of yesterday, so today fills in against a full day.
 */
function series(visits: Visit[], w: Window, prevVisits: Visit[] | null, prevTo: Date | null) {
  const to = w.hourly ? new Date(dayStart(addDays(dayKey(w.from, w.tz), 1), w.tz).getTime() - 1) : w.to;
  const keys = buckets({ ...w, to });
  const key = (t: number) => (w.hourly ? hourKey(t, w.tz) : dayKey(t, w.tz));
  const count = (list: Visit[], ks: string[]) => {
    const idx = new Map(ks.map((k, i) => [k, i]));
    const v = ks.map(() => 0);
    const c = ks.map(() => 0);
    for (const x of list) {
      const i = idx.get(key(x.start));
      if (i == null) continue;
      v[i]!++;
      c[i]! += x.conversions.size;
    }
    return { v, c };
  };
  const cur = count(visits, keys);
  const nowKey = key(w.to.getTime());
  const started = (k: string) => !w.hourly || k <= nowKey;
  const prev = w.prev && prevVisits && prevTo ? count(prevVisits, buckets({ ...w, from: w.prev.from, to: prevTo })).v : null;
  return {
    hourly: w.hourly,
    keys,
    visits: keys.map((k, i) => (started(k) ? cur.v[i]! : null)),
    conversions: keys.map((k, i) => (started(k) ? cur.c[i]! : null)),
    prev: prev ? keys.map((_, i) => prev[i] ?? 0) : null,
  };
}

export async function overview(db: Db, o: ReportOpts) {
  const { w, base, first, labels } = await setup(db, o);
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to, eventTypes: [...QUALITY_EVENTS, ...FORM_EVENTS] });
  const orphans = await unattachedGoals(db, { ...base, from: w.from, to: w.to });
  const orphanTotal = [...orphans.values()].reduce((a, b) => a + b, 0);
  let prev: Kpis | null = null;
  let prevVisits: Visit[] | null = null;
  let prevTo: Date | null = null;
  if (w.prev) {
    // Today is compared with yesterday up to the same time; the chart shows all of yesterday.
    prevTo = w.hourly ? new Date(dayStart(addDays(dayKey(w.prev.from, w.tz), 1), w.tz).getTime() - 1) : w.prev.to;
    const p = await loadSegment(db, o, { ...base, from: w.prev.from, to: prevTo });
    prevVisits = p.visits;
    const cut = w.prev.to.getTime();
    const po = await unattachedGoals(db, { ...base, from: w.prev.from, to: w.prev.to });
    prev = kpis(p.visits.filter((v) => v.start <= cut), [...po.values()].reduce((a, b) => a + b, 0));
  }
  const convCounts = new Map<string, number>();
  for (const v of visits) for (const t of v.conversions.keys()) convCounts.set(t, (convCounts.get(t) ?? 0) + 1);
  const conversions = [...labels.entries()]
    .map(([type, label]) => ({ type, label, visits: convCounts.get(type) ?? 0, unattached: orphans.get(type) ?? 0 }))
    .filter((c) => c.visits || c.unattached)
    .sort((a, b) => b.visits + b.unattached - (a.visits + a.unattached));
  const pages = pageStats(visits);
  return {
    window: windowInfo(w, first, truncated),
    kpis: kpis(visits, orphanTotal),
    prev,
    trend: trend(visits, w),
    series: series(visits, w, prevVisits, prevTo),
    conversions,
    goals_configured: o.config.goals.length > 0,
    channels: channelRows(visits),
    landing: [...pages.values()]
      .filter((p) => p.entries)
      .sort((a, b) => b.entries - a.entries)
      .slice(0, LIMIT)
      .map((p) => ({ path: p.path, entries: p.entries, bounce_rate: ratio(p.bounces, p.entries) })),
    insights: insights(visits, prev),
  };
}

export async function acquisition(db: Db, o: ReportOpts) {
  const { w, base, first } = await setup(db, o);
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to });
  const row = (list: Visit[]) => ({
    visits: list.length,
    engaged_rate: ratio(list.filter(isEngaged).length, list.length),
    bounce_rate: ratio(list.filter(isBounce).length, list.length),
    conversions: list.filter(converted).length,
    conversion_rate: ratio(list.filter(converted).length, list.length),
  });
  const sources = [...groupBy(visits, (v) => `${v.attribution.channel}\n${v.attribution.source}`).entries()]
    .map(([k, list]) => {
      const [channel, source] = k.split('\n') as [string, string];
      return { channel, source, ...row(list) };
    })
    .sort((a, b) => b.visits - a.visits)
    .slice(0, LIMIT);
  const campaigns = [...groupBy(visits.filter((v) => v.attribution.campaign), (v) => {
    const c = v.attribution.campaign!;
    return [c.name, c.source, c.medium, c.content].join('\n');
  }).entries()]
    .map(([k, list]) => {
      const [name, source, medium, content] = k.split('\n') as [string, string, string, string];
      return { campaign: name, source, medium, content, ...row(list) };
    })
    .sort((a, b) => b.visits - a.visits)
    .slice(0, LIMIT);
  const landing = [...groupBy(visits, (v) => v.landing).entries()]
    .map(([path, list]) => ({ path, entries: list.length, ...row(list) }))
    .sort((a, b) => b.entries - a.entries)
    .slice(0, LIMIT);
  const landingSource = [...groupBy(visits, (v) => `${v.landing}\n${v.attribution.channel}\n${v.attribution.source}`).entries()]
    .map(([k, list]) => {
      const [path, channel, source] = k.split('\n') as [string, string, string];
      return { path, channel, source, visits: list.length, conversions: list.filter(converted).length };
    })
    .sort((a, b) => b.visits - a.visits)
    .slice(0, LIMIT);
  return { window: windowInfo(w, first, truncated), channels: channelRows(visits), sources, campaigns, landing, landing_source: landingSource };
}

export async function content(db: Db, o: ReportOpts & { sectionPage?: string | null }) {
  const { w, base, first } = await setup(db, o);
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to });
  const withSections = sectionPages(visits);
  const selected =
    (o.sectionPage && withSections.find((p) => p.path === normPath(o.sectionPage))?.path) ??
    withSections.find((p) => p.path === '/')?.path ??
    withSections[0]?.path ??
    null;
  return {
    window: windowInfo(w, first, truncated),
    section_pages: withSections.slice(0, 12),
    section_page: selected,
    sections: selected ? sectionData(visits, selected) : null,
    pages: [...pageStats(visits).values()]
      .filter((p) => p.views)
      .map(pageRow)
      .sort((a, b) => b.views - a.views)
      .slice(0, 500),
  };
}

/** One page: where visitors came from, where they went, what they clicked, attention, scroll and speed. */
export async function page(db: Db, o: ReportOpts & { path: string }) {
  const { w, base, first } = await setup(db, o);
  const path = normPath(o.path);
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to, eventTypes: ['web_vitals'], clicks: true });
  const stats = pageStats(visits).get(path);
  const from = new Map<string, number>();
  const next = new Map<string, number>();
  const scroll = [0, 0, 0, 0, 0];
  for (const v of visits) {
    v.views.forEach((pv, i) => {
      if (pv.path !== path) return;
      const source = i === 0 ? `${v.attribution.channel === 'Direct' ? 'Direct' : `${v.attribution.channel} · ${v.attribution.source}`} (entry)` : v.views[i - 1]!.path;
      from.set(source, (from.get(source) ?? 0) + 1);
      const to = v.views[i + 1]?.path ?? '(left the site)';
      next.set(to, (next.get(to) ?? 0) + 1);
      if (pv.scroll != null) scroll[pv.scroll >= 100 ? 4 : Math.min(3, Math.floor(pv.scroll / 25))]!++;
    });
  }
  const clicks = new Map<string, { label: string; target: string; type: string; clicks: number; sids: Set<string> }>();
  for (const v of visits) {
    for (const c of v.clicks) {
      if (c.page !== path) continue;
      const key = `${c.label}\n${c.target}\n${c.type}`;
      let a = clicks.get(key);
      if (!a) {
        a = { label: c.label, target: c.target, type: c.type, clicks: 0, sids: new Set() };
        clicks.set(key, a);
      }
      a.clicks++;
      a.sids.add(v.sid);
    }
  }
  const samples = vitalSamples(visits).filter((s) => s.path === path);
  const toRows = (m: Map<string, number>) => [...m.entries()].map(([k, n]) => ({ key: k, visits: n })).sort((a, b) => b.visits - a.visits).slice(0, 50);
  return {
    window: windowInfo(w, first, truncated),
    path,
    stats: stats ? pageRow(stats) : null,
    from: toRows(from),
    next: toRows(next),
    clicks: [...clicks.values()].map((c) => ({ label: c.label, target: c.target, type: c.type, clicks: c.clicks, visits: c.sids.size })).sort((a, b) => b.clicks - a.clicks).slice(0, 100),
    sections: sectionData(visits, path),
    scroll: ['0–24%', '25–49%', '50–74%', '75–99%', '100%'].map((label, i) => ({ label, views: scroll[i]! })),
    scroll_samples: scroll.reduce((a, b) => a + b, 0),
    vitals: vitalSummary(samples),
  };
}

export async function behavior(db: Db, o: ReportOpts) {
  const { w, base, first } = await setup(db, o);
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to, clicks: true });
  const clicks = new Map<string, { label: string; target: string; page: string; type: string; clicks: number; sids: Set<string> }>();
  for (const v of visits) {
    for (const c of v.clicks) {
      const key = `${c.label}\n${c.target}\n${c.page}\n${c.type}`;
      let a = clicks.get(key);
      if (!a) {
        a = { label: c.label, target: c.target, page: c.page, type: c.type, clicks: 0, sids: new Set() };
        clicks.set(key, a);
      }
      a.clicks++;
      a.sids.add(v.sid);
    }
  }
  const byTarget = (types: string[]) => {
    const m = new Map<string, { target: string; clicks: number; sids: Set<string>; pages: Set<string> }>();
    for (const v of visits)
      for (const c of v.clicks) {
        if (!types.includes(c.type)) continue;
        let a = m.get(c.target);
        if (!a) {
          a = { target: c.target, clicks: 0, sids: new Set(), pages: new Set() };
          m.set(c.target, a);
        }
        a.clicks++;
        a.sids.add(v.sid);
        a.pages.add(c.page);
      }
    return [...m.values()].map((a) => ({ target: a.target, clicks: a.clicks, visits: a.sids.size, pages: [...a.pages].slice(0, 8) })).sort((a, b) => b.clicks - a.clicks).slice(0, LIMIT);
  };
  const views = new Map<string, number>();
  const transitions = new Map<string, number>();
  const journeys = new Map<string, number>();
  for (const v of visits) {
    v.views.forEach((pv, i) => {
      views.set(pv.path, (views.get(pv.path) ?? 0) + 1);
      const nxt = v.views[i + 1];
      if (nxt) transitions.set(`${pv.path}\n${nxt.path}`, (transitions.get(`${pv.path}\n${nxt.path}`) ?? 0) + 1);
    });
    const distinct = [...new Set(v.views.map((x) => x.path))].slice(0, 3);
    if (distinct.length) journeys.set(distinct.join(' → '), (journeys.get(distinct.join(' → ')) ?? 0) + 1);
  }
  const pages = [...pageStats(visits).values()];
  return {
    window: windowInfo(w, first, truncated),
    clicks: [...clicks.values()]
      .map((c) => ({ label: c.label, target: c.target, page: c.page, type: c.type, clicks: c.clicks, visits: c.sids.size }))
      .sort((a, b) => b.clicks - a.clicks)
      .slice(0, 500),
    contact: byTarget(['phone', 'email']),
    outbound: byTarget(['outbound']),
    transitions: [...transitions.entries()]
      .map(([k, n]) => {
        const [from, to] = k.split('\n') as [string, string];
        return { from, to, times: n, share: ratio(n, views.get(from)) };
      })
      .sort((a, b) => b.times - a.times)
      .slice(0, LIMIT),
    journeys: [...journeys.entries()].map(([journey, n]) => ({ journey, visits: n })).sort((a, b) => b.visits - a.visits).slice(0, 100),
    exits: pages
      .filter((p) => p.exits)
      .map((p) => ({ path: p.path, exits: p.exits, exit_rate: ratio(p.exits, p.views), views: p.views, median_engaged: median(p.active) }))
      .sort((a, b) => b.exits - a.exits)
      .slice(0, LIMIT),
  };
}

function pageMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith('*')) return path.startsWith(normPath(pattern.slice(0, -1) || '/'));
  return path === normPath(pattern);
}

/** Visits reaching each step, in order: a step only counts when it happens after the step before. */
export function funnelCounts(visits: Visit[], def: FunnelDef) {
  const counts = def.steps.map(() => 0);
  for (const v of visits) {
    let t = -Infinity;
    for (let i = 0; i < def.steps.length; i++) {
      const s = def.steps[i]!;
      let at: number | undefined;
      if (s.page) at = v.views.find((pv) => pv.ts >= t && pageMatches(s.page!, pv.path))?.ts;
      else {
        const c = v.conversions.get(s.event!);
        const e = v.events.find((x) => x.type === s.event && x.ts >= t);
        at = e?.ts ?? (c && c.ts >= t ? c.ts : undefined);
      }
      if (at === undefined) break;
      counts[i]!++;
      t = at;
    }
  }
  return { name: def.name, total: visits.length, steps: def.steps.map((s, i) => ({ label: s.label, match: s.page ? `page ${s.page}` : `event ${s.event}`, visits: counts[i]! })) };
}

export async function funnels(db: Db, o: ReportOpts) {
  const { w, base, first } = await setup(db, o);
  const configured = o.site.settings.funnels ?? [];
  const funnelEvents = configured.flatMap((f) => f.steps.filter((s) => s.event).map((s) => s.event!));
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to, eventTypes: [...FORM_EVENTS, ...CHAT_EVENTS, ...funnelEvents] });
  const engaged = visits.filter(isEngaged);
  const chatSids = (type: string) => new Set(visits.filter((v) => v.events.some((e) => e.type === type)).map((v) => v.sid));
  const chatSteps = CHAT_STEPS.map(([type, label]) => ({ type, label, visits: chatSids(type).size }));
  const chatPages = new Map<string, { page: string; clicks: number; starts: number; fails: number }>();
  for (const v of visits)
    for (const e of v.events) {
      if (!e.type.startsWith('chat_')) continue;
      const a = chatPages.get(e.page) ?? { page: e.page, clicks: 0, starts: 0, fails: 0 };
      if (e.type === 'chat_click') a.clicks++;
      if (e.type === 'chat_start') a.starts++;
      if (e.type === 'chat_fail') a.fails++;
      chatPages.set(e.page, a);
    }
  return {
    window: windowInfo(w, first, truncated),
    site: {
      name: 'Site',
      total: visits.length,
      steps: [
        { label: 'Visits', match: 'every visit', visits: visits.length },
        { label: 'Engaged', match: '10 s+ engaged time or 2+ pages', visits: engaged.length },
        { label: 'Converted', match: 'a goal or a phone/email click', visits: engaged.filter(converted).length },
      ],
    },
    configured: configured.map((f) => funnelCounts(visits, f)),
    forms: forms(visits),
    since: await trackingSince(db, o.siteId, ['form_start', 'chat_click']),
    chat: {
      steps: chatSteps,
      fails: visits.reduce((n, v) => n + v.events.filter((e) => e.type === 'chat_fail').length, 0),
      pages: [...chatPages.values()].sort((a, b) => b.clicks - a.clicks).slice(0, 20),
    },
  };
}

function widthBucket(w: number | null): string {
  if (!w) return '(unknown)';
  if (w < 480) return '< 480 px';
  if (w < 768) return '480–767 px';
  if (w < 1024) return '768–1023 px';
  if (w < 1440) return '1024–1439 px';
  return '≥ 1440 px';
}

export async function audience(db: Db, o: ReportOpts) {
  const { w, base, first } = await setup(db, o);
  const { visits, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to });
  const dim = (key: (v: Visit) => string | null) =>
    [...groupBy(visits, (v) => key(v) ?? '(unknown)').entries()]
      .map(([value, list]) => ({
        value,
        visits: list.length,
        share: ratio(list.length, visits.length),
        bounce_rate: ratio(list.filter(isBounce).length, list.length),
        conversion_rate: ratio(list.filter(converted).length, list.length),
      }))
      // Unknown last: it is never the answer to "where are visitors from".
      .sort((a, b) => Number(a.value === '(unknown)') - Number(b.value === '(unknown)') || b.visits - a.visits)
      .slice(0, 100);
  const networks = [...groupBy(visits, (v) => v.org ?? '(unknown)').entries()]
    .map(([org, list]) => ({
      org,
      asn: list.find((v) => v.asn != null)?.asn ?? null,
      kind: WHO_LABELS[whoSegment(org === '(unknown)' ? null : org)],
      visits: list.length,
      people: new Set(list.map((v) => v.vid)).size,
      share: ratio(list.length, visits.length),
      conversion_rate: ratio(list.filter(converted).length, list.length),
      last: new Date(Math.max(...list.map((v) => v.last))).toISOString(),
    }))
    .sort((a, b) => b.visits - a.visits)
    .slice(0, LIMIT);
  return {
    window: windowInfo(w, first, truncated),
    total: visits.length,
    device: dim((v) => v.device.type),
    browser: dim((v) => v.device.browser),
    os: dim((v) => v.device.os),
    screen: dim((v) => widthBucket(v.device.width)),
    country: dim((v) => v.geo.country),
    region: dim((v) => (v.geo.region ? `${v.geo.region}${v.geo.country ? `, ${v.geo.country}` : ''}` : null)),
    city: dim((v) => (v.geo.city ? `${v.geo.city}${v.geo.region ? `, ${v.geo.region}` : ''}` : null)),
    networks,
    network_kinds: [...countBy(networks.flatMap((n) => Array(n.visits).fill(n.kind) as string[]), (k) => k).entries()].map(([kind, n]) => ({ kind, visits: n })).sort((a, b) => b.visits - a.visits),
  };
}

export async function quality(db: Db, o: ReportOpts) {
  const { w, base, first } = await setup(db, o);
  const { visits:all, truncated } = await loadSegment(db, {...o,quality:'all'}, { ...base, from: w.from, to: w.to, eventTypes: QUALITY_EVENTS });
  const visits=filterQuality(all,o.quality,o.includeBots);
  const population=qualityPopulation(all,visits);
  const samples = vitalSamples(visits);
  const hostParam = o.host;
  // Bots and team traffic are measured whatever the toggles say, so the share is always visible.
  const { rows: botRows } = await db.query<{ total: number; bots: number; bot_views: number; team: number }>(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE COALESCE(is_bot, false))::int AS bots,
            COALESCE(SUM(GREATEST(1, COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(pages) = 'array' THEN pages END), 1))) FILTER (WHERE COALESCE(is_bot, false)), 0)::int AS bot_views,
            COUNT(*) FILTER (WHERE staff AND NOT COALESCE(is_bot, false))::int AS team
       FROM sessions
      WHERE site_id = $1 AND started_at > $2::timestamptz AND started_at <= $3::timestamptz AND ($4::text IS NULL OR host = $4::text)`,
    [o.siteId, w.from.toISOString(), w.to.toISOString(), hostParam],
  );
  const { rows: botPages } = await db.query<{ page: string | null; referrer: string | null; reasons: string | null }>(
    `SELECT page, referrer, bot_reasons AS reasons FROM sessions
      WHERE site_id = $1 AND COALESCE(is_bot, false) AND started_at > $2::timestamptz AND started_at <= $3::timestamptz
        AND ($4::text IS NULL OR host = $4::text)
      ORDER BY started_at DESC LIMIT 5000`,
    [o.siteId, w.from.toISOString(), w.to.toISOString(), hostParam],
  );
  const { rows: teamRows } = await db.query<{ today: number; days: number }>(
    `SELECT COUNT(*) FILTER (WHERE day = (NOW() AT TIME ZONE 'UTC')::date)::int AS today, COUNT(*)::int AS days FROM team_networks`,
  );
  const top = (m: Map<string, number>, limit = 10) => [...m.entries()].map(([key, n]) => ({ key, visits: n })).sort((a, b) => b.visits - a.visits).slice(0, limit);
  const reasons = new Map<string, number>();
  for (const r of botPages) for (const reason of String(r.reasons ?? '').split(',').map((x) => x.trim()).filter(Boolean)) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const b = botRows[0] ?? { total: 0, bots: 0, bot_views: 0, team: 0 };
  return {
    window: windowInfo(w, first, truncated),
    vitals: vitalSummary(samples),
    vitals_by_page: vitalsByPage(samples),
    errors: errors(visits),
    not_found: notFound(visits),
    bots: {
      visits: Number(b.bots),
      share: ratio(Number(b.bots), Number(b.total)),
      page_views: Number(b.bot_views),
      landing: top(countBy(botPages, (r) => normPath(r.page))),
      referrers: top(countBy(botPages, (r) => { try { return r.referrer ? new URL(r.referrer).hostname.replace(/^www\./, '') : '(none)'; } catch { return '(none)'; } })),
      reasons: top(reasons, 12),
    },
    team: { visits: Number(b.team), networks_today: Number(teamRows[0]?.today ?? 0), network_days: Number(teamRows[0]?.days ?? 0), included: o.includeStaff },
    since: await trackingSince(db, o.siteId, QUALITY_EVENTS),
    min_samples: VITALS_MIN_SAMPLES,
    population,
  };
}

const LIVE_SKIP = /^(dossier_|section_|scroll_depth$|hover$|perf$|visit_vid$|fingerprint_ready$|link_pending$)/;

function describeEvent(type: string, data: Record<string, unknown> | null): string {
  const d = data ?? {};
  const s = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  switch (type) {
    case 'pageview':
      return s('path');
    case 'click_target':
      return [s('target'), s('host') && `→ ${s('host')}${s('path')}`].filter(Boolean).join(' ');
    case 'click_link':
      return `${s('host')}${s('path')}`;
    case 'form_start':
    case 'form_submit':
    case 'form_invalid':
      return s('form') + (type === 'form_invalid' && s('field') ? ` (${s('field')})` : '');
    case 'js_error':
      return s('message');
    case 'not_found':
      return `${s('path')}${s('referrer') ? ` from ${s('referrer')}` : ''}`;
    case 'web_vitals':
      return ['lcp', 'inp', 'cls'].filter((k) => d[k] != null).map((k) => `${k.toUpperCase()} ${d[k]}`).join(' · ');
    default:
      return Object.entries(d)
        .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
        .slice(0, 3)
        .map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`)
        .join(' · ');
  }
}

export async function live(db: Db, o: ReportOpts) {
  const now = o.now ?? new Date();
  const { base, labels } = await setup(db, o);
  const since = new Date(now.getTime() - 30 * 60_000);
  const { visits } = await loadSegment(db, o, { ...base, from: new Date(now.getTime() - 36 * 3_600_000), to: now });
  const active = visits
    .filter((v) => v.last >= since.getTime() || v.views.some((pv) => pv.ts >= since.getTime()))
    .sort((a, b) => b.last - a.last)
    .slice(0, 200)
    .map((v) => ({
      sid: v.sid,
      vid: v.vid,
      started: new Date(v.start).toISOString(),
      last_seen: new Date(Math.max(v.last, ...v.views.map((pv) => pv.ts))).toISOString(),
      landing: v.landing,
      current: v.views[v.views.length - 1]?.path ?? v.landing,
      pages: v.views.length,
      source: v.attribution.channel === 'Direct' ? 'Direct' : `${v.attribution.channel} · ${v.attribution.source}`,
      who: v.linkLabel ?? v.name,
      org: v.org,
      device: [v.device.browser, v.device.os].filter((x) => x && x !== 'Other').join(' on ') || v.device.type,
      place: [v.geo.city, v.geo.region, v.geo.country].filter(Boolean).join(', '),
      converted: [...v.conversions.keys()].map((t) => labels.get(t) ?? t),
    }));
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT e.ts, e.type, e.data, e.page, e.source, e.sid, s.device, s.geo, s.net_org, s.ipinfo
       FROM events e LEFT JOIN sessions s ON s.sid = e.sid
      WHERE e.site_id = $1 AND e.ts > $2::timestamptz AND ($3::boolean OR e.staff = false)
        AND ($4::boolean OR e.sid IS NULL OR COALESCE(s.is_bot, false) = false)
        AND ($5::text IS NULL OR s.host = $5::text)
      ORDER BY e.ts DESC LIMIT 400`,
    [o.siteId, new Date(now.getTime() - 2 * 3_600_000).toISOString(), o.includeStaff, o.includeBots, o.host],
  );
  const feed = rows
    .filter((r) => !LIVE_SKIP.test(String(r.type)))
    .slice(0, 60)
    .map((r) => {
      const device = (r.device ?? {}) as Record<string, unknown>;
      const geo = (r.geo ?? {}) as Record<string, unknown>;
      const type = String(r.type);
      return {
        ts: (r.ts instanceof Date ? r.ts : new Date(String(r.ts))).toISOString(),
        type,
        label: labels.get(type) ?? null,
        text: describeEvent(type, (r.data ?? null) as Record<string, unknown> | null).slice(0, 200),
        page: r.page ? normPath(String(r.page)) : null,
        sid: r.sid ? String(r.sid) : null,
        server: r.source === 'server',
        who: r.sid ? [device.browser && device.os ? `${device.browser} on ${device.os}` : device.type, geo.city ?? geo.country].filter(Boolean).join(' · ') : 'server',
      };
    });
  return { now: now.toISOString(), active, feed };
}
