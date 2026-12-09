import { ATTRIBUTE_MIN } from '../../outreach/index.js';
import type { Book, OutreachEvent, Prospect, Send, Signal } from '../../outreach/index.js';

/**
 * Dossier's attribution policy
 * ----------------------------
 * The matcher port (`src/outreach`) finds the evidence; this module decides what it credits.
 * It differs from the reference resolver on purpose (rulings in docs/design/v0.4.md §9):
 *
 * 1. Nothing before the send credits. For each candidate, only events at or after its
 *    earliest confirmed send are matched; earlier events are "before outreach" context.
 * 2. A tracked link proves delivery. A token used at or after its send's planned time credits
 *    that send even without sent_at, as an *inferred* send (kept out of every denominator
 *    until confirmed). Every other tier needs a confirmed sent_at.
 * 3. Strict tier precedence: token > recognized browser > own-domain scan > network
 *    organization > town. The strongest tier with a candidate decides; ambiguity is judged
 *    only among that tier's candidates.
 * 4. A visit credits exactly one stored send: the token's own send, else the latest send
 *    confirmed at or before the visit.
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
  /** Credited through its tracked link while the send has no sent_at. */
  inferredSent: boolean;
  /** Events before this time are context only (before outreach). */
  cutoff: number | null;
  linkOpened: boolean;
  candidates: Candidate[];
};

/** A browser (visitor id) that arrived through prospects' links, with the first time per prospect. */
export type Recognition = Map<string, Map<string, { prospect: Prospect; token: string; at: number }>>;

const none = (): Credit => ({
  status: null, prospect: null, confidence: 0, reasons: [], tier: null, send: null, inferredSent: false, cutoff: null, linkOpened: false,
  candidates: [],
});

const combine = (cs: number[]) => Math.round((1 - cs.reduce((miss, c) => miss * (1 - c), 1)) * 1000) / 1000;

function earliestConfirmed(p: Prospect): number | null {
  let t: number | null = null;
  for (const s of p.sends) if (s.sent && (t === null || s.sent.getTime() < t)) t = s.sent.getTime();
  return t;
}

/** The send a token use credits: its own send confirmed at or before the use, else its planned send (inferred). */
function tokenSend(p: Prospect, token: string, time: number): { send: Send; inferred: boolean } | null {
  const own = p.sends.filter((s) => s.token === token);
  let best: Send | null = null;
  for (const s of own) if (s.sent && s.sent.getTime() <= time && (!best || s.sent > best.sent!)) best = s;
  if (best) return { send: best, inferred: false };
  let planned: Send | null = null;
  for (const s of own) if (!s.sent && s.planned && s.planned.getTime() <= time && (!planned || s.planned > planned.planned!)) planned = s;
  return planned ? { send: planned, inferred: true } : null;
}

/** The latest send of the prospect confirmed at or before `time`. */
function latestConfirmed(p: Prospect, time: number): Send | null {
  let best: Send | null = null;
  for (const s of p.sends) if (s.sent && s.sent.getTime() <= time && (!best || s.sent > best.sent!)) best = s;
  return best;
}

type Eligible = {
  prospect: Prospect;
  signals: Array<{ tier: Tier; confidence: number; reason: string; token?: string; time?: number }>;
  cutoff: number;
  /** Set when the only path to credit is a token on a send without sent_at. */
  inferred: { send: Send; time: number } | null;
};

export class Resolver {
  constructor(
    private readonly book: Book,
    private readonly recognition: Recognition = new Map(),
  ) {}

  resolve(events: readonly TimedEvent[], visitor?: { vid: string; cookieless: boolean } | null): Credit {
    if (!events.length) return none();
    const base = this.book.matchSignals(events);
    const byPid = new Map<string, { prospect: Prospect; signals: Signal[] }>();
    for (const s of base) {
      const x = byPid.get(s.prospect.pid) ?? { prospect: s.prospect, signals: [] };
      x.signals.push(s);
      byPid.set(s.prospect.pid, x);
    }
    // A remembered browser that opened exactly one prospect's link (several: abstain).
    const known = visitor && !visitor.cookieless ? this.recognition.get(visitor.vid) : undefined;
    const recognized = known && known.size === 1 ? [...known.values()][0]! : null;
    if (recognized && !byPid.has(recognized.prospect.pid)) byPid.set(recognized.prospect.pid, { prospect: recognized.prospect, signals: [] });

    const eligible: Eligible[] = [];
    const unconfirmed: Candidate[] = [];
    const beforeSend: Candidate[] = [];
    for (const { prospect: p, signals } of byPid.values()) {
      const cut = earliestConfirmed(p);
      const out: Eligible = { prospect: p, signals: [], cutoff: cut ?? Infinity, inferred: null };
      if (cut !== null) {
        const slice = events[0]!._t >= cut ? events : events.filter((e) => e._t >= cut);
        const sliceSignals = slice === events ? signals : slice.length ? this.book.matchSignals(slice).filter((s) => s.prospect === p) : [];
        out.signals.push(...sliceSignals.map((s) => ({ tier: s.tier, confidence: s.confidence, reason: s.reason, token: s.token, time: s.time })));
      }
      // A token on a send without sent_at, used after its planned time: inferred send.
      for (const s of signals) {
        if (s.tier !== 'token' || !s.token || s.time === undefined) continue;
        const ts = tokenSend(p, s.token, s.time);
        if (!ts) continue;
        if (ts.inferred && !out.signals.some((x) => x.token === s.token)) {
          out.signals.push({ tier: 'token', confidence: s.confidence, reason: s.reason, token: s.token, time: s.time });
          out.inferred ??= { send: ts.send, time: s.time };
          out.cutoff = Math.min(out.cutoff, ts.send.planned!.getTime());
        }
      }
      if (recognized && recognized.prospect === p) {
        const after = events.find((e) => e._t > recognized.at);
        const ts = after ? tokenSend(p, recognized.token, recognized.at) : null;
        if (after && ts) {
          out.signals.push({
            tier: 'recognized', confidence: RECOGNIZED_CONFIDENCE,
            reason: `same browser that opened their link (token ${recognized.token}) on ${new Date(recognized.at).toISOString().slice(0, 10)}; the site remembers browsers that arrive through a link`,
            token: recognized.token, time: recognized.at,
          });
          out.cutoff = Math.min(out.cutoff, recognized.at);
          if (ts.inferred) out.inferred ??= { send: ts.send, time: recognized.at };
        }
      }
      if (out.signals.length) {
        eligible.push(out);
        continue;
      }
      if (!signals.length) continue;
      const raw = combine(signals.map((s) => s.confidence));
      const reasons = signals.map((s) => s.reason);
      if (cut === null) unconfirmed.push({ prospect: p, confidence: Math.min(raw, UNCONFIRMED_CAP), reasons });
      else beforeSend.push({ prospect: p, confidence: raw, reasons });
    }

    for (const tier of TIER_ORDER) {
      const inTier = eligible.filter((c) => c.signals.some((s) => s.tier === tier));
      if (!inTier.length) continue;
      const ranked = inTier
        .map((c) => ({ c, confidence: combine(c.signals.map((s) => s.confidence)) }))
        .sort((a, b) => b.confidence - a.confidence || a.c.prospect.pid.localeCompare(b.c.prospect.pid));
      const top = ranked[0]!;
      const rivals = ranked.slice(1).filter((r) => r.confidence >= Math.max(top.confidence - AMBIGUOUS_MARGIN, AMBIGUOUS_MIN));
      const candidates = [top, ...rivals].map((r) => ({ prospect: r.c.prospect, confidence: r.confidence, reasons: r.c.signals.map((s) => s.reason) }));
      if (top.confidence >= ATTRIBUTE_MIN && !rivals.length) return this.credit(top.c, top.confidence, tier, events);
      if (top.confidence >= AMBIGUOUS_MIN && rivals.length) return { ...none(), status: 'ambiguous', confidence: top.confidence, tier, candidates };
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

  private credit(c: Eligible, confidence: number, tier: Tier, events: readonly TimedEvent[]): Credit {
    const p = c.prospect;
    const token = c.signals.find((s) => (s.tier === 'token' || s.tier === 'recognized') && s.token);
    let send: Send | null = null;
    let inferred = false;
    if (token?.token && token.time !== undefined) {
      const ts = tokenSend(p, token.token, token.time);
      if (ts) [send, inferred] = [ts.send, ts.inferred];
    }
    if (!send) {
      const first = events.find((e) => e._t >= c.cutoff)?._t ?? events[0]!._t;
      send = latestConfirmed(p, first);
    }
    return {
      status: 'matched', prospect: p, confidence, reasons: c.signals.map((s) => s.reason), tier, send, inferredSent: inferred,
      cutoff: Number.isFinite(c.cutoff) ? c.cutoff : null, linkOpened: c.signals.some((s) => s.tier === 'token'), candidates: [],
    };
  }
}
