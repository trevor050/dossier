import type { Db } from '../db.js';
import { sessionScope } from '../scope.js';
import {
  pulseCampaignLabel, pulseDeviceLabel, pulseEngaged, pulseLocalTime,
  pulseNetworkLabel, pulsePlaceLabel, pulseSourceLabel,
} from './pulse-dimensions.js';
import { filterQuality, loadSegment, type ReportOpts } from './report.js';
import { addDays, buckets, dayKey, dayStart, hourKey, resolveWindow, type Window } from './range.js';
import { labeler, type Labeler } from './segments.js';
import { groupBy, median } from './stats.js';
import { CONTACT_CONVERSIONS, firstSessionAt, qualityPopulation, type Visit, type VisitEvent, type VisitQuery } from './visits.js';

type Counts = { visits: number; people: number; views: number; engaged: number; conversions: number };
type Summary = Counts & { seconds: number | null; returning: number };
type Breakdown = { label: string; visits: number; engaged: number; conversions: number };
type Action = {
  key: string; label: string; page: string; count: number; visits: number;
  subject?: string; subjectLabel?: string;
};
type Page = { path: string; label: string; views: number; visits: number; seconds: number | null; deep: number; exits: number };
type Section = { key: string; label: string; page: string; visits: number; seconds: number };

export type PulseConfig = {
  /** Exact action type then subject code, with publisher-supplied labels. */
  subjects?: Record<string, Record<string, string>>;
  /** Ordered action allowlist. Omit to discover action types in the selected period. */
  actions?: string[];
};

export type PulseCohort = {
  sourceLabel?: string | null;
  campaign?: string | null;
  device?: string | null;
  place?: string | null;
  network?: string | null;
};

export type Pulse = {
  tz: string; range: string; from: string; to: string; firstData: string | null; truncated: boolean; hourly: boolean;
  quality: ReturnType<typeof qualityPopulation>;
  current: Summary; previous: Summary | null;
  series: Array<{ key: string; visits: number | null; people: number | null; views: number | null; engaged: number | null; conversions: number | null; previous: Counts | null }>;
  hours: number[][];
  pages: Page[];
  sources: Breakdown[]; networks: Breakdown[]; places: Breakdown[]; devices: Breakdown[]; campaigns: Breakdown[];
  actions: Action[];
  sections: Section[];
};

const ROW_LIMIT = 100;
const ACTION_TYPE_LIMIT = 200;
const SERIES_LIMIT = 4000;
const TRACKER_EVENTS = '^(visit|pageview|section_view|section_enter|scroll_depth|hover|perf|web_vitals|js_error|not_found|click_target|click_link|visit_vid|fingerprint_ready|link_pending|dossier_.*)$';
const trackerEvent = new RegExp(TRACKER_EVENTS);

function counts(visits: Visit[]): Counts {
  return {
    visits: visits.length,
    people: new Set(visits.map(v => v.vid)).size,
    views: visits.reduce((total, v) => total + v.views.length, 0),
    engaged: visits.filter(pulseEngaged).length,
    conversions: visits.filter(v => v.conversions.size > 0).length,
  };
}

function summary(visits: Visit[]): Summary {
  return {
    ...counts(visits),
    seconds: median(visits.flatMap(v => v.engaged == null ? [] : [v.engaged])),
    returning: visits.filter(v => v.returning).length,
  };
}

function breakdown(visits: Visit[], key: (v: Visit) => string | null): Breakdown[] {
  const rows = [...groupBy(visits, key)].map(([label, group]) => ({
    label,
    visits: group.length,
    engaged: group.filter(pulseEngaged).length,
    conversions: group.filter(v => v.conversions.size > 0).length,
  }));
  return rows.sort((a, b) => b.visits - a.visits || a.label.localeCompare(b.label)).slice(0, ROW_LIMIT);
}

async function discoverActions(db: Db, o: ReportOpts, w: Window): Promise<string[]> {
  const scope = sessionScope({ ...o, from: w.from, to: w.to });
  // Discover only action types attached to scoped visits. Tracker events cannot fill the limit.
  const { rows } = await db.query<{ type: string }>(
    `SELECT e.type
       FROM sessions s JOIN events e ON e.site_id = s.site_id AND e.sid = s.sid
      WHERE ${scope.where} AND ($6::text IS NULL OR s.host = $6::text)
        AND e.ts <= $3::timestamptz AND ($5::boolean OR e.staff = false)
        AND e.type !~ $7
      GROUP BY e.type ORDER BY COUNT(*) DESC, e.type LIMIT ${ACTION_TYPE_LIMIT + 1}`,
    [...scope.params, o.host, TRACKER_EVENTS],
  );
  return rows.map(row => row.type);
}

function knownSubject(e: VisitEvent, labels: Record<string, string> | undefined) {
  if (!labels || !e.data || !Object.hasOwn(e.data, 'subject')) return null;
  const code = e.data.subject;
  // Subject codes are nonempty identifiers of at most 200 characters.
  if (typeof code !== 'string' || !code || code.length > 200 || !Object.hasOwn(labels, code)) return null;
  const label = labels[code];
  return typeof label === 'string' && label.trim() ? { subject: code, subjectLabel: label } : null;
}

type ActionStats = { count: number; sids: Set<string> };
type SubjectStats = ActionStats & Required<Pick<Action, 'subject' | 'subjectLabel'>>;
type ActionGroup = ActionStats & Pick<Action, 'key' | 'label' | 'page'> & { subjects: Map<string, SubjectStats> | null };

function actionRows(visits: Visit[], labels: Labeler, config: PulseConfig): Action[] {
  const groups = new Map<string, ActionGroup>();
  const order = config.actions && new Map([...new Set(config.actions)].map((key, i) => [key, i]));
  const subjectLabels = config.subjects;
  for (const v of visits) {
    for (const e of v.events) {
      const id = JSON.stringify([e.type, e.page]);
      const codes = subjectLabels && Object.hasOwn(subjectLabels, e.type) ? subjectLabels[e.type] : undefined;
      let group = groups.get(id);
      if (!group) {
        group = { key: e.type, label: labels.event(e.type), page: e.page, count: 0, sids: new Set(), subjects: codes ? new Map() : null };
        groups.set(id, group);
      }
      group.count++;
      group.sids.add(v.sid);
      if (!group.subjects) continue;
      const subject = knownSubject(e, codes);
      // A generic action/page drilldown includes every subject. Use one generic row
      // when any occurrence is unlabelled so its count still agrees with that link.
      if (!subject) {
        group.subjects = null;
        continue;
      }
      let detail = group.subjects.get(subject.subject);
      if (!detail) {
        detail = { ...subject, count: 0, sids: new Set() };
        group.subjects.set(subject.subject, detail);
      }
      detail.count++;
      detail.sids.add(v.sid);
    }
  }

  const rows: Action[] = [];
  for (const { key, label, page, count, sids, subjects } of groups.values()) {
    if (!subjects) {
      rows.push({ key, label, page, count, visits: sids.size });
      continue;
    }
    for (const { subject, subjectLabel, count, sids } of subjects.values()) {
      rows.push({ key, label, page, count, visits: sids.size, subject, subjectLabel });
    }
  }
  return rows.sort((a, b) =>
    (order ? order.get(a.key)! - order.get(b.key)! : 0) || b.count - a.count ||
    a.key.localeCompare(b.key) || a.page.localeCompare(b.page) || (a.subject ?? '').localeCompare(b.subject ?? ''),
  ).slice(0, ROW_LIMIT);
}

function contentRows(visits: Visit[], labels: Labeler) {
  const pages = new Map<string, { views: number; sids: Set<string>; seconds: number[]; deep: number; exits: number }>();
  const sections = new Map<string, Omit<Section, 'visits'> & { sids: Set<string> }>();
  for (const v of visits) {
    for (const [i, view] of v.views.entries()) {
      let page = pages.get(view.path);
      if (!page) {
        page = { views: 0, sids: new Set(), seconds: [], deep: 0, exits: 0 };
        pages.set(view.path, page);
      }
      page.views++;
      page.sids.add(v.sid);
      if (view.active != null) {
        page.seconds.push(view.active);
        if (view.active >= 30) page.deep++;
      }
      if (i === v.views.length - 1) page.exits++;

      for (const s of view.sections ?? []) {
        const id = JSON.stringify([view.path, s.key]);
        let section = sections.get(id);
        if (!section) {
          section = { key: s.key, page: view.path, label: labels.section(s.key, s.label), seconds: 0, sids: new Set() };
          sections.set(id, section);
        }
        section.sids.add(v.sid);
        section.seconds += s.seconds;
      }
    }
  }
  const pageRows: Page[] = [...pages].map(([path, p]) => ({
    path, label: labels.page(path), views: p.views, visits: p.sids.size, seconds: median(p.seconds), deep: p.deep, exits: p.exits,
  }));
  const sectionRows: Section[] = [...sections.values()].map(({ sids, ...s }) => ({ ...s, visits: sids.size }));
  return {
    pages: pageRows.sort((a, b) => b.views - a.views || a.path.localeCompare(b.path)).slice(0, ROW_LIMIT),
    sections: sectionRows.sort((a, b) => b.seconds - a.seconds || a.key.localeCompare(b.key) || a.page.localeCompare(b.page)).slice(0, ROW_LIMIT),
  };
}

function trends(w: Window, first: Date | null, visits: Visit[], prior: Visit[] | null) {
  const bucket = (t: number) => w.hourly ? hourKey(t, w.tz) : dayKey(t, w.tz);
  const hours = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const currentByKey = groupBy(visits, v => {
    const local = pulseLocalTime(v.start, w.tz);
    hours[local.weekday]![local.hour]!++;
    return w.hourly ? local.bucket : local.bucket.slice(0, 10);
  });
  const priorByKey = groupBy(prior ?? [], v => bucket(v.start));
  const priorKeys = prior && w.prev ? new Set(buckets({ ...w, ...w.prev })) : null;
  const firstKey = first ? bucket(first.getTime()) : null;
  const shift = w.range === 'today' ? 1 : w.range === '7d' ? 7 : w.range === '30d' ? 30 : 90;
  const earliestKey = addDays(dayKey(w.to, w.tz), 1 - SERIES_LIMIT);
  const seriesTruncated = w.range === 'all' && dayKey(w.from, w.tz) < earliestKey;
  const seriesWindow = seriesTruncated ? { ...w, from: dayStart(earliestKey, w.tz) } : w;
  const series: Pulse['series'] = buckets(seriesWindow).map(key => {
    const c = firstKey != null && key >= firstKey ? counts(currentByKey.get(key) ?? []) : null;
    const priorKey = priorKeys ? addDays(key.slice(0, 10), -shift) + key.slice(10) : '';
    return {
      key,
      visits: c?.visits ?? null,
      people: c?.people ?? null,
      views: c?.views ?? null,
      engaged: c?.engaged ?? null,
      conversions: c?.conversions ?? null,
      previous: priorKeys?.has(priorKey) ? counts(priorByKey.get(priorKey) ?? []) : null,
    };
  });
  return { series, hours, seriesTruncated };
}

/** Aggregated analytics with opt-in subject labels and no visitor identifiers or raw event payloads. */
export async function pulse(db: Db, o: ReportOpts, config: PulseConfig = {}, cohort?: PulseCohort): Promise<Pulse> {
  const now = o.now ?? new Date();
  const earliest = await firstSessionAt(db, o.siteId);
  const first = earliest && earliest <= now ? earliest : null;
  const w = resolveWindow(o.range, o.site.settings.timezone, now, first);
  const base: Omit<VisitQuery, 'from' | 'to'> = {
    siteId: o.siteId,
    includeBots: true,
    includeStaff: o.includeStaff,
    host: o.host,
    goals: o.config.goals,
    ownHosts: o.site.hosts,
    tz: w.tz,
    maxKeptEvents: o.maxKeptEvents,
  };
  const load = (query: VisitQuery) => loadSegment(db, { ...o, quality: 'all' }, query, { prospects: false });
  const current = async () => {
    const types = config.actions
      ? [...new Set(config.actions)].filter(type => !trackerEvent.test(type))
      : await discoverActions(db, o, w);
    const typesTruncated = config.actions == null && types.length > ACTION_TYPE_LIMIT;
    const eventTypes = typesTruncated ? types.slice(0, ACTION_TYPE_LIMIT) : types;
    return { loaded: await load({ ...base, from: w.from, to: w.to, eventTypes }), typesTruncated };
  };
  // Comparisons need complete baseline coverage. The prior load needs visit facts and
  // conversions, but no custom action details.
  const [{ loaded, typesTruncated }, prior] = await Promise.all([
    current(),
    w.prev && first && first <= w.prev.from ? load({ ...base, ...w.prev, includeBots: o.includeBots }) : null,
  ]);

  const { sourceLabel, campaign, device, place, network } = cohort ?? {};
  const filterCohort = (visits: Visit[]) => {
    if (sourceLabel == null && campaign == null && device == null && place == null && network == null) return visits;
    return visits.filter(v =>
      (sourceLabel == null || pulseSourceLabel(v) === sourceLabel) &&
      (campaign == null || pulseCampaignLabel(v) === campaign) &&
      (device == null || pulseDeviceLabel(v) === device) &&
      (place == null || pulsePlaceLabel(v) === place) &&
      (network == null || pulseNetworkLabel(v) === network),
    );
  };
  const population = filterCohort(loaded.visits);
  const visits = filterQuality(population, o.quality, o.includeBots);
  const before = prior ? filterQuality(filterCohort(prior.visits), o.quality, o.includeBots) : null;
  const labels = labeler(o.site.settings, new Map([
    ...o.config.goals.map((g): [string, string] => [g.name, g.label]),
    ...Object.entries(CONTACT_CONVERSIONS),
  ]));
  const { series, hours, seriesTruncated } = trends(w, first, visits, before);
  return {
    tz: w.tz,
    range: w.range,
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    firstData: first?.toISOString() ?? null,
    hourly: w.hourly,
    truncated: loaded.truncated || (prior?.truncated ?? false) || typesTruncated || seriesTruncated,
    quality: qualityPopulation(population, visits),
    current: summary(visits),
    previous: before ? summary(before) : null,
    series,
    hours,
    ...contentRows(visits, labels),
    sources: breakdown(visits, pulseSourceLabel),
    networks: breakdown(visits, pulseNetworkLabel),
    places: breakdown(visits, pulsePlaceLabel),
    devices: breakdown(visits, pulseDeviceLabel),
    campaigns: breakdown(visits, pulseCampaignLabel),
    actions: actionRows(visits, labels, loaded.truncated ? { actions: config.actions } : config),
  };
}
