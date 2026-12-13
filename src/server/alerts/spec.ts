import type { Tier } from '../analytics/visits.js';
import type { WhoSegment } from '../analytics/segments.js';
import { parseValue } from '../metrics/decimal.js';

/**
 * Alert rule specs
 * ----------------
 * A rule = triggers (what happened), conditions (which of those count), actions (where the
 * message goes), plus dedupe/throttle/aggregation settings. Stored as JSON in
 * `alert_rules.spec` and validated here on every read and write (stored JSON is never
 * trusted blindly). Actions reference environment variables by NAME for URLs and tokens:
 * secrets never enter the database, event data or the delivery log.
 */

export const TRIGGER_TYPES = [
  'inbox_form',
  'inbox_chat',
  'link_first',
  'link_return',
  'prospect_likely',
  'prospect_ambiguous',
  'own_scan',
  'sender_check',
  'optout',
  'intent',
  'visit_chat',
  'contact',
  'server_event',
  'target_first_visit',
  'account_return',
  'metric',
  'metric_stale',
  'signal',
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const TRIGGER_LABELS: Record<TriggerType, string> = {
  inbox_form: 'Form submission (inbox)',
  inbox_chat: 'Chat conversation (inbox)',
  link_first: 'Email link opened (first time)',
  link_return: 'Email link used again on a new day',
  prospect_likely: 'Likely prospect visit (no link)',
  prospect_ambiguous: 'Visit fits several prospects equally',
  own_scan: "Prospect's own domain scanned",
  sender_check: 'Sender check page opened',
  optout: 'Opt-out click',
  intent: 'High-intent behavior by a prospect or target organization',
  visit_chat: 'Chat conversation started (visit log)',
  contact: 'Contact conversion (server event)',
  server_event: 'Server or custom event',
  target_first_visit: 'First visit from a target organization',
  account_return: 'Target organization back on a new day',
  metric: 'Metric crosses a threshold',
  metric_stale: 'Metric stops receiving points',
  signal: 'Signal or condition from the host',
};

/** Visit-derived triggers (need the visit window); the rest read the inbox. */
export const INBOX_TRIGGERS: ReadonlySet<TriggerType> = new Set(['inbox_form', 'inbox_chat']);

export type TriggerSpec = {
  type: TriggerType;
  /** Skip the rule's throttle for this trigger's moments (urgent ones always skip it). */
  force?: boolean;
  /** `named`: only moments whose subject is a prospect or a target organization (ride along in their digest). */
  subjects?: 'any' | 'named';
  /** Urgent: skips the throttle and marks the message urgent (ntfy priority 5). Default per trigger. */
  urgent?: boolean;
  /** server_event: event types (exact, or `prefix*`). */
  events?: string[];
  /** server_event: required data fields (`key=value`, or `key` for present). */
  props?: string[];
  /** intent: page patterns (`/x`, `/x/*`) that count as intent pages. */
  pages?: string[];
  /** intent: regex (case-insensitive) for call-to-action click labels. */
  cta?: string;
  /** metric: a registered metric (metrics module), optionally per value of one of its dims. */
  metric?: string;
  by?: string;
  /** metric: fire when the window's figure is above / below `value`. */
  op?: 'above' | 'below';
  value?: number;
  /** metric: the window, rounded up to the metric's grain (default 60). */
  window_minutes?: number;
  /** metric: how the window reduces (sum metrics default sum, gauges last; gauges never sum). */
  agg?: 'sum' | 'avg' | 'max' | 'last';
  /** metric, metric_stale: critical is urgent (skips the throttle); info and warn are throttled. signal: the least severity that fires. */
  severity?: 'info' | 'warn' | 'critical';
  /** metric_stale: fire when no producer (or `source`) stored a point of `metric` for this many minutes. */
  minutes?: number;
  source?: string;
  /** signal: only these signal kinds (default all). */
  kinds?: string[];
  /** signal: also fire when a condition resolves (default: only on open). */
  resolve?: boolean;
};

export type ActionType = 'discord' | 'ntfy' | 'webhook';
export type Detail = 'auto' | 'full' | 'minimal';

export type ActionSpec = {
  /** Unique within the rule; names the channel in the delivery log. */
  id: string;
  type: ActionType;
  /** Environment variable holding the webhook / topic URL. Must start with DOSSIER_ALERT_. */
  url_env: string;
  /** Environment variable holding a bearer token (ntfy access token). */
  token_env?: string;
  /** auto: minimal on public ntfy.sh topics, full elsewhere. */
  detail?: Detail;
};

export type Conditions = {
  /** Only these site hosts (visit host or message host). */
  hosts?: string[];
  /** Never these hosts; `exclude_hosts_mode: 'tag'` keeps them with a "[demo]" prefix instead. */
  exclude_hosts?: string[];
  exclude_hosts_mode?: 'drop' | 'tag';
  /** Team traffic: exclude (default for visit triggers), include (inbox default, tagged "[staff test]"), only. */
  staff?: 'exclude' | 'include' | 'only';
  /** Quality tiers the visit must have (visit triggers). */
  quality?: Tier[];
  /** Network segments the visit must be in (who segments, e.g. k12, gov). */
  segments?: WhoSegment[];
  /** Inbox: only verified (server key) or only browser-captured lines. */
  verified?: boolean;
  /** Prospect matches: minimum confidence (default 0.6). */
  min_confidence?: number;
  /** Page patterns the moment's page must match. */
  pages?: string[];
};

export type Template = { title?: string; body?: string };

export type RuleSpec = {
  triggers: TriggerSpec[];
  conditions: Conditions;
  actions: ActionSpec[];
  /** One message per subject at most this often (forced/urgent moments skip it). 0 = no throttle. */
  throttle_minutes: number;
  /** A visit must be this old before its moments count (lets the session settle). */
  hold_seconds: number;
  /** Quiet aggregation: wait until a subject has had no new moment for this long (0 = send on the next pass). */
  quiet_seconds: number;
  /** ...but never hold a moment longer than this. */
  quiet_max_seconds: number;
  /** How long handled moment keys are remembered. */
  dedupe_days: number;
  /** First evaluation: moments older than this count as already handled (no history flood). */
  backfill_minutes: number;
  /** Only moments this recent are new; older activity is context. */
  window_hours: number;
  /** Custom message (placeholders: {{title}} {{who}} {{what}} {{details}} {{link}} {{site}}). */
  template?: Template;
};

export const SPEC_DEFAULTS: Omit<RuleSpec, 'triggers' | 'actions'> = {
  conditions: {},
  throttle_minutes: 30,
  hold_seconds: 90,
  quiet_seconds: 0,
  quiet_max_seconds: 600,
  dedupe_days: 8,
  backfill_minutes: 15,
  window_hours: 24,
};

export const RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ENV_NAME_RE = /^DOSSIER_ALERT_[A-Z0-9_]{1,60}$/;
const TIERS: readonly Tier[] = ['bot', 'automated', 'datacenter', 'email-scanner', 'foreign', 'no-signal', 'bounced', 'light', 'engaged', 'converted'];
const SEGMENTS: readonly WhoSegment[] = ['k12', 'gov', 'higher-ed', 'business', 'isp', 'mobile', 'hosting', 'unknown'];
const PAGE_RE = /^\/[^\s,]{0,199}$/;

export class SpecError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function num(v: unknown, name: string, min: number, max: number, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new SpecError(`${name} must be a number from ${min} to ${max}`);
  return n;
}

function strList(v: unknown, name: string, test: (s: string) => boolean, max = 50): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && test(x))) throw new SpecError(`${name} is invalid`);
  return v as string[];
}

function parseTrigger(v: unknown, i: number): TriggerSpec {
  if (!isObj(v) || !(TRIGGER_TYPES as readonly unknown[]).includes(v.type)) {
    throw new SpecError(`triggers[${i}].type must be one of ${TRIGGER_TYPES.join(', ')}`);
  }
  const t: TriggerSpec = { type: v.type as TriggerType };
  if (v.force !== undefined) t.force = v.force === true;
  if (v.urgent !== undefined) t.urgent = v.urgent === true;
  if (v.subjects !== undefined) {
    if (v.subjects !== 'any' && v.subjects !== 'named') throw new SpecError(`triggers[${i}].subjects must be any or named`);
    t.subjects = v.subjects;
  }
  const events = strList(v.events, `triggers[${i}].events`, (s) => /^[A-Za-z0-9_:.-]{1,64}\*?$/.test(s));
  if (events) t.events = events;
  const props = strList(v.props, `triggers[${i}].props`, (s) => /^[A-Za-z0-9_.-]{1,64}(=.{0,200})?$/.test(s));
  if (props) t.props = props;
  const pages = strList(v.pages, `triggers[${i}].pages`, (s) => PAGE_RE.test(s));
  if (pages) t.pages = pages;
  if (v.cta !== undefined) {
    if (typeof v.cta !== 'string' || v.cta.length > 300) throw new SpecError(`triggers[${i}].cta must be a regex string`);
    try {
      new RegExp(v.cta, 'i');
    } catch {
      throw new SpecError(`triggers[${i}].cta is not a valid regex`);
    }
    t.cta = v.cta;
  }
  if (t.type === 'server_event' && !t.events?.length) throw new SpecError(`triggers[${i}]: server_event needs events`);
  if (t.type === 'metric') parseMetricTrigger(v, t, i);
  if (t.type === 'metric_stale') parseStaleTrigger(v, t, i);
  if (t.type === 'signal') parseSignalTrigger(v, t, i);
  return t;
}

function parseMetricTrigger(v: Record<string, unknown>, t: TriggerSpec, i: number): void {
  const at = `triggers[${i}]`;
  if (typeof v.metric !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(v.metric)) throw new SpecError(`${at}.metric must name a registered metric`);
  t.metric = v.metric;
  if (v.by !== undefined && v.by !== null) {
    if (typeof v.by !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(v.by)) throw new SpecError(`${at}.by must name a dimension of the metric`);
    t.by = v.by;
  }
  if (v.op !== 'above' && v.op !== 'below') throw new SpecError(`${at}.op must be above or below`);
  t.op = v.op;
  if (typeof v.value !== 'number' || !Number.isFinite(v.value)) throw new SpecError(`${at}.value must be a number`);
  // The same fixed-point range as metric values, checked here so evaluation never meets a bad threshold.
  const exact = parseValue(v.value);
  if (typeof exact === 'string') throw new SpecError(`${at}.value ${exact}`);
  t.value = v.value;
  t.window_minutes = num(v.window_minutes, `${at}.window_minutes`, 1, 31 * 24 * 60, 60);
  if (v.agg !== undefined && v.agg !== null) {
    if (v.agg !== 'sum' && v.agg !== 'avg' && v.agg !== 'max' && v.agg !== 'last') throw new SpecError(`${at}.agg must be sum, avg, max or last`);
    t.agg = v.agg;
  }
  if (v.severity !== undefined && v.severity !== null) {
    if (v.severity !== 'info' && v.severity !== 'warn' && v.severity !== 'critical') throw new SpecError(`${at}.severity must be info, warn or critical`);
    t.severity = v.severity;
  }
}

function parseSeverity(v: Record<string, unknown>, t: TriggerSpec, at: string): void {
  if (v.severity !== undefined && v.severity !== null) {
    if (v.severity !== 'info' && v.severity !== 'warn' && v.severity !== 'critical') throw new SpecError(`${at}.severity must be info, warn or critical`);
    t.severity = v.severity;
  }
}

function parseStaleTrigger(v: Record<string, unknown>, t: TriggerSpec, i: number): void {
  const at = `triggers[${i}]`;
  if (typeof v.metric !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(v.metric)) throw new SpecError(`${at}.metric must name a registered metric`);
  t.metric = v.metric;
  if (v.minutes === undefined || v.minutes === null) throw new SpecError(`${at}.minutes is required (how long without points before it fires)`);
  t.minutes = num(v.minutes, `${at}.minutes`, 5, 31 * 24 * 60, 0);
  if (v.source !== undefined && v.source !== null) {
    if (typeof v.source !== 'string' || !/^[a-z0-9_.:-]{1,64}$/.test(v.source)) throw new SpecError(`${at}.source must be a producer source name`);
    t.source = v.source;
  }
  parseSeverity(v, t, at);
}

function parseSignalTrigger(v: Record<string, unknown>, t: TriggerSpec, i: number): void {
  const at = `triggers[${i}]`;
  const kinds = strList(v.kinds, `${at}.kinds`, (s) => /^[a-z][a-z0-9_]{0,63}$/.test(s));
  if (kinds) t.kinds = kinds;
  if (v.resolve !== undefined) t.resolve = v.resolve === true;
  parseSeverity(v, t, at);
}

function parseAction(v: unknown, i: number): ActionSpec {
  if (!isObj(v)) throw new SpecError(`actions[${i}] must be an object`);
  if (v.type !== 'discord' && v.type !== 'ntfy' && v.type !== 'webhook') throw new SpecError(`actions[${i}].type must be discord, ntfy or webhook`);
  if (typeof v.id !== 'string' || !RULE_ID_RE.test(v.id)) throw new SpecError(`actions[${i}].id must be a short slug`);
  if (typeof v.url_env !== 'string' || !ENV_NAME_RE.test(v.url_env)) {
    throw new SpecError(`actions[${i}].url_env must name an environment variable starting with DOSSIER_ALERT_ (the URL itself is never stored)`);
  }
  const a: ActionSpec = { id: v.id, type: v.type, url_env: v.url_env };
  if (v.token_env !== undefined && v.token_env !== null && v.token_env !== '') {
    if (typeof v.token_env !== 'string' || !ENV_NAME_RE.test(v.token_env)) throw new SpecError(`actions[${i}].token_env must start with DOSSIER_ALERT_`);
    a.token_env = v.token_env;
  }
  if (v.detail !== undefined) {
    if (v.detail !== 'auto' && v.detail !== 'full' && v.detail !== 'minimal') throw new SpecError(`actions[${i}].detail must be auto, full or minimal`);
    a.detail = v.detail;
  }
  return a;
}

function parseConditions(v: unknown): Conditions {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new SpecError('conditions must be an object');
  const c: Conditions = {};
  const host = (s: string) => /^[a-z0-9.*:-]{1,253}$/i.test(s);
  const hosts = strList(v.hosts, 'conditions.hosts', host);
  if (hosts) c.hosts = hosts.map((h) => h.toLowerCase());
  const ex = strList(v.exclude_hosts, 'conditions.exclude_hosts', host);
  if (ex) c.exclude_hosts = ex.map((h) => h.toLowerCase());
  if (v.exclude_hosts_mode !== undefined) {
    if (v.exclude_hosts_mode !== 'drop' && v.exclude_hosts_mode !== 'tag') throw new SpecError('conditions.exclude_hosts_mode must be drop or tag');
    c.exclude_hosts_mode = v.exclude_hosts_mode;
  }
  if (v.staff !== undefined) {
    if (v.staff !== 'exclude' && v.staff !== 'include' && v.staff !== 'only') throw new SpecError('conditions.staff must be exclude, include or only');
    c.staff = v.staff;
  }
  const quality = strList(v.quality, 'conditions.quality', (s) => (TIERS as readonly string[]).includes(s));
  if (quality) c.quality = quality as Tier[];
  const segments = strList(v.segments, 'conditions.segments', (s) => (SEGMENTS as readonly string[]).includes(s));
  if (segments) c.segments = segments as WhoSegment[];
  if (v.verified !== undefined && v.verified !== null) {
    if (typeof v.verified !== 'boolean') throw new SpecError('conditions.verified must be true or false');
    c.verified = v.verified;
  }
  if (v.min_confidence !== undefined) c.min_confidence = num(v.min_confidence, 'conditions.min_confidence', 0, 1, 0.6);
  const pages = strList(v.pages, 'conditions.pages', (s) => PAGE_RE.test(s));
  if (pages) c.pages = pages;
  return c;
}

function parseTemplate(v: unknown): Template | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw new SpecError('template must be an object');
  const t: Template = {};
  if (v.title !== undefined) {
    if (typeof v.title !== 'string' || v.title.length > 200) throw new SpecError('template.title must be text (200 characters at most)');
    t.title = v.title;
  }
  if (v.body !== undefined) {
    if (typeof v.body !== 'string' || v.body.length > 2000) throw new SpecError('template.body must be text (2000 characters at most)');
    t.body = v.body;
  }
  return t.title || t.body ? t : undefined;
}

/** Validate a spec (throws SpecError with a readable message). Unknown keys are dropped. */
export function parseSpec(raw: unknown): RuleSpec {
  if (!isObj(raw)) throw new SpecError('spec must be an object');
  if (!Array.isArray(raw.triggers) || !raw.triggers.length || raw.triggers.length > TRIGGER_TYPES.length * 2) {
    throw new SpecError('spec.triggers must list at least one trigger');
  }
  const triggers = raw.triggers.map(parseTrigger);
  const actions = Array.isArray(raw.actions) ? raw.actions.map(parseAction) : [];
  if (raw.actions !== undefined && !Array.isArray(raw.actions)) throw new SpecError('spec.actions must be a list');
  if (actions.length > 8) throw new SpecError('at most 8 actions per rule');
  if (new Set(actions.map((a) => a.id)).size !== actions.length) throw new SpecError('action ids must be unique');
  const d = SPEC_DEFAULTS;
  const spec: RuleSpec = {
    triggers,
    conditions: parseConditions(raw.conditions),
    actions,
    throttle_minutes: num(raw.throttle_minutes, 'throttle_minutes', 0, 7 * 24 * 60, d.throttle_minutes),
    hold_seconds: num(raw.hold_seconds, 'hold_seconds', 0, 3600, d.hold_seconds),
    quiet_seconds: num(raw.quiet_seconds, 'quiet_seconds', 0, 3600, d.quiet_seconds),
    quiet_max_seconds: num(raw.quiet_max_seconds, 'quiet_max_seconds', 0, 6 * 3600, d.quiet_max_seconds),
    dedupe_days: num(raw.dedupe_days, 'dedupe_days', 1, 90, d.dedupe_days),
    backfill_minutes: num(raw.backfill_minutes, 'backfill_minutes', 0, 7 * 24 * 60, d.backfill_minutes),
    window_hours: num(raw.window_hours, 'window_hours', 1, 7 * 24, d.window_hours),
  };
  if (spec.dedupe_days * 24 < spec.window_hours + 1) throw new SpecError('dedupe_days must cover window_hours (or old moments would alert again)');
  const template = parseTemplate(raw.template);
  if (template) spec.template = template;
  return spec;
}

/** Page pattern match: `/x` exact (trailing slash ignored), `/x/*` anything below /x. */
export function pageMatches(patterns: readonly string[], page: string | null | undefined): boolean {
  const p = (page ?? '').split(/[?#]/)[0]!.replace(/\/+$/, '') || '/';
  return patterns.some((pat) => {
    if (pat.endsWith('/*')) {
      const base = pat.slice(0, -1);
      return p.startsWith(base) && p.length > base.length;
    }
    if (pat.endsWith('*')) return p.startsWith(pat.slice(0, -1));
    return p === (pat.replace(/\/+$/, '') || '/');
  });
}

/** Identity of a configurable trigger's options (moments carry it; a rule only takes its own). */
export function configKey(t: TriggerSpec): string {
  if (t.type === 'intent') return JSON.stringify(['intent', t.pages ?? null, t.cta ?? null]);
  if (t.type === 'server_event') return JSON.stringify(['server_event', t.events ?? null, t.props ?? null]);
  if (t.type === 'metric') return JSON.stringify(['metric', t.metric, t.by ?? null, t.op, t.value, t.window_minutes ?? 60, t.agg ?? null]);
  if (t.type === 'metric_stale') return JSON.stringify(['metric_stale', t.metric, t.minutes, t.source ?? null]);
  if (t.type === 'signal') return JSON.stringify(['signal', t.kinds ?? null, t.severity ?? null, t.resolve ?? false]);
  return '';
}
