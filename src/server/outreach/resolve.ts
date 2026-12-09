import { ATTRIBUTE_MIN } from '../../outreach/index.js';
import type { Book, OutreachEvent, Prospect, Send, Signal } from '../../outreach/index.js';

/**
 * Dossier's attribution policy
 * ----------------------------
 * The matcher port (`src/outreach`) finds the evidence; this module decides what it credits
 * (rulings in docs/design/v0.4.md §9). For one visit:
 *
 * 1. Discover candidates without regard to timing: the matcher runs on the whole visit and on
 *    every suffix that starts at a send time inside it, so evidence after a send is found even
 *    when the visit began before it.
 * 2. Build each candidate's options, each tied to ONE stored send that defines the boundary:
 *    - token: the link's own send, confirmed at or before the click, or (no sent_at) planned
 *      before it: an inferred send whose boundary is the click. A token that fails its own
 *      send is not evidence and never borrows another send.
 *    - recognized: a browser that opened exactly one prospect's link inherits the send that
 *      link credited (inferred included). Identity evidence, like the token.
 *    - scan / org / town (weak tiers): the latest confirmed send with such evidence at or after
 *      its sent_at. Weak tiers never credit a send without sent_at.
 * 3. Strict tier precedence (token > recognized > scan > org > town). The strongest tier with
 *    a candidate decides; ranking and ambiguity use only that tier's signals. Weaker evidence
 *    is kept as explanation.
 * 4. Only events at or after the selected send's boundary count; earlier ones are context.
 */

export type Tier = 'token' | 'recognized' | 'scan' | 'org' | 'town';
export const TIER_ORDER: Tier[] = ['token', 'recognized', 'scan', 'org', 'town'];

/** A later visit from the browser that opened a prospect's link (not cookieless). */
export const RECOGNIZED_CONFIDENCE = 0.95;
const AMBIGUOUS_MARGIN = 0.2;
const AMBIGUOUS_MIN = 0.4;
/** Below this an unconfirmed candidate is not worth listing as "send not confirmed". */
const UNCONFIRMED_LISTING_MIN = 0.45;
const UNCONFIRMED_CAP = 0.5;

type TimedEvent = OutreachEvent & { _t: number };

export type Candidate = { prospect: Prospect; confidence: number; reasons: string[] };

export type Credit = {
  status: 'matched' | 'ambiguous' | 'unconfirmed' | 'before_send' | null;
  prospect: Prospect | null;
  confidence: number;
  reasons: string[];
  tier: Tier | null;
  /** The one stored send this visit counts for. */
  send: Send | null;
  /** Credited through its tracked link (or that link's browser) while the send has no sent_at. */
  inferredSent: boolean;
  /** For an inferred send: when its link was used (the inferred sent time). */
  inferredAt: number | null;
  /** Events before this time are context only (before outreach). */
  cutoff: number | null;
  linkOpened: boolean;
  candidates: Candidate[];
};

/** A browser (visitor id) that arrived through prospects' links, with the first time per prospect. */
export type Recognition = Map<string, Map<string, { prospect: Prospect; token: string; at: number }>>;

const none = (): Credit => ({
  status: null, prospect: null, confidence: 0, reasons: [], tier: null, send: null, inferredSent: false, inferredAt: null, cutoff: null, linkOpened: false,
  candidates: [],
});

const combine = (cs: number[]) => Math.round((1 - cs.reduce((miss, c) => miss * (1 - c), 1)) * 1000) / 1000;

function earliestConfirmed(p: Prospect): number | null {
  let t: number | null = null;
  for (const s of p.sends) if (s.sent && (t === null || s.sent.getTime() < t)) t = s.sent.getTime();
  return t;
}

/** clickAt: when the link was used (token and recognized options); an inferred send's inferred sent time. */
type Boundary = { send: Send; inferred: boolean; boundary: number; clickAt: number | null };

/**
 * The send a link use credits, judged against the link's OWN sends only: one confirmed at or
 * before the use, else one without sent_at planned at or before it (inferred; boundary = the use).
 */
export function tokenSend(p: Prospect, token: string, time: number): Boundary | null {
  const own = p.sends.filter((s) => s.token === token);
  let confirmed: Send | null = null;
  for (const s of own) if (s.sent && s.sent.getTime() <= time && (!confirmed || s.sent > confirmed.sent!)) confirmed = s;
  if (confirmed) return { send: confirmed, inferred: false, boundary: confirmed.sent!.getTime(), clickAt: time };
  let planned: Send | null = null;
  for (const s of own) if (!s.sent && s.planned && s.planned.getTime() <= time && (!planned || s.planned > planned.planned!)) planned = s;
  return planned ? { send: planned, inferred: true, boundary: time, clickAt: time } : null;
}

type TierEntry = { confidence: number; reason: string };
type Option = Boundary & { tier: Tier; entries: TierEntry[] };

export class Resolver {
  /** Every send time (sent and planned), sorted: where a visit's suffixes may start. */
  private readonly boundaries: number[];

  constructor(
    private readonly book: Book,
    private readonly recognition: Recognition = new Map(),
  ) {
    const times = new Set<number>();
    for (const p of book.prospects) {
      for (const s of p.sends) {
        if (s.sent) times.add(s.sent.getTime());
        if (s.planned) times.add(s.planned.getTime());
      }
    }
    this.boundaries = [...times].sort((a, b) => a - b);
  }

  resolve(events: readonly TimedEvent[], visitor?: { vid: string; cookieless: boolean } | null): Credit {
    const n = events.length;
    if (!n) return none();
    const first = events[0]!._t;
    const last = events[n - 1]!._t;
    const indexAt = (t: number) => {
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (events[mid]!._t < t) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const memo = new Map<number, Signal[]>();
    const suffix = (i: number): Signal[] => {
      let s = memo.get(i);
      if (!s) memo.set(i, (s = i >= n ? [] : this.book.matchSignals(i === 0 ? events : events.slice(i))));
      return s;
    };

    // 1. Discovery: the whole visit and every suffix starting at a send time inside it.
    const starts = new Set([0]);
    for (let k = this.lowerBound(first); k < this.boundaries.length && this.boundaries[k]! <= last; k++) {
      if (this.boundaries[k]! > first) starts.add(indexAt(this.boundaries[k]!));
    }
    const found = new Map<string, { prospect: Prospect; raw: Map<string, number> }>();
    for (const i of starts) {
      for (const s of suffix(i)) {
        const f = found.get(s.prospect.pid) ?? { prospect: s.prospect, raw: new Map<string, number>() };
        if (s.tier !== 'token') f.raw.set(s.reason, Math.max(f.raw.get(s.reason) ?? 0, s.confidence));
        found.set(s.prospect.pid, f);
      }
    }
    const known = visitor && !visitor.cookieless ? this.recognition.get(visitor.vid) : undefined;
    const recognized = known && known.size === 1 ? [...known.values()][0]! : null;
    if (recognized && !found.has(recognized.prospect.pid)) found.set(recognized.prospect.pid, { prospect: recognized.prospect, raw: new Map() });

    // 2. Options per candidate, each tied to one send.
    const options = new Map<string, { prospect: Prospect; opts: Option[] }>();
    const unconfirmed: Candidate[] = [];
    const beforeSend: Candidate[] = [];
    for (const { prospect: p, raw } of found.values()) {
      const opts: Option[] = [];
      for (const s of suffix(0)) {
        if (s.prospect !== p || s.tier !== 'token' || !s.token || s.time === undefined) continue;
        const b = tokenSend(p, s.token, s.time);
        if (b) opts.push({ ...b, tier: 'token', entries: [{ confidence: s.confidence, reason: s.reason }] });
      }
      if (recognized?.prospect === p && last > recognized.at) {
        const b = tokenSend(p, recognized.token, recognized.at);
        if (b) {
          opts.push({
            ...b, boundary: Math.max(b.boundary, recognized.at), tier: 'recognized',
            entries: [{
              confidence: RECOGNIZED_CONFIDENCE,
              reason: `same browser that opened their link (token ${recognized.token}) on ${new Date(recognized.at).toISOString().slice(0, 10)}; the site remembers browsers that arrive through a link`,
            }],
          });
        }
      }
      // Weak tiers: per tier, the latest confirmed send with evidence of that tier at or after its
      // sent_at. A newer send's weaker evidence never hides an older send's stronger tier.
      const confirmed = p.sends.filter((s) => s.sent && s.sent.getTime() <= last).sort((a, b) => b.sent!.getTime() - a.sent!.getTime());
      for (const tier of ['scan', 'org', 'town'] as const) {
        for (const send of confirmed) {
          const entries = suffix(indexAt(send.sent!.getTime()))
            .filter((s) => s.prospect === p && s.tier === tier)
            .map((s) => ({ confidence: s.confidence, reason: s.reason }));
          if (!entries.length) continue;
          opts.push({ send, inferred: false, boundary: send.sent!.getTime(), clickAt: null, tier, entries });
          break;
        }
      }
      if (opts.length) {
        options.set(p.pid, { prospect: p, opts });
        continue;
      }
      if (!raw.size) continue;
      const cand = { prospect: p, confidence: combine([...raw.values()]), reasons: [...raw.keys()] };
      if (earliestConfirmed(p) === null) unconfirmed.push({ ...cand, confidence: Math.min(cand.confidence, UNCONFIRMED_CAP) });
      else beforeSend.push(cand);
    }

    // 3. Strict tiers: rank and judge ambiguity on the winning tier's signals only.
    for (const tier of TIER_ORDER) {
      const ranked: Array<{ prospect: Prospect; option: Option; confidence: number }> = [];
      for (const { prospect, opts } of options.values()) {
        const inTier = opts.filter((o) => o.tier === tier);
        if (!inTier.length) continue;
        // Several links of one prospect in one visit: the strongest, then the latest send.
        const strength = (o: Option) => combine(o.entries.map((e) => e.confidence));
        const best = inTier.sort((a, b) => strength(b) - strength(a) || b.boundary - a.boundary)[0]!;
        ranked.push({ prospect, option: best, confidence: strength(best) });
      }
      if (!ranked.length) continue;
      ranked.sort((a, b) => b.confidence - a.confidence || a.prospect.pid.localeCompare(b.prospect.pid));
      const top = ranked[0]!;
      const rivals = ranked.slice(1).filter((r) => r.confidence >= Math.max(top.confidence - AMBIGUOUS_MARGIN, AMBIGUOUS_MIN));
      if (top.confidence >= ATTRIBUTE_MIN && !rivals.length) return this.credit(top.prospect, top.option, options.get(top.prospect.pid)!.opts, top.confidence);
      if (top.confidence >= AMBIGUOUS_MIN && rivals.length) {
        const candidates = [top, ...rivals].map((r) => ({ prospect: r.prospect, confidence: r.confidence, reasons: r.option.entries.map((e) => e.reason) }));
        return { ...none(), status: 'ambiguous', confidence: top.confidence, tier, candidates };
      }
      break;
    }
    const pending = unconfirmed.filter((c) => c.confidence >= UNCONFIRMED_LISTING_MIN).sort((a, b) => b.confidence - a.confidence)[0];
    if (pending) return { ...none(), status: 'unconfirmed', confidence: pending.confidence, candidates: [pending] };
    const early = beforeSend.sort((a, b) => b.confidence - a.confidence)[0];
    if (early) {
      return { ...none(), status: 'before_send', prospect: early.prospect, confidence: early.confidence, cutoff: earliestConfirmed(early.prospect), candidates: [early] };
    }
    return none();
  }

  private lowerBound(t: number): number {
    let lo = 0;
    let hi = this.boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.boundaries[mid]! < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private credit(p: Prospect, option: Option, all: Option[], confidence: number): Credit {
    // Weaker evidence for the same prospect is kept as explanation, after the deciding tier's.
    const reasons = [...option.entries.map((e) => e.reason)];
    for (const o of all) for (const e of o.entries) if (!reasons.includes(e.reason)) reasons.push(e.reason);
    return {
      status: 'matched', prospect: p, confidence, reasons, tier: option.tier, send: option.send, inferredSent: option.inferred,
      inferredAt: option.inferred ? option.clickAt : null,
      cutoff: option.boundary, linkOpened: all.some((o) => o.tier === 'token'), candidates: [],
    };
  }
}
