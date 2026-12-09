import { classifyNetwork } from '../asn.js';

/**
 * Lead score and account classification
 * --------------------------------------
 * The score ranks prospects and accounts by what their visits did. It is a ranking aid,
 * not a probability, and it never feeds the attribution itself. Per visit:
 *
 *   intent pages (site setting `intent_pages`, `/pricing=15,/x/*=5`): + weight per distinct page,
 *     at most twice a rule's weight per visit
 *   any other page: +1 each (max 5)
 *   phone or email link click: +25
 *   form started: +10, form submitted: +15
 *   contact conversion (`conversion_events`): +40, chat conversation: +30, domain scan: +15
 *   engaged time: +1 per 30 s (max 20)
 *
 * A prospect or account adds its visits together, plus 10 per extra day it came back (max 30).
 */

export type IntentRule = { path: string; prefix: boolean; weight: number };

export const DEFAULT_INTENT_PAGES = '/pricing=15,/contact=10';

export function parseIntentPages(value: string | undefined): IntentRule[] {
  const rules: IntentRule[] = [];
  for (const part of (value ?? DEFAULT_INTENT_PAGES).split(',')) {
    const [rawPath = '', rawWeight] = part.trim().split('=');
    if (!rawPath.startsWith('/')) continue;
    const prefix = rawPath.endsWith('/*');
    const path = (prefix ? rawPath.slice(0, -2) : rawPath).replace(/\/+$/, '') || '/';
    const weight = rawWeight === undefined ? 10 : Number(rawWeight);
    if (Number.isFinite(weight) && weight > 0) rules.push({ path, prefix, weight: Math.min(weight, 100) });
  }
  return rules;
}

export function ruleFor(rules: readonly IntentRule[], page: string): IntentRule | undefined {
  let best: IntentRule | undefined;
  for (const r of rules) {
    const hit = r.prefix ? page === r.path || page.startsWith(`${r.path === '/' ? '' : r.path}/`) : page === r.path;
    if (hit && (!best || r.weight > best.weight)) best = r;
  }
  return best;
}

export type VisitSignals = {
  pages: readonly string[];
  telmail: boolean;
  formStart: boolean;
  formSubmit: boolean;
  contact: boolean;
  chat: boolean;
  scan: boolean;
  engagedSeconds: number;
};

export function visitScore(v: VisitSignals, rules: readonly IntentRule[]): number {
  let score = 0;
  let other = 0;
  const perRule = new Map<IntentRule, number>();
  for (const page of new Set(v.pages)) {
    const rule = ruleFor(rules, page);
    if (rule) perRule.set(rule, Math.min((perRule.get(rule) ?? 0) + rule.weight, rule.weight * 2));
    else other++;
  }
  for (const n of perRule.values()) score += n;
  score += Math.min(other, 5);
  if (v.telmail) score += 25;
  if (v.formStart) score += 10;
  if (v.formSubmit) score += 15;
  if (v.contact) score += 40;
  if (v.chat) score += 30;
  if (v.scan) score += 15;
  score += Math.min(20, Math.floor(Math.max(0, v.engagedSeconds) / 30));
  return score;
}

/** Score of several visits: their sum plus 10 per extra day (max 30). */
export function entityScore(visitScores: readonly number[], days: number): number {
  return visitScores.reduce((a, b) => a + b, 0) + 10 * Math.min(3, Math.max(0, days - 1));
}

export function scoreHelp(rules: readonly IntentRule[]): string {
  const pages = [...rules]
    .sort((a, b) => b.weight - a.weight)
    .map((r) => `${r.path}${r.prefix ? '/*' : ''} +${r.weight}`)
    .join(', ');
  return (
    `Lead score per visit: ${pages ? `${pages} (each page, at most twice per rule), ` : ''}other pages +1 each (max 5); ` +
    'phone or email link click +25; form started +10; form submitted +15; contact +40; chat conversation +30; ' +
    'domain scan +15; engaged time +1 per 30 s (max 20). A prospect or account adds its visits together, ' +
    'plus 10 per extra day it came back (max 30). A ranking aid, not a probability.'
  );
}

/** Intent levels: Browsed, then each intent page from lowest to highest weight, then Converted. */
export function intentLevels(rules: readonly IntentRule[]): string[] {
  const pages = [...rules].sort((a, b) => a.weight - b.weight).map((r) => `${r.path}${r.prefix ? '/*' : ''}`);
  return ['Browsed', ...pages, 'Converted'];
}

export function intentOf(pages: readonly string[], converted: boolean, rules: readonly IntentRule[]): number {
  const sorted = [...rules].sort((a, b) => a.weight - b.weight);
  if (converted) return sorted.length + 1;
  let level = 0;
  for (const page of pages) {
    const rule = ruleFor(rules, page);
    if (rule) level = Math.max(level, sorted.indexOf(rule) + 1);
  }
  return level;
}

// ---- accounts ------------------------------------------------------------------

export type OrgKind = 'target' | 'education' | 'business' | 'consumer ISP' | 'mobile' | 'hosting';

/** Organizations worth listing as accounts; the rest say nothing about who the visitor is. */
export const ACCOUNT_KINDS: ReadonlySet<OrgKind> = new Set(['target', 'education', 'business']);

export const DEFAULT_TARGET_WORDS = [
  'school', 'district', 'board of ed', 'boe', 'township', 'twp', 'borough', 'boro', 'city of', 'county', 'municipal',
  'k12', 'police', 'library', 'public schools', 'regional', 'academy', 'charter school', 'isd', 'usd', 'government',
  'fire dept', 'fire district', 'authority', 'commission',
];

export function targetMatcher(words: string | undefined): RegExp | null {
  const list = words === undefined ? DEFAULT_TARGET_WORDS : words.split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (!list.length || (list.length === 1 && list[0] === '-')) return null;
  const escaped = list.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(^|[^a-z0-9])(${escaped.join('|')})([^a-z0-9]|$)`, 'i');
}

// Names and ASNs the generic classifier misses. Same intent: consumer, mobile and cloud networks are not accounts.
const SUPPLEMENT: Array<[OrgKind, RegExp, ReadonlySet<number>]> = [
  ['mobile', /cellco|at&t mobility|mobility|sprint|metropcs|cricket|boost mobile|us cellular|mint mobile|visible/i, new Set([21928, 22394, 6167, 20057, 10507, 3651])],
  ['consumer ISP', /optimum|charter|time warner|\bsbc\b|\bcox\b|\brcn\b|astound|frontier|windstream|centurylink|lumen|mediacom|wideopenwest|starlink|spacex|viasat|hughes|earthlink|service electric|breezeline|atlantic broadband|cable one|sparklight|ziply|consolidated comm/i,
    new Set([7922, 701, 6128, 20115, 11351, 10796, 12271, 33363, 7018, 22773, 6079, 5650, 7029, 209, 3356, 30036, 14593, 11427, 33588])],
  ['hosting', /google|aws|azure|akamai|choopa|oracle|alibaba|tencent|fastly|leaseweb|contabo|m247|datacamp|cdn77|zscaler|apple|icloud|private relay|hostinger|godaddy|ionos|scaleway|hurricane electric|cogent|zayo|psychz|quadranet|colocrossing|g-core|gcore|netskope|palo alto|fortinet|mullvad|nordvpn|proton|expressvpn|surfshark|packethub|datapacket|tzulo|ipxo/i,
    new Set([15169, 396982, 16509, 14618, 8075, 8068, 13335, 14061, 16276, 24940, 63949, 20940, 16625, 20473, 31898, 45102, 132203, 54113, 60068, 714, 6185, 36352, 9009, 212238, 174, 6939, 22616, 53667, 62240])],
];

const EDU_RE = /university|college|institute of technology|\bedu\b/i;

export function orgKind(org: string, asn: number | null, target: RegExp | null): OrgKind {
  if (target?.test(org)) return 'target';
  if (EDU_RE.test(org)) return 'education';
  const generic = classifyNetwork(org);
  if (generic === 'education network') return 'education';
  if (generic !== 'unknown') return generic;
  for (const [kind, re, asns] of SUPPLEMENT) if ((asn != null && asns.has(asn)) || re.test(org)) return kind;
  return 'business';
}

/** "AS7922 Comcast Cable Communications, LLC" -> [7922, "Comcast Cable Communications, LLC"]. */
export function splitAsn(org: string | null | undefined, asn?: string | number | null): { org: string | null; asn: number | null } {
  const raw = (org ?? '').trim();
  const m = /^AS(\d{1,10})\s+(.+)$/i.exec(raw);
  const n = asn != null && String(asn).trim() !== '' ? Number(String(asn).replace(/^AS/i, '')) : m ? Number(m[1]) : NaN;
  return { org: (m ? m[2]! : raw) || null, asn: Number.isFinite(n) ? n : null };
}
