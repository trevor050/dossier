import type { CollectInput } from './validate.js';

export type PathPolicy = { allow?: string[]; deny?: string[] };

export function parsePathPolicy(value: unknown): PathPolicy | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const policy: PathPolicy = {};
  for (const [key, rules] of Object.entries(value)) {
    if (key !== 'allow' && key !== 'deny') return undefined;
    if (!Array.isArray(rules) || rules.length > 100 || !rules.every((rule): rule is string =>
      typeof rule === 'string' && rule.length <= 500 && rule.startsWith('/') && !/[?#%\\]/.test(rule) &&
      parts(rule).every((part) => part !== '.' && part !== '..' && (part === '**' || !part.includes('**'))),
    )) return undefined;
    policy[key] = rules;
  }
  return policy;
}

function parts(path: string): string[] {
  return path.toLowerCase().split('/').map((segment) => segment.split(';', 1)[0]!).filter(Boolean);
}

/** Match sequences with a wildcard that can consume zero or more entries. */
function matches<S extends string | readonly string[]>(input: S, pattern: S, star: string, equal: (a: string, b: string) => boolean): boolean {
  let i = 0;
  let p = 0;
  let wildcard = -1;
  let next = 0;
  while (i < input.length) {
    if (pattern[p] === star) {
      wildcard = p++;
      next = i;
    } else if (p < pattern.length && equal(input[i]!, pattern[p]!)) {
      i++;
      p++;
    } else if (wildcard >= 0) {
      p = wildcard + 1;
      i = ++next;
    } else return false;
  }
  while (pattern[p] === star) p++;
  return p === pattern.length;
}

function pathParts(path: string): string[] | null {
  try {
    const raw = path.startsWith('/') ? path.split(/[?#]/, 1)[0]! : new URL(path).pathname;
    const decoded = decodeURIComponent(raw).replaceAll('\\', '/');
    // Reject ambiguous double encodings. Collapse dot segments and duplicate slashes.
    if (/%[0-9a-f]{2}|[\u0000-\u001f\u007f]/i.test(decoded)) return null;
    const out: string[] = [];
    for (const part of parts(decoded)) {
      if (part === '..') out.pop();
      else if (part !== '.') out.push(part);
    }
    return out;
  } catch {
    return null;
  }
}

function pathMatches(path: string[], rule: string): boolean {
  return matches(path, parts(rule), '**', (part, glob) => matches(part, glob, '*', (a, b) => a === b));
}

/** Remove same-host referrers outside the path policy; relays retain only origins. */
export function referrerForPolicy(
  referrer: string | null,
  policy: PathPolicy | undefined,
  sameHost: (host: string) => boolean,
  relay: boolean,
): string | null {
  if (!referrer) return referrer;
  try {
    const url = new URL(referrer);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return relay ? null : referrer;
    if (sameHost(url.hostname.replace(/\.$/, '')) && !pathAllowed(policy, url.pathname)) return null;
    return relay ? url.origin : referrer;
  } catch {
    return relay ? null : referrer;
  }
}

export function pathAllowed(policy: PathPolicy | undefined, page: string | null | undefined): boolean {
  if (!policy || !hasPathRules(policy)) return true;
  if (!page) return false;
  const path = pathParts(page);
  return path !== null && !policy.deny?.some((rule) => pathMatches(path, rule)) &&
    (policy.allow?.some((rule) => pathMatches(path, rule)) ?? true);
}

export function hasPathRules(policy: PathPolicy | undefined): policy is PathPolicy {
  return policy?.allow !== undefined || Boolean(policy?.deny?.length);
}

const PAGE_EVENTS = new Set(['pageview', 'visit', 'web_vitals', 'not_found']);

export function collectPathAllowed(policy: PathPolicy | undefined, input: CollectInput): boolean {
  if (!hasPathRules(policy)) return true;
  return pathAllowed(policy, input.page) &&
    (input.summary?.pages?.every((page) => pathAllowed(policy, page)) ?? true) &&
    input.events.every((event) => {
      const page = event.data?.path;
      return !PAGE_EVENTS.has(event.type) || typeof page !== 'string' || pathAllowed(policy, page);
    });
}

// Rejections are counted in process without retaining site URLs or rejected payloads.
const rejected = { browser: 0, replay: 0, chat: 0, relay: 0, server: 0, message: 0 };

export function countPathRejection(kind: keyof typeof rejected): void {
  rejected[kind]++;
}

export function pathRejections(): Readonly<typeof rejected> {
  return { ...rejected };
}
