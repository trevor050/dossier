import { pageCatalog, pageKey, paths } from '../dashboard/site.js';
import { resolvedSource } from '../dashboard/source.js';
import type { Db } from '../db.js';
import { normPath } from './channel.js';
import { filterQuality, kpis, loadSegment, pageStats, sectionData, type Kpis, type ReportOpts } from './report.js';
import { pulseCampaignLabel, pulseDeviceLabel, pulseEngaged, pulseLocalTime, pulseNetworkLabel, pulsePlaceLabel, pulseSourceLabel } from './pulse-dimensions.js';
import { resolveWindow, type Window } from './range.js';
import { HOW_LABELS, humanize, labeler, lc, segmentCatalog, segmentFacts, targetSegments, WHO_LABELS, whoSegment, type Labeler } from './segments.js';
import { prospectLens } from './prospects.js';
import { groupBy, median, ratio } from './stats.js';
import { CONTACT_CONVERSIONS, firstSessionAt, HUMAN_TIERS, trackingSince, unattachedGoals, type Tier, type Visit, type VisitQuery } from './visits.js';

export { trackingSince };

/**
 * Decision-first views: the brief (what happened and what to look at), visits as stories,
 * segment comparison, flows, attention and the actions explorer. Built on the same visit
 * facts as report.ts; every number here is reachable from a link to its evidence.
 */

/** Event types that are plumbing or covered elsewhere, never "actions". */
const NOISE = /^(pageview|section_view|section_enter|scroll_depth|hover|perf|web_vitals|js_error|not_found|click_target|click_link|visit_vid|fingerprint_ready|link_pending|dossier_.*)$/;
const FORM_TYPES = ['form_start', 'form_submit', 'form_invalid'];

async function setup(db: Db, o: ReportOpts) {
  const now = o.now ?? new Date();
  const first = await firstSessionAt(db, o.siteId);
  const w = resolveWindow(o.range, o.site.settings.timezone, now, first);
  const goalLabels = new Map<string, string>([...o.config.goals.map((g): [string, string] => [g.name, g.label]), ...Object.entries(CONTACT_CONVERSIONS)]);
  const L = labeler(o.site.settings, goalLabels);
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
  const targets = targetSegments(o.site.settings);
  return { w, first, base, L, goalLabels, targets };
}

function windowInfo(w: Window, first: Date | null, truncated = false) {
  return {
    truncated,
    range: w.range,
    tz: w.tz,
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    hourly: w.hourly,
    prev: w.prev ? { from: w.prev.from.toISOString(), to: w.prev.to.toISOString() } : null,
    first_data: first?.toISOString() ?? null,
  };
}

/**
 * Candidate action types: every non-plumbing type with an event in the window that the
 * team filter allows. No frequency limit here: types are ranked only after the eligibility
 * rules (bots, quality, host, segment) have been applied to their occurrences.
 */
async function actionTypes(db: Db, siteId: string, from: Date, to: Date, goals: string[], includeStaff: boolean) {
  const { rows } = await db.query<{ type: string; server: boolean }>(
    `SELECT type, BOOL_OR(source = 'server') AS server FROM events
      WHERE site_id = $1 AND ts > $2::timestamptz AND ts <= $3::timestamptz AND ($4::boolean OR staff = false)
      GROUP BY type`,
    [siteId, from.toISOString(), to.toISOString(), includeStaff],
  );
  return rows.filter((r) => !NOISE.test(r.type) || goals.includes(r.type)).map((r) => ({ type: r.type, server: r.server === true }));
}

const pct = (v: number | null) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const dur = (s: number | null) => (s == null ? '–' : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---- stories ------------------------------------------------------------------------

export type StoryStep =
  | { kind: 'page'; ts: string; path: string; label: string; seconds: number | null; scroll: number | null }
  | { kind: 'event'; ts: string; type: string; label: string; detail: string | null; conversion: boolean };

function sourceLabel(v: Visit): string {
  const a = v.attribution;
  switch (a.channel) {
    case 'Direct':
      return 'Direct';
    case 'Search':
      return `${a.source.charAt(0).toUpperCase()}${a.source.slice(1)} search`;
    case 'Link':
      return `Link “${a.source}”`;
    case 'Internal':
      return `Own site ${a.source}`;
    default:
      return a.campaign && a.campaign.name !== '(none)' ? `${a.channel}: ${a.campaign.name}` : `${a.channel}: ${a.source}`;
  }
}

function eventDetail(type: string, data: Record<string, unknown> | null, L: Labeler): string | null {
  if (!data) return null;
  if (FORM_TYPES.includes(type)) return typeof data.form === 'string' ? L.value(data.form) : null;
  const parts = Object.entries(data)
    .filter(([k, v]) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && !/^(engaged_ms|ts|seq|path)$/.test(k))
    .slice(0, 3)
    .map(([k, v]) => `${humanKey(k)}: ${typeof v === 'string' ? L.value(v) : String(v)}`);
  return parts.length ? parts.join(' · ').slice(0, 140) : null;
}

const humanKey = (k: string) => humanize(k);

export function story(v: Visit, L: Labeler) {
  const steps: StoryStep[] = v.views.map((pv) => ({
    kind: 'page' as const,
    ts: new Date(pv.ts).toISOString(),
    path: pv.path,
    label: L.page(pv.path),
    seconds: pv.active,
    scroll: pv.scroll,
  }));
  const conversionTypes = new Set(v.conversions.keys());
  const events: StoryStep[] = [];
  for (const e of v.events) {
    if (e.type === 'form_invalid') continue;
    events.push({ kind: 'event', ts: new Date(e.ts).toISOString(), type: e.type, label: L.event(e.type), detail: eventDetail(e.type, e.data, L), conversion: conversionTypes.has(e.type) });
  }
  for (const c of v.clicks) {
    if (c.type === 'link' || (c.type === 'button' && c.label === '(unnamed)')) continue;
    const label = c.type === 'phone' ? 'Called' : c.type === 'email' ? 'Emailed' : c.type === 'outbound' ? 'Left for' : 'Clicked';
    events.push({
      kind: 'event',
      ts: new Date(c.ts).toISOString(),
      type: `click:${c.type}`,
      label,
      detail: c.type === 'button' ? L.value(c.label) : c.type === 'outbound' && c.label !== c.target ? `${c.label} (${c.target})` : c.target.replace(/^(tel|mailto):/, ''),
      conversion: c.type === 'phone' || c.type === 'email',
    });
  }
  // Goal events the visit reached that were not loaded as separate events (e.g. server goals).
  for (const [type, c] of v.conversions) {
    if (type === 'tel' || type === 'mailto') continue;
    if (!events.some((e) => e.kind === 'event' && e.type === type)) {
      events.push({ kind: 'event', ts: new Date(c.ts).toISOString(), type, label: L.event(type), detail: null, conversion: true });
    }
  }
  const merged = [...steps, ...events].sort((a, b) => a.ts.localeCompare(b.ts) || (a.kind === 'page' ? -1 : 1));
  return {
    sid: v.sid,
    vid: v.vid,
    start: new Date(v.start).toISOString(),
    last: new Date(Math.max(v.last, ...v.views.map((p) => p.ts))).toISOString(),
    engaged: v.engaged,
    who: {
      // A link or send names the person; outreach names the organization; a source label (an email
      // signature) names neither.
      name: (v.sourceLabelled ? null : v.linkLabel) ?? v.prospect?.label ?? v.name,
      prospect: v.prospect?.label ?? null,
      org: v.org,
      segment: v.who,
      segment_label: WHO_LABELS[v.who],
      place: [v.geo.city, v.geo.region, v.geo.country].filter(Boolean).join(', ') || null,
      device: [v.device.type, [v.device.browser, v.device.os].filter((x) => x && x !== 'Other').join(' on ')].filter(Boolean).join(' · '),
      returning: v.returning,
      bot: v.isBot,
      tier:v.tier, tier_reason:v.tierReason,
      staff: v.staff,
    },
    source: { channel: v.attribution.channel, source: v.attribution.source, label: resolvedSource(sourceLabel(v),v.linkCode??null,v.linkLabel), link_id:v.linkId, link_label:v.linkLabel },
    steps: merged,
    conversions: [...v.conversions.keys()].map((t) => L.event(t)),
  };
}

export type Story = ReturnType<typeof story>;

async function customTypesFor(db: Db, siteId: string, w: Window, goals: string[]) {
  return (await actionTypes(db, siteId, w.from, w.to, goals, true)).map((t) => t.type);
}

type VisitFilters = {
  q?: string | null;
  org?: string | null;
  page?: string | null;
  channel?: string | null;
  group?: string | null;
  offset?: number;
  sid?: string | null;
  pageGroup?: string | null;
  pathId?: string | null;
  mode?: string | null;
  bucket?: string | null;
  weekday?: string | null;
  hour?: string | null;
  action?: string | null;
  subject?: string | null;
  area?: string | null;
  sourceLabel?: string | null;
  campaign?: string | null;
  place?: string | null;
  network?: string | null;
  device?: string | null;
  tier?: string | null;
};

function visitPagePath(page: string): string {
  // A key can end with a slash if normPath clipped a longer path at a separator.
  return page.endsWith('/') && normPath(`${page}x`) === page ? page : normPath(page);
}

export async function visits(db: Db, o: ReportOpts & VisitFilters) {
  const { w, first, base, L } = await setup(db, o);
  const goals = o.config.goals.map((g) => g.name);
  // Reserve detail capacity for the selected action, including events attached to a visit
  // that starts just inside the window. Page, quality and goal facts are loaded separately.
  const eventTypes = o.action
    ? [o.action].filter((type) => !NOISE.test(type) || goals.includes(type))
    : [...FORM_TYPES, ...await customTypesFor(db, o.siteId, w, goals)];
  const { visits: all, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to, eventTypes, clicks: !o.action });
  let list = all;
  if (o.org) list = list.filter((v) => (v.org ?? '(unknown)') === o.org);
  const path = o.page ? visitPagePath(o.page) : null;
  if (o.action) {
    list = list.filter((v) => v.events.some((e) => e.type === o.action
      && (!path || e.page === path) && (!o.subject || e.data?.subject === o.subject)));
  }
  if (o.area) {
    list = list.filter((v) => v.views.some((pv) => (!path || pv.path === path) && pv.sections?.some((s) => s.key === o.area)));
  }
  if (path && !o.action && !o.area) list = list.filter((v) => v.views.some((pv) => pv.path === path));
  if (o.sourceLabel) list = list.filter((v) => pulseSourceLabel(v) === o.sourceLabel);
  if (o.campaign) list = list.filter((v) => pulseCampaignLabel(v) === o.campaign);
  if (o.place) list = list.filter((v) => pulsePlaceLabel(v) === o.place);
  if (o.network) list = list.filter((v) => pulseNetworkLabel(v) === o.network);
  if (o.device) list = list.filter((v) => pulseDeviceLabel(v) === o.device);
  if (o.tier) list = list.filter((v) => v.tier === o.tier);
  if (o.bucket || o.weekday || o.hour) {
    list = list.filter((v) => {
      const { bucket, weekday, hour } = pulseLocalTime(v.start, w.tz);
      return (!o.bucket || o.bucket === bucket || o.bucket === bucket.slice(0, 10))
        && (!o.weekday || o.weekday === String(weekday))
        && (!o.hour || o.hour === String(hour) || o.hour === bucket.slice(-2));
    });
  }
  const catalog=pageCatalog(o.site.settings.page_groups);
  if(o.sid)list=list.filter(v=>v.sid===o.sid);
  if(o.pageGroup)list=list.filter(v=>v.views.some(p=>pageKey(p.path,catalog)===o.pageGroup));
  if(o.pathId)list=list.filter(v=>{
    const p=paths([story(v,L)],catalog);
    return [...p.converting,...p.leaving].some(r=>r.id===o.pathId);
  });
  if(o.mode==='deep')list=list.filter(v=>v.views.length>1||(v.engaged??0)>=30);
  if(o.mode==='converted')list=list.filter(v=>v.conversions.size>0);
  if (o.mode === 'engaged') list = list.filter(pulseEngaged);
  if (o.mode === 'returning') list = list.filter((v) => v.returning);
  if (o.mode === 'excluded') {
    const includedByDefault = new Set(filterQuality(list));
    list = list.filter((v) => !includedByDefault.has(v));
  }
  if (o.channel) list = list.filter((v) => v.attribution.channel === o.channel || v.attribution.source === o.channel);
  if (o.q) {
    const q = o.q.toLowerCase();
    list = list.filter((v) =>
      [v.org, v.name, v.linkLabel, v.geo.city, v.geo.region, v.attribution.source, v.attribution.channel, ...v.views.map((pv) => `${pv.path} ${L.page(pv.path)}`)]
        .filter(Boolean)
        .some((x) => String(x).toLowerCase().includes(q)),
    );
  }
  const newest = [...list].sort((a, b) => b.start - a.start || a.sid.localeCompare(b.sid));
  const stat = (vs: Visit[]) => ({
    visits: vs.length,
    people: new Set(vs.map((v) => v.vid)).size,
    median_engaged: median(vs.filter((v) => v.engaged != null).map((v) => v.engaged!)),
    pages_per_visit: vs.length ? vs.reduce((n, v) => n + v.views.length, 0) / vs.length : null,
    converted: vs.filter((v) => v.conversions.size).length,
  });
  let groups = null;
  if (o.group && o.group !== 'none') {
    const key = (v: Visit): string => {
      switch (o.group) {
        case 'org':
          return v.org ?? '(unknown network)';
        case 'segment':
          return WHO_LABELS[v.who];
        case 'source':
          return sourceLabel(v);
        case 'landing':
          return L.page(v.landing);
        case 'interest':
          return L.group(v.views.find((pv) => pv.path !== '/')?.path ?? '/');
        default:
          return '(all)';
      }
    };
    groups = [...groupBy(newest, key).entries()]
      .map(([label, vs]) => ({ label, ...stat(vs), last: new Date(vs[0]!.start).toISOString(), stories: vs.slice(0, 3).map((v) => story(v, L)) }))
      .sort((a, b) => b.visits - a.visits)
      .slice(0, 60);
  }
  const offset = Math.max(0, Math.trunc(o.offset ?? 0));
  const selected = o.sid ? all.find((v) => v.sid === o.sid) : undefined;
  return {
    window: windowInfo(w, first, truncated),
    truncated,
    total: newest.length,
    summary: stat(newest),
    offset,
    stories: groups ? [] : newest.slice(offset, offset + 40).map((v) => story(v, L)),
    groups,
    selected: selected ? story(selected, L) : null,
  };
}

// ---- segments --------------------------------------------------------------------------

function segmentMetrics(vs: Visit[], total: number, L: Labeler) {
  const interests = new Map<string, number>();
  for (const v of vs) for (const g of new Set(v.views.filter((pv) => pv.path !== '/').map((pv) => L.group(pv.path)))) interests.set(g, (interests.get(g) ?? 0) + 1);
  const sources = new Map<string, number>();
  for (const v of vs) sources.set(sourceLabel(v), (sources.get(sourceLabel(v)) ?? 0) + 1);
  const topOf = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  const k = kpis(vs);
  return {
    visits: vs.length,
    share: ratio(vs.length, total),
    people: k.people,
    engaged_rate: k.engaged_rate,
    median_engaged: k.median_engaged,
    pages_per_visit: vs.length ? k.pageviews / vs.length : null,
    bounce_rate: k.bounce_rate,
    conversion_rate: k.conversion_rate,
    top_interest: topOf(interests) ? { label: topOf(interests)![0], visits: topOf(interests)![1] } : null,
    top_source: topOf(sources) ? { label: topOf(sources)![0], visits: topOf(sources)![1] } : null,
  };
}

export async function segments(db: Db, o: ReportOpts & { focus?: string | null }) {
  const { w, first, base, L, targets } = await setup(db, o);
  // Segment comparison always starts from everyone; the global segment filter picks the focus instead.
  const { visits: all, truncated } = await loadSegment(db, { ...o, segment: null }, { ...base, from: w.from, to: w.to });
  const catalog = segmentCatalog(targets);
  const facts = segmentFacts;
  const rows = catalog
    .map((s) => {
      const vs = all.filter((v) => s.test(facts(v)));
      return { key: s.key, label: s.label, family: s.family, ...segmentMetrics(vs, all.length, L) };
    })
    .filter((r) => r.visits > 0 || r.key === 'target');
  const focusKey = o.focus ?? o.segment ?? 'target';
  const seg = catalog.find((s) => s.key === focusKey);
  let focus = null;
  if (seg) {
    const inSeg = all.filter((v) => seg.test(facts(v)));
    const rest = all.filter((v) => !seg.test(facts(v)));
    const share = (vs: Visit[], key: (v: Visit) => string[]) => {
      const m = new Map<string, number>();
      for (const v of vs) for (const k of new Set(key(v))) m.set(k, (m.get(k) ?? 0) + 1);
      return m;
    };
    const compare = (key: (v: Visit) => string[], limit = 12) => {
      const a = share(inSeg, key);
      const b = share(rest, key);
      return [...new Set([...a.keys(), ...b.keys()])]
        .map((k) => {
          const sa = ratio(a.get(k) ?? 0, inSeg.length);
          const sb = ratio(b.get(k) ?? 0, rest.length);
          return { label: k, segment_visits: a.get(k) ?? 0, segment_share: sa, others_share: sb, lift: sa != null && sb ? sa / sb : null };
        })
        .filter((r) => r.segment_visits > 0)
        .sort((x, y) => y.segment_visits - x.segment_visits)
        .slice(0, limit);
    };
    focus = {
      key: seg.key,
      label: seg.label,
      n: inSeg.length,
      others: rest.length,
      metrics: segmentMetrics(inSeg, all.length, L),
      others_metrics: segmentMetrics(rest, all.length, L),
      interests: compare((v) => v.views.filter((pv) => pv.path !== '/').map((pv) => L.group(pv.path))),
      pages: compare((v) => v.views.map((pv) => pv.path)).map((r) => ({ ...r, path: r.label, label: L.page(r.label) })),
      sources: compare((v) => [sourceLabel(v)], 8),
      devices: compare((v) => [v.device.type], 4),
      orgs: [...groupBy(inSeg.filter((v) => v.org), (v) => v.org!).entries()]
        .map(([org, vs]) => ({ org, visits: vs.length, people: new Set(vs.map((v) => v.vid)).size, converted: vs.filter((v) => v.conversions.size).length, last: new Date(Math.max(...vs.map((v) => v.start))).toISOString() }))
        .sort((a, b) => b.visits - a.visits)
        .slice(0, 15),
    };
  }
  return { window: windowInfo(w, first, truncated), truncated, total: all.length, rows, focus };
}

// ---- flows ------------------------------------------------------------------------------

export async function flows(db: Db, o: ReportOpts & { path?: string | null; steps?: number }) {
  const { w, first, base, L } = await setup(db, o);
  const { visits: all, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to });
  const depth = Math.min(5, Math.max(2, o.steps ?? 4));
  const PER = 6;
  // Column nodes: the most common pages at each step, the rest folded into "Other pages".
  const columns: Array<Array<{ id: string; path: string | null; label: string; visits: number; exits: number }>> = [];
  const keep: Array<Set<string>> = [];
  for (let c = 0; c < depth; c++) {
    const counts = new Map<string, number>();
    for (const v of all) {
      const pv = v.views[c];
      if (pv) counts.set(pv.path, (counts.get(pv.path) ?? 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, PER).map(([p]) => p);
    keep.push(new Set(top));
  }
  const nodeId = (c: number, path: string) => `${c}:${keep[c]!.has(path) ? path : '*'}`;
  const nodes = new Map<string, { id: string; col: number; path: string | null; label: string; visits: number; exits: number }>();
  const links = new Map<string, { from: string; to: string; visits: number }>();
  for (const v of all) {
    for (let c = 0; c < depth && c < v.views.length; c++) {
      const id = nodeId(c, v.views[c]!.path);
      let n = nodes.get(id);
      if (!n) {
        const other = id.endsWith(':*');
        n = { id, col: c, path: other ? null : v.views[c]!.path, label: other ? 'Other pages' : L.page(v.views[c]!.path), visits: 0, exits: 0 };
        nodes.set(id, n);
      }
      n.visits++;
      const next = v.views[c + 1];
      if (!next) n.exits++;
      else if (c + 1 < depth) {
        const to = nodeId(c + 1, next.path);
        const key = `${id}>${to}`;
        const l = links.get(key) ?? { from: id, to, visits: 0 };
        l.visits++;
        links.set(key, l);
      }
    }
  }
  for (let c = 0; c < depth; c++) {
    columns.push(
      [...nodes.values()]
        .filter((n) => n.col === c)
        .sort((a, b) => (a.path == null ? 1 : 0) - (b.path == null ? 1 : 0) || b.visits - a.visits)
        .map(({ col: _c, ...n }) => n),
    );
  }
  // Focus: what comes before and after one page, wherever it appears in the visit.
  let focus = null;
  const path = o.path ? normPath(o.path) : null;
  if (path) {
    const before = new Map<string, number>();
    const after = new Map<string, number>();
    let views = 0;
    const sids = new Set<string>();
    for (const v of all)
      v.views.forEach((pv, i) => {
        if (pv.path !== path) return;
        views++;
        sids.add(v.sid);
        const b = i === 0 ? `Entered from ${sourceLabel(v)}` : L.page(v.views[i - 1]!.path);
        before.set(b, (before.get(b) ?? 0) + 1);
        const a = v.views[i + 1] ? L.page(v.views[i + 1]!.path) : 'Left the site';
        after.set(a, (after.get(a) ?? 0) + 1);
      });
    const rows = (m: Map<string, number>) => [...m.entries()].map(([label, n]) => ({ label, views: n, share: ratio(n, views) })).sort((a, b) => b.views - a.views).slice(0, 12);
    focus = { path, label: L.page(path), views, visits: sids.size, before: rows(before), after: rows(after) };
  }
  const journeys = [...groupBy(all, (v) => [...new Set(v.views.map((pv) => pv.path))].slice(0, 3).join('\n')).entries()]
    .map(([k, vs]) => ({ steps: k.split('\n').map((p) => ({ path: p, label: L.page(p) })), visits: vs.length, converted: vs.filter((v) => v.conversions.size).length }))
    .sort((a, b) => b.visits - a.visits)
    .slice(0, 15);
  return { window: windowInfo(w, first, truncated), truncated, total: all.length, columns, links: [...links.values()], focus, journeys };
}

// ---- attention ---------------------------------------------------------------------------

export async function attention(db: Db, o: ReportOpts & { path?: string | null }) {
  const { w, first, base, L } = await setup(db, o);
  const { visits: all, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to });
  // Content groups ranked by engaged time per visit (from page views whose time is attributable).
  const groups = new Map<string, { label: string; sids: Set<string>; seconds: Map<string, number>; pages: Map<string, number>; converted: Set<string> }>();
  let totalSeconds = 0;
  for (const v of all) {
    for (const pv of v.views) {
      const label = L.group(pv.path);
      let g = groups.get(label);
      if (!g) {
        g = { label, sids: new Set(), seconds: new Map(), pages: new Map(), converted: new Set() };
        groups.set(label, g);
      }
      g.sids.add(v.sid);
      g.pages.set(pv.path, (g.pages.get(pv.path) ?? 0) + 1);
      if (v.conversions.size) g.converted.add(v.sid);
      if (pv.active != null) {
        g.seconds.set(v.sid, (g.seconds.get(v.sid) ?? 0) + pv.active);
        totalSeconds += pv.active;
      }
    }
  }
  const groupRows = [...groups.values()]
    .map((g) => {
      const secs = [...g.seconds.values()];
      const sum = secs.reduce((a, b) => a + b, 0);
      return {
        label: g.label,
        visits: g.sids.size,
        timed_visits: secs.length,
        median_seconds: median(secs),
        attention_share: ratio(sum, totalSeconds),
        conversion_rate: ratio(g.converted.size, g.sids.size),
        pages: [...g.pages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([path, views]) => ({ path, label: L.page(path), views })),
      };
    })
    .sort((a, b) => (b.attention_share ?? 0) - (a.attention_share ?? 0) || b.visits - a.visits);

  const stats = [...pageStats(all).values()];
  const strips = stats
    .map((p) => ({ path: p.path, d: sectionData(all, p.path) }))
    .filter((x) => x.d)
    .sort((a, b) => b.d!.n - a.d!.n)
    .slice(0, 12)
    .map(({ path, d }) => ({
      path,
      label: L.page(path),
      n: d!.n,
      sections: d!.sections.map((s) => ({ ...s, label: L.section(s.key, s.label) })),
    }));
  const pages = stats
    .filter((p) => p.views)
    .map((p) => ({
      path: p.path,
      label: L.page(p.path),
      group: L.group(p.path),
      views: p.views,
      visits: p.sids.size,
      entries: p.entries,
      exits: p.exits,
      exit_rate: ratio(p.exits, p.views),
      median_engaged: median(p.active),
      timed_views: p.active.length,
      avg_scroll: p.scroll.length ? p.scroll.reduce((a, b) => a + b, 0) / p.scroll.length : null,
      median_scroll: median(p.scroll),
      reached_75: ratio(p.scroll.filter((s) => s >= 75).length, p.scroll.length),
      scroll_views: p.scroll.length,
      assisted: p.assisted,
      conversions_here: p.convHere,
    }))
    .sort((a, b) => b.views - a.views)
    .slice(0, 500);
  const since = await trackingSince(db, o.siteId, ['section_view']);
  return {
    window: windowInfo(w, first, truncated),
    truncated,
    total: all.length,
    groups: groupRows,
    strips,
    pages,
    sections_since: since.section_view ?? null,
  };
}

// ---- actions (custom and server events: scans, downloads, bookings, ...) -----------------

type Unattached = { ts: number; type: string; data: Record<string, unknown>; page: string | null; server: boolean; org: string | null };
type ActionEntry = {
  attached: Array<{ v: Visit; e: Visit['events'][number] }>;
  /** Exact number of eligible events with no session. */
  unattachedCount: number;
  /** Eligible no-session events per network owner (exact). */
  unattachedByOrg: Map<string | null, number>;
  /** The latest eligible no-session events, for the occurrence list and value breakdowns. */
  unattached: Unattached[];
};
type ActionSet = Map<string, ActionEntry> & { truncated?: boolean };
const UNATTACHED_PREVIEW = 5_000;

/**
 * Every action the current filters allow, one set for discovery, totals, details and the
 * Brief: occurrences on eligible visits (site, host, bots, team, quality, segment applied
 * by the loader), including visits that started before the range when the action itself
 * falls inside it, plus events that truly have no session (a backend logged them), which
 * only pass filters they can be judged by (team flag, network segment). Totals are exact;
 * only the list of no-session events is a bounded preview.
 */
async function collectActions(
  db: Db,
  o: ReportOpts,
  w: Window,
  visits: Visit[],
  types: string[],
  targets: ReturnType<typeof targetSegments>,
  base: Omit<VisitQuery, 'from' | 'to'>,
): Promise<ActionSet> {
  const set: ActionSet = new Map(types.map((t) => [t, { attached: [], unattachedCount: 0, unattachedByOrg: new Map(), unattached: [] }]));
  if (!types.length) return set;
  const from = w.from.getTime();
  const to = w.to.getTime();
  // Visits that started before the range but acted inside it.
  const { rows: early } = await db.query<{ sid: string }>(
    `SELECT DISTINCT e.sid FROM events e JOIN sessions s ON s.sid = e.sid
      WHERE e.site_id = $1 AND e.type = ANY($2::text[]) AND e.ts > $3::timestamptz AND e.ts <= $4::timestamptz
        AND s.started_at <= $3::timestamptz`,
    [o.siteId, types, w.from.toISOString(), w.to.toISOString()],
  );
  let all = visits;
  if (early.length) {
    const seen = new Set(visits.map((v) => v.sid));
    const more = await loadSegment(db, o, { ...base, from: new Date(0), to: w.to, eventTypes: types, onlySids: early.map((r) => r.sid) });
    // A cap reached while loading these visits makes the action totals partial: say so.
    if (more.truncated) set.truncated = true;
    all = [...visits];
    for (const v of more.visits) if (!seen.has(v.sid)) all.push(v);
  }
  for (const v of all) for (const e of v.events) if (e.ts > from && e.ts <= to) set.get(e.type)?.attached.push({ v, e });
  if (o.host || o.quality === 'engaged') return set;
  const seg = o.segment ? segmentCatalog(targets).find((x) => x.key === o.segment) : null;
  if (seg && seg.family !== 'who') return set;
  // Unattached server events have no visit, so they are judged by their network: its name, or
  // (for the target lens) an unattached outreach unit the model credited to a prospect.
  const lens = seg ? await prospectLens(db, o.site) : null;
  const keep = (org: string | null, net: string | null) =>
    !seg || seg.test({ who: whoSegment(org), how: 'direct', returning: false, converted: false, prospect: !!net && !!lens?.nets.has(net) });
  const { rows: counts } = await db.query<{ type: string; net_org: string | null; net_hash: string | null; n: number }>(
    `SELECT type, net_org, net_hash, COUNT(*)::int AS n FROM events
      WHERE site_id = $1 AND sid IS NULL AND type = ANY($2::text[]) AND ts > $3::timestamptz AND ts <= $4::timestamptz
        AND ($5::boolean OR staff = false)
      GROUP BY type, net_org, net_hash`,
    [o.siteId, types, w.from.toISOString(), w.to.toISOString(), o.includeStaff],
  );
  const orgsKept = new Set<string>();
  const netsKept = new Set<string>();
  for (const r of counts) {
    const org = r.net_org || null;
    if (!keep(org, r.net_hash)) continue;
    if (seg && !seg.test({ who: whoSegment(org), how: 'direct', returning: false, converted: false })) netsKept.add(r.net_hash!);
    else orgsKept.add(org ?? '');
    const x = set.get(r.type)!;
    x.unattachedCount += Number(r.n);
    x.unattachedByOrg.set(org, (x.unattachedByOrg.get(org) ?? 0) + Number(r.n));
  }
  for (const type of types) {
    if (!set.get(type)!.unattachedCount) continue;
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT ts, type, data, page, source, net_org FROM events
        WHERE site_id = $1 AND sid IS NULL AND type = $2 AND ts > $3::timestamptz AND ts <= $4::timestamptz
          AND ($5::boolean OR staff = false)
          AND ($6::text[] IS NULL OR COALESCE(net_org, '') = ANY($6::text[]) OR net_hash = ANY($7::text[]))
        ORDER BY ts DESC LIMIT ${UNATTACHED_PREVIEW}`,
      [o.siteId, type, w.from.toISOString(), w.to.toISOString(), o.includeStaff, seg ? [...orgsKept] : null, [...netsKept]],
    );
    const list = set.get(type)!.unattached;
    for (const r of rows) {
      list.push({
        ts: (r.ts instanceof Date ? r.ts : new Date(String(r.ts))).getTime(),
        type: String(r.type),
        data: (r.data ?? {}) as Record<string, unknown>,
        page: r.page ? normPath(String(r.page)) : null,
        server: r.source === 'server',
        org: (r.net_org as string | null) || null,
      });
    }
  }
  return set;
}

export async function actions(db: Db, o: ReportOpts & { type?: string | null }) {
  const { w, first, base, L, targets } = await setup(db, o);
  const goalNames = o.config.goals.map((g) => g.name);
  const candidates = await actionTypes(db, o.siteId, w.from, w.to, goalNames, o.includeStaff);
  const types = candidates.map((t) => t.type);
  const { visits: all, truncated } = await loadSegment(db, o, { ...base, from: w.from, to: w.to, eventTypes: types });
  const set = await collectActions(db, o, w, all, types, targets, base);
  const since = await trackingSince(db, o.siteId, types);
  const list = candidates
    .map((t) => {
      const x = set.get(t.type)!;
      const visitsWith = new Set(x.attached.map((a) => a.v.sid)).size;
      return {
        type: t.type,
        label: L.event(t.type),
        count: x.attached.length + x.unattachedCount,
        visits: visitsWith,
        unattached: x.unattachedCount,
        server: t.server,
        goal: goalNames.includes(t.type),
        since: since[t.type] ?? null,
      };
    })
    .filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count);
  const type = o.type && list.some((t) => t.type === o.type) ? o.type : (list.find((t) => !FORM_TYPES.includes(t.type))?.type ?? list[0]?.type ?? null);
  let detail = null;
  if (type) {
    const x = set.get(type)!;
    const props = (data: Record<string, unknown>) =>
      Object.entries(data)
        .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
        .slice(0, 8)
        .map(([k, v]) => ({ key: k, label: humanKey(k), value: typeof v === 'string' ? L.value(v) : String(v), raw: String(v) }));
    const occurrences = [
      ...x.attached.map(({ v, e }) => {
        const i = e.view;
        return {
          ts: new Date(e.ts).toISOString(),
          sid: v.sid as string | null,
          attached: true,
          server: e.server,
          org: v.org,
          segment: v.who,
          segment_label: WHO_LABELS[v.who],
          place: [v.geo.city, v.geo.region].filter(Boolean).join(', ') || null,
          page: L.page(e.page),
          props: props(e.data ?? {}),
          before: v.views.slice(Math.max(0, i - 2), i + 1).map((pv) => L.page(pv.path)),
          after: v.views.slice(i + 1, i + 4).map((pv) => L.page(pv.path)),
          source: sourceLabel(v) as string | null,
          converted_after: [...v.conversions.entries()].some(([t, c]) => t !== type && c.ts >= e.ts),
        };
      }),
      ...x.unattached.map((u) => {
        const who = whoSegment(u.org);
        return {
          ts: new Date(u.ts).toISOString(),
          sid: null as string | null,
          attached: false,
          server: u.server,
          org: u.org,
          segment: who,
          segment_label: WHO_LABELS[who],
          place: null as string | null,
          page: u.page ? L.page(u.page) : null,
          props: props(u.data),
          before: [] as string[],
          after: [] as string[],
          source: null as string | null,
          converted_after: false,
        };
      }),
    ].sort((a, b) => b.ts.localeCompare(a.ts));
    // Who and which organizations: exact, from attached occurrences plus the no-session aggregate.
    const segCounts = new Map<string, number>();
    const orgCounts = new Map<string, { org: string; segment_label: string; count: number; last: string }>();
    const addOrg = (org: string | null, n: number, last: string | null) => {
      const who = whoSegment(org);
      segCounts.set(WHO_LABELS[who], (segCounts.get(WHO_LABELS[who]) ?? 0) + n);
      if (!org) return;
      const o2 = orgCounts.get(org) ?? { org, segment_label: WHO_LABELS[who], count: 0, last: '' };
      o2.count += n;
      if (last && last > o2.last) o2.last = last;
      orgCounts.set(org, o2);
    };
    for (const a of x.attached) {
      const who = a.v.who;
      segCounts.set(WHO_LABELS[who], (segCounts.get(WHO_LABELS[who]) ?? 0) + 1);
      if (a.v.org) {
        const o2 = orgCounts.get(a.v.org) ?? { org: a.v.org, segment_label: WHO_LABELS[who], count: 0, last: '' };
        o2.count += 1;
        const iso = new Date(a.e.ts).toISOString();
        if (iso > o2.last) o2.last = iso;
        orgCounts.set(a.v.org, o2);
      }
    }
    for (const [org, n] of x.unattachedByOrg) addOrg(org, n, x.unattached.find((u) => u.org === org) ? new Date(x.unattached.find((u) => u.org === org)!.ts).toISOString() : null);
    const bySegment = [...segCounts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
    const byOrg = [...orgCounts.values()].sort((a, b) => b.count - a.count).slice(0, 20);
    const propKeys = [...new Set(occurrences.flatMap((y) => y.props.map((p) => p.key)))];
    const byProp = propKeys
      .map((key) => {
        const values = groupBy(
          occurrences.flatMap((y) => y.props.filter((p) => p.key === key)),
          (p) => p.value,
        );
        return { key, label: humanKey(key), values: [...values.entries()].map(([value, ps]) => ({ value, count: ps.length })).sort((a, b) => b.count - a.count) };
      })
      .filter((p) => p.values.length > 1 && p.values.length <= 20);
    const attached = occurrences.filter((y) => y.attached);
    detail = {
      type,
      label: L.event(type),
      count: x.attached.length + x.unattachedCount,
      attached: attached.length,
      unattached: x.unattachedCount,
      /** Value breakdowns and the list use the latest no-session events only when there are more than the preview. */
      sampled: x.unattached.length < x.unattachedCount,
      orgs: orgCounts.size,
      converted_after: attached.filter((y) => y.converted_after).length,
      by_segment: bySegment,
      by_org: byOrg,
      by_prop: byProp,
      occurrences: occurrences.slice(0, 150),
    };
  }
  return { window: windowInfo(w, first, truncated || set.truncated === true), types: list, detail };
}

// ---- brief ------------------------------------------------------------------------------

export type BriefLine = {
  id: string;
  tone: 'good' | 'bad' | 'neutral';
  /** HTML with <b> only; every value escaped. */
  html: string;
  /** Hash patch for the evidence (e.g. { t: 'visits', seg: 'target' }). */
  link: Record<string, string> | null;
  link_label: string | null;
  items?: Array<{ html: string; link: Record<string, string> | null }>;
};

export async function brief(db: Db, o: ReportOpts) {
  const { w, first, base, L, targets, goalLabels } = await setup(db, o);
  const goalNames = o.config.goals.map((g) => g.name);
  const custom = (await actionTypes(db, o.siteId, w.from, w.to, goalNames, o.includeStaff)).filter((t) => !FORM_TYPES.includes(t.type));
  const loaded = await loadSegment(db, { ...o, quality: 'all' }, { ...base, from: w.from, to: w.to, eventTypes: custom.map((t) => t.type) });
  const quality = o.quality ?? 'humans';
  const keep = (v: Visit) => quality === 'all' || (quality === 'engaged' ? v.tier === 'engaged' || v.tier === 'converted' : HUMAN_TIERS.has(v.tier) || v.isBot);
  const all = loaded.visits.filter(keep);
  const left = loaded.visits.filter((v) => !keep(v));
  const truncated = loaded.truncated;
  let prev: Visit[] | null = null;
  if (w.prev) prev = (await loadSegment(db, o, { ...base, from: w.prev.from, to: w.prev.to })).visits;
  const k = kpis(all);
  const pk: Kpis | null = prev ? kpis(prev) : null;
  const lines: BriefLine[] = [];
  const period = w.range === 'today' ? 'Today' : w.range === 'all' ? 'Since tracking began' : `In the last ${w.range.replace('d', ' days')}`;
  const isTarget = (v: Visit) => targets.includes(v.who);

  // 1. Who came.
  const tv = all.filter(isTarget);
  const targetOrgs = [...groupBy(tv.filter((v) => v.org), (v) => v.org!).entries()].sort((a, b) => b[1].length - a[1].length);
  const change = pk && pk.visits >= 10 ? (k.visits - pk.visits) / pk.visits : null;
  lines.push({
    id: 'visitors',
    tone: 'neutral',
    html:
      `${period}: <b>${plural(k.visits, 'visit')}</b> from about ${plural(k.people, 'person', 'people')}` +
      (change != null && Math.abs(change) >= 0.1 ? ` (${change > 0 ? 'up' : 'down'} ${pct(Math.abs(change))} on the period before)` : pk ? ` (${pk.visits} the period before)` : '') +
      (k.visits ? `. <b>${plural(tv.length, 'visit')}</b> came from target organizations (${targets.map((t) => lc(WHO_LABELS[t] ?? t)).join(', ')})${targetOrgs.length ? `, from ${plural(targetOrgs.length, 'organization')}` : ''}.` : '.'),
    link: { t: 'visits', ...(tv.length ? { seg: 'target' } : {}) },
    link_label: tv.length ? 'See target visits' : 'See visits',
    items: targetOrgs.slice(0, 4).map(([org, vs]) => ({
      html: `<b>${esc(org)}</b> · ${plural(vs.length, 'visit')}${vs.some((v) => v.conversions.size) ? ' · converted' : ''} · read ${esc(L.page(mostRead(vs) ?? vs[0]!.landing))}`,
      link: { t: 'visits', org },
    })),
  });

  // 2. What they came for: content groups by visits, with engaged time.
  const interest = new Map<string, { visits: Set<string>; secs: number[] }>();
  for (const v of all) {
    const per = new Map<string, number>();
    for (const pv of v.views) {
      if (pv.path === '/') continue;
      const g = L.group(pv.path);
      per.set(g, (per.get(g) ?? 0) + (pv.active ?? 0));
    }
    for (const [g, s] of per) {
      const x = interest.get(g) ?? { visits: new Set(), secs: [] };
      x.visits.add(v.sid);
      if (s > 0) x.secs.push(s);
      interest.set(g, x);
    }
  }
  const interests = [...interest.entries()].sort((a, b) => b[1].visits.size - a[1].visits.size).slice(0, 4);
  if (interests.length) {
    lines.push({
      id: 'interests',
      tone: 'neutral',
      html:
        `Beyond the home page they came for ` +
        interests.map(([g, x]) => `<b>${esc(g)}</b> (${x.visits.size}${x.secs.length >= 3 ? `, ${dur(median(x.secs))} median` : ''})`).join(', ') +
        `. ${plural(all.filter((v) => v.views.every((pv) => pv.path === '/')).length, 'visit')} saw only the home page.`,
      link: { t: 'attention' },
      link_label: 'Open attention',
    });
  }

  // 3. Where attention dropped (needs real samples).
  const drops = [...pageStats(all).values()]
    .map((p) => ({ p, d: sectionData(all, p.path) }))
    .filter((x) => x.d && x.d.n >= 10)
    .map(({ p, d }) => {
      let worst: { i: number; change: number } | null = null;
      d!.sections.forEach((s, i) => {
        if (s.change != null && (!worst || s.change < worst.change)) worst = { i, change: s.change };
      });
      return { p, d: d!, worst: worst as { i: number; change: number } | null };
    })
    .filter((x) => x.worst && x.worst.change <= -0.15)
    .sort((a, b) => a.worst!.change - b.worst!.change);
  const exits = [...pageStats(all).values()].filter((p) => p.views >= 15).sort((a, b) => b.exits / b.views - a.exits / a.views);
  if (drops[0]) {
    const { p, d, worst } = drops[0];
    const above = d.sections[worst!.i - 1]!;
    const at = d.sections[worst!.i]!;
    lines.push({
      id: 'attention',
      tone: 'bad',
      html: `Attention drops on <b>${esc(L.page(p.path))}</b>: ${pct(above.seen_share)} read “${esc(L.section(above.key, above.label))}” but ${pct(at.seen_share)} reach “${esc(L.section(at.key, at.label))}” (${d.n} page views).`,
      link: { t: 'attention', pg: p.path },
      link_label: 'See the page',
    });
  } else if (exits[0] && exits[0].exits / exits[0].views >= 0.5) {
    const p = exits[0];
    lines.push({
      id: 'attention',
      tone: 'bad',
      html: `<b>${esc(L.page(p.path))}</b> ends ${pct(p.exits / p.views)} of the ${p.views} visits that see it${median(p.active) != null ? `, after ${dur(median(p.active))} (median)` : ''}.`,
      link: { t: 'flows', pg: p.path },
      link_label: 'See where people go',
    });
  } else {
    const n = Math.max(0, ...[...pageStats(all).values()].map((p) => sectionData(all, p.path)?.n ?? 0));
    lines.push({
      id: 'attention',
      tone: 'neutral',
      html: n ? `Not enough reading data yet to say where attention drops (the busiest page has ${plural(n, 'report')}; 10 needed).` : `No section reading data in this range.`,
      link: { t: 'attention' },
      link_label: 'Open attention',
    });
  }

  // 4. Key actions (custom and server events), who did them and what a value says.
  // Chat steps belong to the chat funnel, not to "key actions". Counts come from the same
  // eligible set as the Actions view; "not tied to a visit" means no session at all.
  const keyTypes = custom.filter((c) => !goalNames.includes(c.type) && !c.type.startsWith('chat_')).map((c) => c.type);
  const actionSet = await collectActions(db, o, w, all, keyTypes, targets, base);
  const ranked = keyTypes
    .map((type) => ({ type, ...actionSet.get(type)! }))
    .filter((x) => x.attached.length + x.unattachedCount > 0)
    .sort((a, b) => b.attached.length + b.unattachedCount - (a.attached.length + a.unattachedCount));
  for (const t of ranked.slice(0, 2)) {
    const occ = t.attached;
    const n = occ.length + t.unattachedCount;
    const segs = [...groupBy(occ, (x) => WHO_LABELS[x.v.who]).entries()].sort((a, b) => b[1].length - a[1].length);
    const prop = bestProp([...occ.map((x) => x.e.data ?? {}), ...t.unattached.map((u) => u.data)], L);
    lines.push({
      id: `action:${t.type}`,
      tone: 'neutral',
      html:
        `<b>${plural(n, lc(L.event(t.type)))}</b>` +
        (occ.length ? ` from ${plural(new Set(occ.map((x) => x.v.org ?? x.v.vid)).size, 'visitor network')}: ${segs.slice(0, 3).map(([s, xs]) => `${xs.length} ${esc(lc(s))}`).join(', ')}` : '') +
        (prop ? `; ${esc(prop)}` : '') +
        (t.unattachedCount ? ` (${t.unattachedCount} not tied to a visit)` : '') +
        '.',
      link: { t: 'actions', ev: t.type },
      link_label: 'Who and what next',
    });
  }

  // 5. Conversions and what preceded them.
  const conv = all.filter((v) => v.conversions.size);
  const orphans = o.segment ? new Map<string, number>() : await unattachedGoals(db, { ...base, from: w.from, to: w.to });
  const orphanN = [...orphans.values()].reduce((a, b) => a + b, 0);
  if (conv.length || orphanN) {
    const byType = new Map<string, number>();
    for (const v of conv) for (const t of v.conversions.keys()) byType.set(t, (byType.get(t) ?? 0) + 1);
    const before = new Map<string, number>();
    for (const v of conv) {
      const firstConv = Math.min(...[...v.conversions.values()].map((c) => c.ts));
      for (const p of new Set(v.views.filter((pv) => pv.ts <= firstConv && pv.path !== '/').map((pv) => L.page(pv.path)))) before.set(p, (before.get(p) ?? 0) + 1);
    }
    const topBefore = [...before.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
    const sources = [...groupBy(conv, sourceLabel).entries()].sort((a, b) => b[1].length - a[1].length);
    lines.push({
      id: 'conversions',
      tone: 'good',
      html:
        `<b>${plural(conv.length, 'visit')} converted</b>` +
        ` (${[...byType.entries()].sort((a, b) => b[1] - a[1]).map(([t, n2]) => `${n2} ${esc(lc(goalLabels.get(t) ?? L.event(t)))}`).join(', ')})` +
        (orphanN ? ` plus ${orphanN} not tied to a visit` : '') +
        (conv.length >= 3 && topBefore.length ? `. Before converting they most often read ${topBefore.map(([p, n2]) => `<b>${esc(p)}</b> (${n2})`).join(' and ')}` : '') +
        (conv.length >= 3 && sources[0] ? `, arriving via ${esc(sources[0][0])} (${sources[0][1].length})` : '') +
        '.',
      link: { t: 'visits', seg: 'converted' },
      link_label: 'Read those visits',
    });
  } else if (k.visits) {
    lines.push({ id: 'conversions', tone: 'neutral', html: o.config.goals.length ? 'No conversions in this range.' : 'No conversions: no goals are configured, so only phone and email clicks count.', link: { t: 'actions' }, link_label: 'See actions' });
  }

  // 6. What changed: segments that moved most (only with real samples on both sides).
  if (prev && pk) {
    const catalog = segmentCatalog(targets).filter((s) => s.family === 'who' || s.family === 'how');
    const facts = segmentFacts;
    const moves = catalog
      .map((s) => ({ s, a: all.filter((v) => s.test(facts(v))).length, b: prev!.filter((v) => s.test(facts(v))).length }))
      .filter((m) => m.a + m.b >= 15 && Math.max(m.a, m.b) >= 10)
      .map((m) => ({ ...m, change: (m.a - m.b) / Math.max(1, m.b) }))
      .filter((m) => Math.abs(m.change) >= 0.4)
      .sort((x, y) => Math.abs(y.change) - Math.abs(x.change))
      .slice(0, 3);
    const convChange = pk.conversions !== k.conversions ? `conversions ${k.conversions} vs ${pk.conversions}` : null;
    if (moves.length || convChange) {
      lines.push({
        id: 'changes',
        tone: 'neutral',
        html:
          'Compared with the period before: ' +
          [...moves.map((m) => `<b>${esc(lc(m.s.label))}</b> ${m.a} vs ${m.b}`), ...(convChange ? [convChange] : [])].join(', ') +
          '.',
        link: { t: 'segments' },
        link_label: 'Compare segments',
      });
    }
  }

  // What the default view leaves out, so the numbers above are never a mystery.
  if (left.length) {
    const byTier = [...groupBy(left, (v) => v.tier).entries()].sort((a, b) => b[1].length - a[1].length);
    lines.push({
      id: 'quality',
      tone: 'neutral',
      html:
        `Not counted above: <b>${plural(left.length, 'visit')}</b> that ${quality === 'engaged' ? 'were not engaged' : 'were unlikely to be people'} (` +
        byTier.map(([t, vs]) => `${vs.length} ${TIER_PHRASES[t as Tier]}`).join('; ') +
        ').',
      link: { t: 'visits', qt: 'all' },
      link_label: 'Include them',
    });
  }

  return {
    window: windowInfo(w, first, truncated || actionSet.truncated === true),
    truncated: truncated || actionSet.truncated === true,
    checks: await dataChecks(db, o.siteId, now(o)),
    kpis: k,
    prev: pk,
    lines,
    segments: { target: tv.length, returning: all.filter((v) => v.returning).length, by_who: Object.entries(WHO_LABELS).map(([key, label]) => ({ key, label, visits: all.filter((v) => v.who === key).length })).filter((x) => x.visits), by_how: Object.entries(HOW_LABELS).map(([key, label]) => ({ key: `via-${key}`, label, visits: all.filter((v) => v.how === key).length })).filter((x) => x.visits) },
  };
}

function mostRead(vs: Visit[]): string | null {
  const m = new Map<string, number>();
  for (const v of vs) for (const pv of v.views) if (pv.path !== '/') m.set(pv.path, (m.get(pv.path) ?? 0) + (pv.active ?? 1));
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** A short "grades: 3 C, 2 D" phrase for the property that splits the occurrences into a few values. */
function bestProp(datas: Array<Record<string, unknown>>, L: Labeler): string | null {
  if (datas.length < 2) return null;
  const keys = new Set(datas.flatMap((d) => Object.keys(d)));
  let best: { key: string; values: Array<[string, number]> } | null = null;
  for (const key of keys) {
    const vals = datas.map((d) => d[key]).filter((x): x is string | number => typeof x === 'string' || typeof x === 'number');
    if (vals.length < datas.length / 2) continue;
    const counts = new Map<string, number>();
    for (const x of vals) counts.set(String(x), (counts.get(String(x)) ?? 0) + 1);
    if (counts.size < 2 || counts.size > 6) continue;
    const values = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (!best || values.length < best.values.length) best = { key, values };
  }
  if (!best) return null;
  return `${humanKey(best.key)}: ${best.values.map(([v, n]) => `${n} ${L.value(v)}`).join(', ')}`;
}

const now = (o: ReportOpts) => o.now ?? new Date();

const TIER_PHRASES: Record<Tier, string> = {
  bot: 'flagged as bots',
  automated: 'from automated browsers',
  'email-scanner': 'that matched the likely email-scanner pattern',
  datacenter: 'from cloud or hosting networks with no real interaction',
  foreign: 'from outside the home countries that never clicked or typed',
  'no-signal': 'that reported no time and no interaction',
  bounced: 'bounced in under 3 seconds',
  light: 'light visits',
  engaged: 'engaged visits',
  converted: 'converted visits',
};

/** Warnings when a signal the site used to send has gone missing (or never arrived). */
export async function dataChecks(db: Db, siteId: string, at: Date) {
  const out: Array<{ level: 'warn' | 'info'; text: string }> = [];
  const day = 86_400_000;
  const { rows } = await db.query<{ recent: number; with_city: number; last: Date | string | null; week: number }>(
    `SELECT COUNT(*) FILTER (WHERE started_at > $2::timestamptz)::int AS recent,
            COUNT(*) FILTER (WHERE started_at > $2::timestamptz AND geo->>'city' IS NOT NULL)::int AS with_city,
            MAX(started_at) AS last,
            COUNT(*) FILTER (WHERE started_at > $3::timestamptz)::int AS week
       FROM sessions WHERE site_id = $1 AND NOT COALESCE(is_bot, false) AND started_at > $3::timestamptz`,
    [siteId, new Date(at.getTime() - 3 * day).toISOString(), new Date(at.getTime() - 8 * day).toISOString()],
  );
  const r = rows[0];
  if (r) {
    const last = r.last ? new Date(r.last instanceof Date ? r.last : String(r.last)).getTime() : null;
    if (Number(r.week) >= 10 && last != null && at.getTime() - last > day) {
      out.push({ level: 'warn', text: `No visits in the last ${Math.floor((at.getTime() - last) / day * 24)} hours after ${Number(r.week)} in the week before. Check that the tracker still loads.` });
    }
    if (Number(r.recent) >= 10 && Number(r.with_city) === 0) {
      out.push({ level: 'warn', text: `None of the last ${Number(r.recent)} visits has a city. Behind Cloudflare, turn on visitor location headers; elsewhere, set up IP enrichment.` });
    }
  }
  const { rows: v } = await db.query<{ ever: boolean; recent: number }>(
    `SELECT EXISTS (SELECT 1 FROM events WHERE site_id = $1 AND type = 'web_vitals') AS ever,
            (SELECT COUNT(*)::int FROM events WHERE site_id = $1 AND type = 'web_vitals' AND ts > $2::timestamptz) AS recent`,
    [siteId, new Date(at.getTime() - 3 * day).toISOString()],
  );
  if (v[0]?.ever && Number(v[0].recent) === 0 && Number(r?.recent ?? 0) >= 20) {
    out.push({ level: 'warn', text: 'Web Vitals stopped arriving in the last 3 days although visits did not. Check the tracker’s vitals option.' });
  }
  return out;
}
