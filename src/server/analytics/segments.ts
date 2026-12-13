import { classifyNetwork } from '../asn.js';
import type { SiteSettings } from '../sites.js';
import type { Channel } from './channel.js';
import { normPath } from './channel.js';

/**
 * Segments: who a visit is (from the network that sent it), how it arrived, and whether the
 * visitor or organization was seen before. Every analytics view can be filtered to one
 * segment (`seg=`) and the Segments view compares them side by side.
 *
 * Network segments are heuristics on registry names (the ASN owner), never a statement of
 * who the person is: a teacher at home is "residential ISP", not "K-12".
 */

export type WhoSegment = 'k12' | 'gov' | 'higher-ed' | 'business' | 'isp' | 'mobile' | 'hosting' | 'unknown';
export type HowSegment = 'campaign' | 'search' | 'social' | 'referral' | 'internal' | 'direct';

export const WHO_LABELS: Record<WhoSegment, string> = {
  k12: 'K-12 schools',
  gov: 'Towns and government',
  'higher-ed': 'Colleges and research',
  business: 'Businesses',
  isp: 'Residential ISPs',
  mobile: 'Mobile carriers',
  hosting: 'Hosting and VPN',
  unknown: 'Unknown network',
};

export const HOW_LABELS: Record<HowSegment, string> = {
  campaign: 'Campaigns and links',
  search: 'Search',
  social: 'Social',
  referral: 'Referral',
  internal: 'Own sites',
  direct: 'Direct',
};

const K12_RE =
  /\b(k-?12|schools?|school district|public schools|regional (high )?school|board of education|boe|boces|academy|elementary|middle school|high school|unified school|isd|usd|charter)\b/i;
const GOV_RE =
  /\b(township|twp|borough|county|city of|town of|village of|municipal(ity)?|police|sheriff|fire (department|district|company)|library|state of|department of|dept\.? of|government|govt|\.gov|authority|commission|courts?|city hall|public works|utilities authority)\b/i;

export function whoSegment(org: string | null | undefined): WhoSegment {
  if (!org) return 'unknown';
  if (K12_RE.test(org)) return 'k12';
  if (GOV_RE.test(org)) return 'gov';
  switch (classifyNetwork(org)) {
    case 'education network':
      return 'higher-ed';
    case 'mobile':
      return 'mobile';
    case 'hosting':
      return 'hosting';
    case 'consumer ISP':
      return 'isp';
    default:
      return /\b(internet|telecom|cable|fiber|fibre|broadband|communications|networks?|wireless)\b/i.test(org) ? 'isp' : 'business';
  }
}

export function howSegment(channel: Channel): HowSegment {
  switch (channel) {
    case 'Link':
    case 'Email':
    case 'Paid':
    case 'Campaign':
    case 'Offline / QR':
      return 'campaign';
    case 'Search':
      return 'search';
    case 'Social':
      return 'social';
    case 'Referral':
      return 'referral';
    case 'Internal':
      return 'internal';
    default:
      return 'direct';
  }
}

export function targetSegments(settings: SiteSettings): WhoSegment[] {
  return (settings.target_segments ?? '').split(',').map((s) => s.trim()).filter(Boolean) as WhoSegment[];
}

/** `prospect`: the outreach model credits the visit to a prospect we are working (analytics/prospects.ts). */
export type SegmentFacts = { who: WhoSegment; how: HowSegment; returning: boolean; converted: boolean; prospect?: boolean };

/** Segment facts of a visit (one place, so every filter and comparison agrees). */
export const segmentFacts = (v: { who: WhoSegment; how: HowSegment; returning: boolean; conversions: { size: number }; prospect?: unknown }): SegmentFacts => ({
  who: v.who,
  how: v.how,
  returning: v.returning,
  converted: v.conversions.size > 0,
  prospect: !!v.prospect,
});

/** Every segment key the dashboard can filter by, with its label and test. */
export function segmentCatalog(targets: WhoSegment[]) {
  const list: Array<{ key: string; label: string; family: 'who' | 'how' | 'when' | 'outcome'; test: (f: SegmentFacts) => boolean }> = [
    // A target buyer: a network named like one (k12, gov by default), or a visit outreach credits to a prospect.
    { key: 'target', label: `Target organizations`, family: 'who', test: (f) => targets.includes(f.who) || f.prospect === true },
    ...(Object.keys(WHO_LABELS) as WhoSegment[]).map((k) => ({ key: k, label: WHO_LABELS[k], family: 'who' as const, test: (f: SegmentFacts) => f.who === k })),
    ...(Object.keys(HOW_LABELS) as HowSegment[]).map((k) => ({
      key: `via-${k}`,
      label: HOW_LABELS[k],
      family: 'how' as const,
      test: (f: SegmentFacts) => f.how === k,
    })),
    { key: 'new', label: 'First visit', family: 'when', test: (f) => !f.returning },
    { key: 'returning', label: 'Returning', family: 'when', test: (f) => f.returning },
    { key: 'converted', label: 'Converted', family: 'outcome', test: (f) => f.converted },
  ];
  return list;
}

// ---- labels and content groups -----------------------------------------------------

const SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'vs', 'with']);
const ACRONYMS = new Set(['ai', 'api', 'cms', 'crm', 'faq', 'mfa', 'msp', 'soc', 'sso', 'ui', 'ux', 'xdr', 'edr', 'dns', 'vpn', 'k12', 'k-12', 'seo', 'pdf', 'url', 'cta', 'utm']);

/** Lower-case a label's first letter for use mid-sentence, unless it starts an acronym ("K-12 schools"). */
export function lc(label: string): string {
  return /^[A-Z][a-z]/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label;
}

/** `penetration-testing` -> "Penetration testing"; `report_viewed` -> "Report viewed". */
export function humanize(code: string, extraAcronyms?: ReadonlySet<string>): string {
  return humanizeWith(code, extraAcronyms);
}

function humanizeWith(code: string, extraAcronyms?: ReadonlySet<string>): string {
  const words = code
    .replace(/^\/+|\/+$/g, '')
    .replace(/[-_.:]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return code;
  return words
    .map((w, i) => {
      const lower = w.toLowerCase();
      if (ACRONYMS.has(lower) || extraAcronyms?.has(lower)) return lower.toUpperCase();
      if (i > 0 && SMALL.has(lower)) return lower;
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

export type Labeler = {
  page(path: string): string;
  event(type: string): string;
  section(key: string, label?: string | null): string;
  value(raw: string): string;
  group(path: string): string;
};

export function labeler(settings: SiteSettings, goalLabels: Map<string, string>): Labeler {
  const custom = settings.labels ?? {};
  const groups = settings.page_groups ?? [];
  const extra = new Set((settings.acronyms ?? '').split(',').map((a) => a.trim().toLowerCase()).filter(Boolean));
  const humanize = (code: string) => humanizeWith(code, extra);
  const matches = (pattern: string, path: string) =>
    pattern.endsWith('*') ? path.startsWith(normPath(pattern.slice(0, -1) || '/')) : normPath(pattern) === path;
  return {
    page(path) {
      if (custom[`page:${path}`]) return custom[`page:${path}`]!;
      if (path === '/') return 'Home';
      if (path === '(unknown)') return 'Unknown page';
      const last = path.split('/').filter(Boolean).pop() ?? path;
      // Preserve the original path as the visit key, even for crawler URLs.
      return last.split(/%23/i).map(humanize).join(' › ');
    },
    event(type) {
      return custom[`event:${type}`] ?? goalLabels.get(type) ?? humanize(type);
    },
    section(key, label) {
      return custom[`section:${key}`] ?? (label && label !== key ? label : humanize(key));
    },
    value(raw) {
      return custom[`value:${raw}`] ?? (/^[a-z][a-z0-9]*([_-][a-z0-9]+)*$/.test(raw) ? humanize(raw) : raw);
    },
    group(path) {
      const g = groups.find((x) => matches(x.match, path));
      if (g) return g.label;
      if (path === '/') return 'Home';
      const first = path.split('/').filter(Boolean)[0];
      return first ? (custom[`page:/${first}`] ?? humanize(first)) : 'Other';
    },
  };
}
