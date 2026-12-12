import { sendKey as sendKeyOf, type Prospect, type ProspectAttribution, type RollupBy, type Send } from '../../outreach/index.js';
import { domainOf } from '../../outreach/manifest.js';
import type { OutreachModel, UnitRecord } from './model.js';
import type { Tier } from './resolve.js';
import { ACCOUNT_KINDS, entityScore, type OrgKind } from './score.js';

/**
 * Dashboard data for Prospects, Campaigns, Accounts and the hot strip, shaped from a cached
 * model. Ground truth (manifest columns) and inferred numbers (site visits matched to a
 * prospect) stay in separate fields; nothing adds them together.
 */

export type Range = { from: number; to: number };

export const HOT_MS = 86_400_000;
export const NOW_MS = 3_600_000;
export const SMALL_N = 30;

const inRange = (r: UnitRecord, range: Range) => r.t0 >= range.from && r.t0 <= range.to;

type Roll = {
  score: number;
  visits: number;
  days: number;
  views: number;
  engaged: number;
  intent: number;
  conv: string[];
  first: number;
  last: number;
  pages: string[];
  lastText: string;
};

function roll(list: readonly UnitRecord[]): Roll {
  const days = new Set<string>();
  const conv = new Set<string>();
  const pages: string[] = [];
  let views = 0;
  let engaged = 0;
  let intent = 0;
  let first = Infinity;
  let last = -Infinity;
  let lastText = '';
  for (const r of list) {
    days.add(r.day);
    views += r.views;
    engaged += r.engaged;
    intent = Math.max(intent, r.intent);
    for (const c of r.conv) conv.add(c);
    for (const p of r.pages) if (!pages.includes(p)) pages.push(p);
    first = Math.min(first, r.t0);
    if (r.t1 >= last) {
      last = r.t1;
      lastText = r.last;
    }
  }
  return {
    score: entityScore(list.map((r) => r.score), days.size), visits: list.length, days: days.size, views, engaged, intent,
    conv: [...conv], first, last, pages: pages.slice(0, 40), lastText,
  };
}

function prospectInfo(model: OutreachModel, pid: string) {
  const p = model.book.byPid.get(pid);
  if (!p) return null;
  const d = p.toDict();
  return {
    pid, name: d.name, title: d.title, org: d.org, email: d.email, segment: d.segment, campaign: d.campaign, arm: d.arm,
    sender: d.sender, sender_domain: d.sender_domain, tokens: d.tokens, sent: d.sent, planned: d.planned,
    confirmed_send: d.confirmed_send, bounced: d.bounced, replied: d.replied, reply_type: d.reply_type, call_booked: d.call_booked,
    label: p.label(),
  };
}

const iso = (t: number | null) => (t != null && Number.isFinite(t) ? new Date(t).toISOString() : null);

// ---- prospects -----------------------------------------------------------------

export function prospects(model: OutreachModel, range: Range) {
  const byPid = new Map<string, UnitRecord[]>();
  for (const r of model.records) {
    if (r.status !== 'matched' || !r.pid || !inRange(r, range)) continue;
    const list = byPid.get(r.pid);
    if (list) list.push(r);
    else byPid.set(r.pid, [r]);
  }
  const now = model.generated;
  const rows = [...byPid].map(([pid, list]) => {
    const x = roll(list);
    const info = prospectInfo(model, pid);
    const reasons = [...new Set(list.flatMap((r) => r.reasons))];
    return {
      ...info!,
      confidence: Math.max(...list.map((r) => r.confidence)),
      reasons: reasons.slice(0, 8),
      link_opened: list.some((r) => r.linkOpened),
      /** Credited only through their link: the send has no sent_at yet. */
      inferred_sent: list.some((r) => r.inferredSent),
      forwarded: model.forwarded.get(pid) ?? [],
      sender_check: list.some((r) => r.check !== null),
      score: x.score, visits: x.visits, days: x.days, views: x.views, engaged: x.engaged, intent: x.intent, conv: x.conv,
      first: iso(x.first), last: iso(x.last), last_text: x.lastText,
      hot: now - x.last <= HOT_MS, now: now - x.last <= NOW_MS,
    };
  });
  rows.sort((a, b) => b.score - a.score || (b.last ?? '').localeCompare(a.last ?? ''));

  const notCounted = model.records
    .filter((r) => (r.status === 'ambiguous' || r.status === 'unconfirmed') && inRange(r, range))
    .sort((a, b) => b.t0 - a.t0)
    .map((r) => ({
      at: iso(r.t0), why: r.status as 'ambiguous' | 'unconfirmed', sid: r.sid, org: r.org, place: r.place,
      candidates: r.candidates.slice(0, 4).map((c) => ({ pid: c.pid, label: c.label, confidence: c.confidence })),
      evidence: r.candidates.slice(0, 2).flatMap((c) => c.reasons).slice(0, 4),
    }));

  return {
    generated: iso(model.generated),
    score_help: model.scoreHelp,
    intent_labels: model.intentLabels,
    prospects_total: model.book.prospects.length,
    sends_total: model.sends.length,
    prospects: rows,
    not_counted: notCounted,
  };
}

export function prospectDetail(model: OutreachModel, pid: string) {
  const info = prospectInfo(model, pid);
  if (!info) return null;
  const p = model.book.byPid.get(pid)!;
  const visits = model.records.filter((r) => r.status === 'matched' && r.pid === pid);
  const pending = model.records.filter((r) => (r.status === 'ambiguous' || r.status === 'unconfirmed') && r.candidates.some((c) => c.pid === pid));
  const before = model.records.filter((r) => r.status === 'before_send' && r.pid === pid);
  const inferredAt = new Map<string, number>();
  for (const r of visits) {
    if (r.inferredSent && r.sendKey && r.inferredAt !== null) inferredAt.set(r.sendKey, Math.min(inferredAt.get(r.sendKey) ?? Infinity, r.inferredAt));
  }
  const x = visits.length ? roll(visits) : null;
  const sends = [...model.sendIndex]
    .filter(([, v]) => v.prospect === p)
    .map(([key, v]) => ({
      sent_at_inferred: !v.send.sent && inferredAt.has(key) ? iso(inferredAt.get(key)!) : null,
      id: v.row?.id ?? null, manifest: v.send.manifest, campaign: v.send.campaign, arm: v.send.arm, sender: v.send.sender,
      token: v.send.token, planned_at: iso(v.row?.planned_at ? Date.parse(v.row.planned_at) : null), sent_at: iso(v.send.sent?.getTime() ?? null),
      bounced: v.send.bounced, replied: v.send.replied, call_booked: v.send.call_booked, reply_type: v.send.reply_type,
      stage:v.row?.stage??null,lead_number:v.row?.lead_number??null,touch_2_due:v.row?.touch_2_due??null,hook:v.row?.hook??null,
      next_step:v.row?.next_step??null,waiting_on:v.row?.waiting_on??null,waiting_since:v.row?.waiting_period_at??null,next_step_updated_at:v.row?.next_step_updated_at??null,
      cold: isColdSend(model, v.send),
    }));
  return {
    ...info,
    score_help: model.scoreHelp,
    intent_labels: model.intentLabels,
    forwarded: model.forwarded.get(pid) ?? [],
    sends,
    /** Comments on the prospect's CRM records (newest first): context, never outcomes. */
    crm_notes: [...model.sendIndex.values()]
      .filter((v) => v.prospect === p && v.row)
      .flatMap((v) => (v.row!.crm_notes ?? []).map((n) => ({ ...n, source: v.row!.manifest })))
      .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')),
    summary: x && {
      score: x.score, visits: x.visits, days: x.days, views: x.views, engaged: x.engaged, intent: x.intent, conv: x.conv,
      first: iso(x.first), last: iso(x.last),
    },
    visits: visits
      .slice()
      .reverse()
      .map((r) => ({
        sid: r.sid, at: iso(r.t0), views: r.views, engaged: r.engaged, score: r.score, org: r.org, place: r.place,
        confidence: r.confidence, reasons: r.reasons, link_opened: r.linkOpened, sender_check: r.check !== null,
        timeline: (r.timeline ?? []).map(([t, text]) => ({ at: iso(t), text })),
      })),
    not_counted: pending.map((r) => ({ at: iso(r.t0), why: r.status, sid: r.sid, confidence: r.candidates.find((c) => c.pid === pid)?.confidence ?? 0 })),
    /** Visits with evidence for this prospect from before their send: context only, never counted. */
    before_outreach: before
      .slice()
      .reverse()
      .map((r) => ({ sid: r.sid, at: iso(r.t0), reasons: r.candidates[0]?.reasons ?? [], timeline: (r.timeline ?? []).map(([t, text]) => ({ at: iso(t), text })) })),
  };
}

// ---- campaigns -----------------------------------------------------------------

/** One rollup group. Ground truth: sent..planned_unconfirmed, reply_rate. Inferred: inferred_*, sender_checks. */
export type CampaignRow = {
  key: string;
  sent: number;
  bounced: number;
  replied: number;
  door1: number;
  door2: number;
  calls_booked: number;
  opted_out: number;
  planned_unconfirmed: number;
  reply_rate: number;
  inferred_visited_prospects: number;
  inferred_visits: number;
  inferred_conversions: number;
  inferred_link_opens: number;
  inferred_visit_rate: number;
  /** Sends credited through their link while still without sent_at (in no denominator). */
  inferred_sent: number;
  sender_checks: number;
  /** Confirmed sends of non-cold arms (site setting non_cold_arms): in the counts, not in the rates. */
  non_cold: number;
  /** Delivered cold sends: the denominator of reply_rate and inferred_visit_rate. */
  rate_base: number;
  small_n: boolean;
};

/** Rollup dimensions. `campaign_arm` = each arm within its campaign (arm within wave when waves are campaigns). */
export type CampaignDimension = RollupBy | 'campaign_arm';
export const ROLLUP_DIMENSIONS: CampaignDimension[] = ['arm', 'sender', 'sender_domain', 'campaign', 'campaign_arm', 'segment'];

function sendFields(p: Prospect, s: Send): Record<CampaignDimension, string> {
  const arm = s.arm || p.arm;
  const campaign = s.campaign || s.arm || p.campaign || p.arm;
  return {
    arm, sender: s.sender || p.sender, sender_domain: domainOf(s.sender || p.sender), campaign,
    campaign_arm: campaign && arm && campaign !== arm ? `${campaign} · ${arm}` : campaign || arm, segment: p.segment,
  };
}

function groupKey(model: OutreachModel, sendKey: string, by: CampaignDimension): string | null {
  const v = model.sendIndex.get(sendKey);
  if (!v) return null;
  return sendFields(v.prospect, v.send)[by] || '(none)';
}

/**
 * Whether a send counts as cold outreach: decided by the send's OWN arm only (never the
 * prospect's arm from another send); a blank arm is cold. Used by rollups, prospect detail and
 * per-send analytics alike.
 */
export function isColdSend(model: OutreachModel, send: { readonly arm: string | null | undefined }): boolean {
  const arm = (send.arm ?? '').trim().toLowerCase();
  return !arm || !model.nonColdArms.has(arm);
}

/** Python's round-half-to-even at 3 decimals, as the reference rollup rounds. */
function round3(value: number): number {
  if (Number.isInteger(value * 16) && (value * 1000) % 1 === 0.5) {
    const lower = Math.floor(value * 1000);
    return (lower + (lower % 2)) / 1000;
  }
  return Number(value.toFixed(3));
}

type RollupCounts = {
  key: string; sent: number; bounced: number; replied: number; calls_booked: number; planned_unconfirmed: number;
  inferred_visited_prospects: number; inferred_visits: number; inferred_conversions: number; inferred_link_opens: number;
  reply_rate: number; inferred_visit_rate: number; non_cold: number; cold_sent: number; rate_base: number;
};

/**
 * Book.rollup's arithmetic (same groups, counts and rounding; test/outreach/attio.test.ts checks it
 * against Book.rollup) over Dossier's dimensions, with non-cold sends counted but left out of the
 * rates: reply_rate and inferred_visit_rate are over delivered cold sends only.
 */
export function rollupSends(model: OutreachModel, attribution: Readonly<Record<string, ProspectAttribution>>, by: CampaignDimension): RollupCounts[] {
  const rows = new Map<string, RollupCounts & { cold_bounced: number; cold_replied: number; cold_visited: number }>();
  for (const p of new Set(model.book.prospects)) {
    const a = Object.hasOwn(attribution, p.pid) ? attribution[p.pid] : undefined;
    for (const s of p.sends) {
      const key = sendFields(p, s)[by] || '(none)';
      let r = rows.get(key);
      if (!r) {
        r = {
          key, sent: 0, bounced: 0, replied: 0, calls_booked: 0, planned_unconfirmed: 0, inferred_visited_prospects: 0, inferred_visits: 0,
          inferred_conversions: 0, inferred_link_opens: 0, reply_rate: 0, inferred_visit_rate: 0, non_cold: 0, cold_sent: 0, rate_base: 0,
          cold_bounced: 0, cold_replied: 0, cold_visited: 0,
        };
        rows.set(key, r);
      }
      if (!s.sent) {
        r.planned_unconfirmed++;
        continue;
      }
      const cold = isColdSend(model, s);
      r.sent++;
      r.bounced += Number(s.bounced);
      r.replied += Number(s.replied);
      r.calls_booked += Number(s.call_booked);
      const sa = a?.sends[sendKeyOf(p, s)];
      if (sa) {
        r.inferred_visited_prospects++;
        r.inferred_visits += sa.inferred_visits;
        r.inferred_conversions += Number(sa.inferred_converted);
        r.inferred_link_opens += Number(sa.link_opened);
      }
      if (!cold) {
        r.non_cold++;
        continue;
      }
      r.cold_sent++;
      r.cold_bounced += Number(s.bounced);
      r.cold_replied += Number(s.replied);
      r.cold_visited += Number(Boolean(sa));
    }
  }
  return [...rows.keys()].sort().map((key) => {
    const { cold_bounced, cold_replied, cold_visited, ...row } = rows.get(key)!;
    row.rate_base = row.cold_sent - cold_bounced;
    row.reply_rate = row.rate_base > 0 ? round3(cold_replied / row.rate_base) : 0;
    row.inferred_visit_rate = row.rate_base > 0 ? round3(cold_visited / row.rate_base) : 0;
    return row;
  });
}

export function campaigns(model: OutreachModel, range: Range) {
  // Inferred columns come from visits in the range, through the same rollup code as the reference.
  const byProspect: Record<string, ProspectAttribution> = {};
  const matched = model.records.filter((r) => r.status === 'matched' && r.pid && inRange(r, range));
  // Visits credited to a send that only has an inferred send time stay out of the rollup (its
  // send is not in the denominator); they are counted separately as inferred sends.
  const inferredSends = new Map<string, Set<string>>();
  for (const r of matched) {
    if (r.inferredSent) {
      if (r.sendKey) for (const by of ROLLUP_DIMENSIONS) {
        const g = `${by}\0${groupKey(model, r.sendKey, by)}`;
        inferredSends.set(g, (inferredSends.get(g) ?? new Set()).add(r.sendKey));
      }
      continue;
    }
    const a = (byProspect[r.pid!] ??= {
      inferred_visits: 0, inferred_converted: false, link_opened: false, best: 0, last: null, reasons: [],
      forwarded_suspect: false, forwarded_reasons: [], sends: {},
    });
    a.inferred_visits++;
    a.inferred_converted ||= r.converted;
    a.link_opened ||= r.linkOpened;
    if (r.sendKey) {
      const sa = (a.sends[r.sendKey] ??= { inferred_visits: 0, inferred_converted: false, link_opened: false });
      sa.inferred_visits++;
      sa.inferred_converted ||= r.converted;
      sa.link_opened ||= r.linkOpened;
    }
  }
  // Outcomes the reference rollup does not have (CRM stages), counted the same way: confirmed sends only.
  const extra = new Map<string, { door1: number; door2: number; opted_out: number }>();
  for (const by of ROLLUP_DIMENSIONS) {
    for (const [key, v] of model.sendIndex) {
      if (!v.send.sent || !v.row) continue;
      const g = `${by}\0${groupKey(model, key, by)}`;
      const x = extra.get(g) ?? { door1: 0, door2: 0, opted_out: 0 };
      x.door1 += Number(v.row.door1);
      x.door2 += Number(v.row.door2);
      x.opted_out += Number(v.row.opted_out);
      extra.set(g, x);
    }
  }
  const checkRecords = model.records.filter((r) => r.check !== null && r.check >= range.from && r.check <= range.to);
  const rollups = {} as Record<CampaignDimension, CampaignRow[]>;
  for (const by of ROLLUP_DIMENSIONS) {
    {
      const checks = new Map<string, Set<string>>();
      for (const r of checkRecords) {
        if (r.status !== 'matched' || !r.sendKey || !r.pid) continue;
        const key = groupKey(model, r.sendKey, by);
        if (!key) continue;
        const set = checks.get(key) ?? new Set<string>();
        set.add(r.pid);
        checks.set(key, set);
      }
      const rows: CampaignRow[] = rollupSends(model, byProspect, by).map((row) => {
        const { key, sent, bounced, replied, calls_booked, planned_unconfirmed, reply_rate, inferred_visited_prospects, inferred_visits,
          inferred_conversions, inferred_link_opens, inferred_visit_rate, non_cold, rate_base, cold_sent } = row;
        const more = extra.get(`${by}\0${key}`) ?? { door1: 0, door2: 0, opted_out: 0 };
        return {
          key, sent, bounced, replied, door1: more.door1, door2: more.door2, opted_out: more.opted_out, calls_booked, planned_unconfirmed, reply_rate, inferred_visited_prospects, inferred_visits,
          inferred_conversions, inferred_link_opens, inferred_visit_rate,
          inferred_sent: inferredSends.get(`${by}\0${key}`)?.size ?? 0, sender_checks: checks.get(key)?.size ?? 0, non_cold, rate_base,
          small_n: cold_sent < SMALL_N,
        };
      });
      rows.sort((a, b) => b.sent - a.sent || b.planned_unconfirmed - a.planned_unconfirmed || a.key.localeCompare(b.key));
      rollups[by] = rows;
    }
  }

  const armRows = rollups.arm;
  const sent = armRows.reduce((n, r) => n + r.sent, 0);
  const planned = armRows.reduce((n, r) => n + r.planned_unconfirmed, 0);
  const nonCold = armRows.reduce((n, r) => n + r.non_cold, 0);
  const notCounted = model.records.filter((r) => (r.status === 'ambiguous' || r.status === 'unconfirmed') && inRange(r, range)).length;
  return {
    generated: iso(model.generated),
    sender_check_page: model.senderCheckPage,
    totals: {
      sent, planned_unconfirmed: planned, non_cold: nonCold,
      sender_checks: checkRecords.length,
      sender_checks_matched: checkRecords.filter((r) => r.status === 'matched').length,
      optouts: checkRecords.filter((r) => r.optout).length,
      link_visits: matched.filter((r) => r.linkOpened).length,
      matched_prospects: new Set(matched.map((r) => r.pid)).size,
      not_counted: notCounted,
    },
    rollups,
    checks: checkRecords
      .slice()
      .sort((a, b) => b.check! - a.check!)
      .slice(0, 200)
      .map((r) => {
        const info = r.status === 'matched' && r.pid ? prospectInfo(model, r.pid) : null;
        return {
          at: iso(r.check), sid: r.sid, pid: info?.pid ?? null, prospect: info?.label ?? null, org: r.org, place: r.place, device: r.device,
          pages: r.pages.slice(0, 12), optout: r.optout,
        };
      }),
  };
}

// ---- accounts ------------------------------------------------------------------

const accountKey = (r: UnitRecord) => `${r.org}|${r.asn ?? ''}`;

export function accounts(model: OutreachModel, range: Range) {
  const kinds: Partial<Record<OrgKind | 'unknown', number>> = {};
  let total = 0;
  for (const [t, kind] of model.kinds) {
    if (t < range.from || t > range.to) continue;
    const k = kind ?? 'unknown';
    kinds[k] = (kinds[k] ?? 0) + 1;
    total++;
  }
  const groups = new Map<string, UnitRecord[]>();
  for (const r of model.records) {
    if (!r.org || !r.kind || !ACCOUNT_KINDS.has(r.kind) || !inRange(r, range)) continue;
    const key = accountKey(r);
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const now = model.generated;
  const rows = [...groups.values()].map((list) => {
    const r0 = list[0]!;
    const x = roll(list);
    const pids = [...new Set(list.filter((r) => r.status === 'matched' && r.pid).map((r) => r.pid!))];
    return {
      org: r0.org!, asn: r0.asn, kind: r0.kind!, target: r0.kind === 'target',
      score: x.score, visits: x.visits, days: x.days, views: x.views, engaged: x.engaged, intent: x.intent, conv: x.conv,
      first: iso(x.first), last: iso(x.last), last_text: x.lastText, hot: now - x.last <= HOT_MS, now: now - x.last <= NOW_MS,
      prospects: pids.map((pid) => ({ pid, label: prospectInfo(model, pid)?.label ?? pid })),
    };
  });
  rows.sort((a, b) => b.score - a.score || (b.last ?? '').localeCompare(a.last ?? ''));
  return { generated: iso(model.generated), score_help: model.scoreHelp, intent_labels: model.intentLabels, kinds, total, accounts: rows };
}

export function accountDetail(model: OutreachModel, org: string, asn: number | null) {
  const list = model.records.filter((r) => r.org === org && (asn == null || r.asn === asn) && r.kind && ACCOUNT_KINDS.has(r.kind));
  if (!list.length) return null;
  const x = roll(list);
  return {
    org, asn: list[0]!.asn, kind: list[0]!.kind, target: list[0]!.kind === 'target', score_help: model.scoreHelp, intent_labels: model.intentLabels,
    summary: { score: x.score, visits: x.visits, days: x.days, views: x.views, engaged: x.engaged, intent: x.intent, conv: x.conv, first: iso(x.first), last: iso(x.last) },
    visits: list
      .slice()
      .reverse()
      .slice(0, 200)
      .map((r) => ({
        sid: r.sid, at: iso(r.t0), pages: r.pages, views: r.views, engaged: r.engaged, score: r.score, place: r.place,
        prospect: r.status === 'matched' && r.pid ? { pid: r.pid, label: prospectInfo(model, r.pid)?.label ?? r.pid } : null,
      })),
  };
}

// ---- hot right now -------------------------------------------------------------

export function hot(model: OutreachModel) {
  const now = model.generated;
  const all: Range = { from: -Infinity, to: Infinity };
  const items: Array<{ kind: 'prospect' | 'account'; key: string; who: string; sub: string; what: string; at: string; now: boolean; score: number }> = [];
  for (const p of prospects(model, all).prospects) {
    if (!p.last || now - Date.parse(p.last) > HOT_MS) continue;
    items.push({
      kind: 'prospect', key: p.pid, who: p.name || p.org || p.email || p.pid, sub: p.name && p.org ? p.org : p.campaign,
      what: p.last_text, at: p.last, now: p.now, score: p.score,
    });
  }
  for (const a of accounts(model, all).accounts) {
    if (!a.target || a.prospects.length || !a.last || now - Date.parse(a.last) > HOT_MS) continue;
    items.push({ kind: 'account', key: a.org, who: a.org, sub: 'target network', what: a.last_text, at: a.last, now: a.now, score: a.score });
  }
  items.sort((a, b) => Number(b.now) - Number(a.now) || b.score - a.score || b.at.localeCompare(a.at));
  const checks = model.records.filter((r) => r.check !== null && now - r.check <= HOT_MS);
  return {
    generated: iso(now),
    items: items.slice(0, 8),
    more: Math.max(0, items.length - 8),
    sender_check_page: model.senderCheckPage,
    sender_checks: { day: checks.length, hour: checks.filter((r) => now - r.check! <= NOW_MS).length },
  };
}

// ---- per-send analytics (for CRM push-back) --------------------------------------

/** Inferred site activity per send, all time. Never written into ground-truth columns. */
export type SendAnalytics = {
  pages: string[];
  reasons: string[];
  send_id: number;
  external_id: string | null;
  source: string;
  email: string;
  campaign: string | null;
  arm: string;
  link: string | null;
  visits: number;
  last_visit: string | null;
  engaged_seconds: number;
  lead_score: number;
  hot: boolean;
  checked_our_email: boolean;
  scanned_own_domain: boolean;
  link_opened: boolean;
  match_confidence: number | null;
  /** Evidence tier of the most confident credited visit (token, recognized, scan, org, town). */
  match_tier: Tier | null;
  /** Credited visits that arrived through the send's tracked link. */
  link_opens: number;
  /** Distinct conversions (goals, contact clicks) across credited visits. */
  conversions: string[];
  /** sent: confirmed sent_at; inferred_sent: no sent_at but their link was used after the planned time; planned. */
  send_status: 'sent' | 'inferred_sent' | 'planned' | 'excluded';
  /** False for non-cold arms (site setting non_cold_arms): left out of cold-outreach rates. */
  cold: boolean;
  sent_at_inferred: string | null;
};

export function sendAnalytics(model: OutreachModel): SendAnalytics[] {
  const keyOfRow = new Map<number, string>();
  for (const [key, v] of model.sendIndex) if (v.row) keyOfRow.set(v.row.id, key);
  const bySend = new Map<string, UnitRecord[]>();
  for (const r of model.records) {
    if (r.status !== 'matched' || !r.sendKey) continue;
    const list = bySend.get(r.sendKey);
    if (list) list.push(r);
    else bySend.set(r.sendKey, [r]);
  }
  // Excluded sends are included with no activity (they are in no book), so a CRM push clears
  // whatever it wrote before the send was excluded.
  return model.sends
    .map((s) => {
      const key = keyOfRow.get(s.id);
      const list = (key && bySend.get(key)) || [];
      const x = list.length ? roll(list) : null;
      return {
        pages: [...new Set(list.flatMap((r) => r.pages))],
        reasons: [...new Set(list.flatMap((r) => r.reasons))],
        send_id: s.id, external_id: s.external_id, source: s.manifest, email: s.email, campaign: s.campaign, arm: s.arm, link: s.link_id,
        visits: list.length, last_visit: x ? iso(x.last) : null, engaged_seconds: x?.engaged ?? 0, lead_score: x?.score ?? 0,
        hot: x ? model.generated - x.last <= HOT_MS : false, checked_our_email: list.some((r) => r.check !== null),
        scanned_own_domain: list.some((r) => r.scannedOwn), link_opened: list.some((r) => r.linkOpened),
        match_confidence: list.length ? Math.max(...list.map((r) => r.confidence)) : null,
        match_tier: list.length ? list.reduce((a, b) => (b.confidence > a.confidence ? b : a)).tier : null,
        link_opens: list.filter((r) => r.linkOpened).length,
        conversions: x?.conv ?? [],
        cold: isColdSend(model, s),
        send_status: s.excluded ? 'excluded' : s.sent_at ? 'sent' : list.some((r) => r.inferredSent) ? 'inferred_sent' : 'planned',
        sent_at_inferred: !s.sent_at && list.some((r) => r.inferredAt !== null) ? iso(Math.min(...list.filter((r) => r.inferredAt !== null).map((r) => r.inferredAt!))) : null,
      };
    });
}
