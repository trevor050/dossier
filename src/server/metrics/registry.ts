/**
 * Metric registry, signal kinds and boards
 * ----------------------------------------
 * Three site settings describe the numbers a host pushes to Dossier and how they are laid out.
 * Each is a versioned document:
 *
 *   metrics       { "version": 1, "metrics": { "<metric>": { label, unit, kind, grain, timezone, dims, k, description } } }
 *   signal_kinds  { "version": 1, "kinds": { "<kind>": { label, description, title, fields } } }
 *   boards        { "version": 1, "boards": [ { id, label, description, panels: [ { type, metric, by, ... } ] } ] }
 *
 * Every parser runs in one of two modes:
 *   - `write` (CLI, admin API): strict. Unknown fields, unknown panel types and documents of a
 *     newer version are refused with `MetricConfigError` naming the path, so a typo fails loudly.
 *   - `read` (the site-settings reader): unknown fields and unknown panel types are kept as they
 *     are, so a document written by a newer Dossier survives being read (and re-saved) by an older
 *     one. Anything else invalid makes the whole document read as unset.
 * Both modes cap the document's size and nesting depth. Layout is flow-only (`span`), never
 * coordinates. Nothing here is domain specific: every name, label and value is the host's.
 */

export const DOC_VERSION = 1;
export const DOC_LIMITS = { bytes: 256 * 1024, depth: 8 } as const;

export const METRIC_UNITS = ['count', 'usd', 'ms', 'percent', 'ratio', 'bytes'] as const;
export const METRIC_KINDS = ['sum', 'gauge'] as const;
export const METRIC_GRAINS = ['hour', 'day'] as const;
export const AGGS = ['sum', 'avg', 'max', 'last'] as const;
export const SEVERITIES = ['info', 'warn', 'critical'] as const;
export const PANEL_TYPES = ['stat', 'line', 'bar', 'stacked', 'table', 'breakdown', 'signals', 'analytics'] as const;

export type MetricUnit = (typeof METRIC_UNITS)[number];
export type MetricKind = (typeof METRIC_KINDS)[number];
export type MetricGrain = (typeof METRIC_GRAINS)[number];
export type Agg = (typeof AGGS)[number];
export type Severity = (typeof SEVERITIES)[number];
export type PanelType = (typeof PANEL_TYPES)[number];
export type ParseMode = 'write' | 'read';

export type DimDef = {
  label?: string;
  /** Allowed values. Without a list, values must match VALUE_RE. */
  values?: string[];
  /** Display labels for values. */
  labels?: Record<string, string>;
};

export type MetricDef = {
  label: string;
  unit: MetricUnit;
  kind: MetricKind;
  grain: MetricGrain;
  /**
   * IANA time zone the metric's buckets are cut in. Pinned when the metric is first defined (the
   * site's time zone then) and immutable: changing it would move stored days.
   */
  timezone?: string;
  dims: Record<string, DimDef>;
  /** Minimum number of contributors behind a published figure (0 = off). Points must then carry `contributors`. */
  k: number;
  description?: string;
};

export type MetricRegistry = Record<string, MetricDef>;

/** A typed field of a signal title template: one of listed values, or a number. */
export type SignalFieldDef = { label?: string; type: 'value' | 'number'; values?: string[]; labels?: Record<string, string> };

export type SignalKindDef = {
  label: string;
  description?: string;
  /**
   * Title template, `{field}` placeholders filled from the signal's `fields`. With a template the
   * host sends fields, never free text. Sites with any k-protected metric require one per kind.
   */
  title?: string;
  fields?: Record<string, SignalFieldDef>;
};
export type SignalKinds = Record<string, SignalKindDef>;

export type Thresholds = { warn?: number; critical?: number; direction: 'above' | 'below' };

export type Panel = {
  type: PanelType;
  title?: string;
  metric?: string;
  by?: string;
  agg?: Agg;
  compare?: boolean;
  thresholds?: Thresholds;
  span?: 1 | 2 | 3;
  /** `analytics` panels: the built-in report (`analytics.pulse` or `analytics.funnels`). */
  query?: string;
  /** `analytics` panels: which block of the report (see ANALYTICS_BLOCKS). */
  block?: string;
  /** `signals` panels (and chart markers): only these kinds. */
  kinds?: string[];
  /** Short note under the panel title. */
  note?: string;
};

export type Board = { id: string; label: string; description?: string; panels: Panel[] };

export type MetricsDoc = { version: number; metrics: MetricRegistry };
export type SignalKindsDoc = { version: number; kinds: SignalKinds };
export type BoardsDoc = { version: number; boards: Board[] };

/** Built-in analytics blocks a board can embed, per report route. */
export const ANALYTICS_BLOCKS: Record<string, readonly string[]> = {
  'analytics.pulse': ['activity', 'pages', 'sources', 'campaigns', 'places', 'devices', 'networks', 'engagement', 'hours', 'quality'],
  'analytics.funnels': ['funnel', 'forms'],
};

export const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const VALUE_RE = /^[a-z0-9_.:-]{1,64}$/;
export const BOARD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * Names of the dashboard's built-in tabs and sections (lowercase id or label -> the tab shown).
 * Boards appear as tabs next to them, so a board id or label equal to one (case-insensitively) is
 * refused on write: two "Visits" tabs, or a board that shadows a section's route, would mislead.
 */
export const BUILTIN_TABS: ReadonlyMap<string, string> = new Map([
  ['today', 'Today'], ['outreach', 'Outreach'], ['site', 'Site'], ['inbox', 'Inbox'], ['analytics', 'Analytics'],
  ['overview', 'Overview'], ['audience', 'Audience'], ['pages', 'Pages'], ['page', 'Pages'], ['engagement', 'Engagement'],
  ['signals', 'Engagement'], ['paths', 'Paths'], ['changes', 'Changes'], ['problems', 'Problems'], ['visits', 'Visits'],
  ['raw', 'Visits'], ['board', 'Boards'], ['boards', 'Boards'],
]);

export const REGISTRY_LIMITS = { metrics: 200, dims: 4, values: 200, signalKinds: 100, signalFields: 8, boards: 12, panels: 30, k: 1000 } as const;
export const GRAIN_MS: Record<MetricGrain, number> = { hour: 3_600_000, day: 86_400_000 };

// `$schema` is accepted at the top of every document (editor support) and never stored.
const FIELDS = {
  metricsFile: ['$schema', 'version', 'metrics', 'signal_kinds'],
  metricsDoc: ['$schema', 'version', 'metrics'],
  kindsDoc: ['$schema', 'version', 'kinds'],
  kindsFile: ['$schema', 'version', 'signal_kinds'],
  boardsDoc: ['$schema', 'version', 'boards'],
  metric: ['label', 'unit', 'kind', 'grain', 'timezone', 'dims', 'k', 'description'],
  dim: ['label', 'values', 'labels'],
  kind: ['label', 'description', 'title', 'fields'],
  signalField: ['label', 'type', 'values', 'labels'],
  board: ['id', 'label', 'description', 'panels'],
  panel: ['type', 'title', 'note', 'span', 'metric', 'by', 'agg', 'compare', 'thresholds', 'query', 'block', 'kinds'],
  thresholds: ['warn', 'critical', 'direction'],
} as const;

export class MetricConfigError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (path: string, why: string): never => {
  throw new MetricConfigError(`${path}: ${why}`);
};

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length]![b.length]!;
}

/**
 * Known fields of one object. `write`: an unknown field is an error (with a suggestion when it is
 * a near miss). `read`: unknown fields are returned so the caller keeps them.
 */
function fields(o: Record<string, unknown>, allowed: readonly string[], path: string, mode: ParseMode): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const key of Object.keys(o)) {
    if (allowed.includes(key)) continue;
    if (mode === 'write') {
      const near = allowed.find((a) => distance(a, key) <= 2);
      fail(`${path}.${key}`, `unknown field${near ? ` (did you mean "${near}"?)` : ''}; allowed: ${allowed.join(', ')}`);
    }
    extra[key] = o[key];
  }
  return extra;
}

function depth(v: unknown): number {
  if (Array.isArray(v)) return 1 + Math.max(0, ...v.map(depth));
  if (isObj(v)) return 1 + Math.max(0, ...Object.values(v).map(depth));
  return 0;
}

/** JSON text or a value; checked against the size and depth caps. */
function load(v: unknown, what: string): unknown {
  let value = v;
  let size: number;
  if (typeof v === 'string') {
    size = v.length;
    if (size > DOC_LIMITS.bytes) fail(what, `is larger than ${DOC_LIMITS.bytes / 1024} KiB`);
    try {
      value = JSON.parse(v);
    } catch {
      return fail(what, 'is not valid JSON');
    }
  } else {
    size = JSON.stringify(v ?? null).length;
    if (size > DOC_LIMITS.bytes) fail(what, `is larger than ${DOC_LIMITS.bytes / 1024} KiB`);
  }
  if (depth(value) > DOC_LIMITS.depth) fail(what, `nests deeper than ${DOC_LIMITS.depth} levels`);
  return value;
}

function version(v: unknown, path: string, mode: ParseMode): number {
  if (v === undefined || v === null) return mode === 'write' ? fail(`${path}.version`, `is required (${DOC_VERSION})`) : DOC_VERSION;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return fail(`${path}.version`, 'must be a whole number');
  if (v > DOC_VERSION && mode === 'write') fail(`${path}.version`, `${v} is newer than this Dossier understands (${DOC_VERSION}); upgrade Dossier or write version ${DOC_VERSION}`);
  return v;
}

function text(v: unknown, path: string, max: number, required = false): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) fail(path, 'is required');
    return undefined;
  }
  if (typeof v !== 'string') return fail(path, 'must be text');
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!s && required) fail(path, 'is required');
  if (s.length > max) fail(path, `must be at most ${max} characters`);
  return s || undefined;
}

function oneOf<T extends string>(v: unknown, path: string, list: readonly T[], fallback?: T): T {
  if ((v === undefined || v === null) && fallback !== undefined) return fallback;
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) return fail(path, `must be one of ${list.join(', ')}`);
  return v as T;
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parseMetric(name: string, m: unknown, p: string, mode: ParseMode): MetricDef {
  if (!NAME_RE.test(name)) fail(p, 'metric names are lowercase letters, digits and _, starting with a letter (max 64)');
  if (!isObj(m)) return fail(p, 'must be an object');
  const extra = fields(m, FIELDS.metric, p, mode);
  const unit = oneOf(m.unit, `${p}.unit`, METRIC_UNITS, 'count');
  const kind = oneOf(m.kind, `${p}.kind`, METRIC_KINDS, 'sum');
  const grain = oneOf(m.grain, `${p}.grain`, METRIC_GRAINS, 'day');
  let k = 0;
  if (m.k !== undefined && m.k !== null) {
    if (typeof m.k !== 'number' || !Number.isInteger(m.k) || m.k < 0 || m.k > REGISTRY_LIMITS.k) fail(`${p}.k`, `must be a whole number from 0 to ${REGISTRY_LIMITS.k}`);
    k = m.k as number;
  }
  const dims: Record<string, DimDef> = {};
  if (m.dims !== undefined && m.dims !== null) {
    if (!isObj(m.dims)) fail(`${p}.dims`, 'must be an object keyed by dimension name');
    const dn = Object.keys(m.dims as object);
    if (dn.length > REGISTRY_LIMITS.dims) fail(`${p}.dims`, `at most ${REGISTRY_LIMITS.dims} dimensions per metric`);
    for (const dim of dn) {
      const dp = `${p}.dims.${dim}`;
      if (!NAME_RE.test(dim)) fail(dp, 'dimension names are lowercase letters, digits and _, starting with a letter');
      const raw = (m.dims as Record<string, unknown>)[dim];
      if (raw !== undefined && raw !== null && !isObj(raw)) fail(dp, 'must be an object ({} for any value)');
      const def = (raw ?? {}) as Record<string, unknown>;
      const out: DimDef = { ...fields(def, FIELDS.dim, dp, mode) };
      const label = text(def.label, `${dp}.label`, 60);
      if (label) out.label = label;
      if (def.values !== undefined && def.values !== null) out.values = valueList(def.values, `${dp}.values`);
      if (def.labels !== undefined && def.labels !== null) {
        if (!isObj(def.labels)) fail(`${dp}.labels`, 'must map values to labels');
        const labels: Record<string, string> = {};
        for (const [val, l] of Object.entries(def.labels as object)) {
          if (!VALUE_RE.test(val)) fail(`${dp}.labels.${val}`, 'is not a valid value');
          if (out.values && !out.values.includes(val)) fail(`${dp}.labels.${val}`, 'is not one of the listed values');
          labels[val] = text(l, `${dp}.labels.${val}`, 60, true)!;
        }
        out.labels = labels;
      }
      dims[dim] = out;
    }
  }
  if (k > 0) {
    for (const [dim, dd] of Object.entries(dims)) {
      if (!dd.values) fail(`${p}.dims.${dim}.values`, `is required: ${name} has k = ${k}, so each dimension lists its values (an open value could carry an identifier)`);
    }
  }
  const def: MetricDef = { ...extra, label: text(m.label, `${p}.label`, 80) ?? name, unit, kind, grain, dims, k } as MetricDef;
  if (m.timezone !== undefined && m.timezone !== null) {
    if (typeof m.timezone !== 'string' || !validTimezone(m.timezone)) fail(`${p}.timezone`, 'must be an IANA time zone such as America/Chicago');
    def.timezone = m.timezone as string;
  }
  const description = text(m.description, `${p}.description`, 300);
  if (description) def.description = description;
  return def;
}

/** The registry object itself (`{ "<metric>": {...} }`), in a document's `metrics`. */
export function parseRegistry(raw: unknown, mode: ParseMode = 'write', path = 'metrics'): MetricRegistry {
  const v = load(raw, path);
  if (!isObj(v)) return fail(path, 'must be an object keyed by metric name');
  const names = Object.keys(v);
  if (names.length > REGISTRY_LIMITS.metrics) fail(path, `at most ${REGISTRY_LIMITS.metrics} metrics`);
  const out: MetricRegistry = {};
  for (const name of names) out[name] = parseMetric(name, v[name], `${path}.${name}`, mode);
  return out;
}

/** Signal kinds object (`{ "<kind>": { label, description } }`). */
export function parseSignalKinds(raw: unknown, mode: ParseMode = 'write', path = 'signal_kinds'): SignalKinds {
  const v = load(raw, path);
  if (!isObj(v)) return fail(path, 'must be an object keyed by kind');
  const names = Object.keys(v);
  if (names.length > REGISTRY_LIMITS.signalKinds) fail(path, `at most ${REGISTRY_LIMITS.signalKinds} kinds`);
  const out: SignalKinds = {};
  for (const name of names) {
    const p = `${path}.${name}`;
    if (!NAME_RE.test(name)) fail(p, 'kind names are lowercase letters, digits and _, starting with a letter');
    const d = v[name] ?? {};
    if (!isObj(d)) fail(p, 'must be an object');
    const o = d as Record<string, unknown>;
    const def = { ...fields(o, FIELDS.kind, p, mode), label: text(o.label, `${p}.label`, 60) ?? name.replace(/_/g, ' ') } as SignalKindDef;
    const description = text(o.description, `${p}.description`, 300);
    if (description) def.description = description;
    parseTemplate(def, o, p, mode);
    out[name] = def;
  }
  return out;
}

const PLACEHOLDER_RE = /\{([^{}]*)\}/g;

function valueList(v: unknown, path: string): string[] {
  if (!Array.isArray(v) || !v.length || v.length > REGISTRY_LIMITS.values) fail(path, `must list 1 to ${REGISTRY_LIMITS.values} values`);
  for (const [i, x] of (v as unknown[]).entries()) if (typeof x !== 'string' || !VALUE_RE.test(x)) fail(`${path}[${i}]`, 'values are 1-64 characters of a-z 0-9 _ . : -');
  return [...new Set(v as string[])];
}

/** A kind's `title` template and its typed `fields`. Every placeholder is a declared field and every field is used. */
function parseTemplate(def: SignalKindDef, o: Record<string, unknown>, p: string, mode: ParseMode): void {
  if (o.fields !== undefined && o.fields !== null) {
    if (!isObj(o.fields)) fail(`${p}.fields`, 'must be an object keyed by field name');
    const names = Object.keys(o.fields as object);
    if (names.length > REGISTRY_LIMITS.signalFields) fail(`${p}.fields`, `at most ${REGISTRY_LIMITS.signalFields} fields`);
    const out: Record<string, SignalFieldDef> = {};
    for (const f of names) {
      const fp = `${p}.fields.${f}`;
      if (!NAME_RE.test(f)) fail(fp, 'field names are lowercase letters, digits and _, starting with a letter');
      const raw = (o.fields as Record<string, unknown>)[f];
      if (!isObj(raw)) return fail(fp, 'must be an object: {"values": [...]} or {"type": "number"}');
      const fd = { ...fields(raw, FIELDS.signalField, fp, mode), type: oneOf(raw.type, `${fp}.type`, ['value', 'number'] as const, 'value') } as SignalFieldDef;
      const label = text(raw.label, `${fp}.label`, 60);
      if (label) fd.label = label;
      if (fd.type === 'number') {
        if (raw.values !== undefined || raw.labels !== undefined) fail(fp, 'a number field takes no values or labels');
      } else {
        if (raw.values === undefined || raw.values === null) fail(`${fp}.values`, 'is required: a text field lists its values (free text could carry an identifier)');
        fd.values = valueList(raw.values, `${fp}.values`);
        if (raw.labels !== undefined && raw.labels !== null) {
          if (!isObj(raw.labels)) fail(`${fp}.labels`, 'must map values to labels');
          const labels: Record<string, string> = {};
          for (const [val, l] of Object.entries(raw.labels as object)) {
            if (!fd.values.includes(val)) fail(`${fp}.labels.${val}`, 'is not one of the listed values');
            labels[val] = text(l, `${fp}.labels.${val}`, 80, true)!;
          }
          fd.labels = labels;
        }
      }
      out[f] = fd;
    }
    def.fields = out;
  }
  if (o.title !== undefined && o.title !== null) {
    const title = text(o.title, `${p}.title`, 120, true)!;
    const used = new Set<string>();
    for (const m of title.matchAll(PLACEHOLDER_RE)) {
      if (!def.fields?.[m[1]!]) fail(`${p}.title`, `{${m[1]}} is not one of the kind's fields (${Object.keys(def.fields ?? {}).join(', ') || 'none'})`);
      used.add(m[1]!);
    }
    for (const f of Object.keys(def.fields ?? {})) if (!used.has(f)) fail(`${p}.fields.${f}`, 'is not used in the title template');
    def.title = title;
  } else if (def.fields) {
    fail(`${p}.title`, 'is required when the kind has fields (a template such as "Sync failed in {region}")');
  }
}

/** Fill a kind's title template. `values` were validated against its fields. */
export function renderTitle(def: SignalKindDef, values: Record<string, string | number>): string {
  return def.title!.replace(PLACEHOLDER_RE, (_, f: string) => {
    const v = values[f]!;
    const fd = def.fields![f]!;
    return typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 6 }) : (fd.labels?.[v] ?? valueLabel(undefined, v));
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// What renderTitle writes for a number (en-US grouping, at most 6 decimals).
const NUMBER_RE = '-?\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,6})?';
const templateRes = new WeakMap<SignalKindDef, RegExp | null>();

/** Whether `title` is one renderTitle can produce from the kind's template (null when the kind has none). */
function fromTemplate(def: SignalKindDef, title: string): boolean {
  if (!def.title) return false;
  let re = templateRes.get(def);
  if (re === undefined) {
    let src = '';
    let last = 0;
    let ok = true;
    for (const m of def.title.matchAll(PLACEHOLDER_RE)) {
      const fd = def.fields?.[m[1]!];
      if (!fd || (fd.type !== 'number' && !fd.values?.length)) {
        ok = false;
        break;
      }
      src += escapeRe(def.title.slice(last, m.index));
      src += fd.type === 'number' ? NUMBER_RE : `(?:${fd.values!.map((v) => escapeRe(fd.labels?.[v] ?? valueLabel(undefined, v))).join('|')})`;
      last = m.index + m[0].length;
    }
    re = ok ? new RegExp(`^${src}${escapeRe(def.title.slice(last))}$`) : null;
    templateRes.set(def, re);
  }
  return re !== null && re.test(title);
}

/**
 * The title shown for a stored signal. On sites with k-protected metrics (`templatesRequired`) a
 * title must be one the registry writes: its kind's template (filled with declared values or
 * numbers), the kind's label or the kind's name. Anything else (a free title or a producer key
 * stored by an earlier build) is replaced by the kind's label, so readers without admin access only
 * ever see registry text. Other sites show titles as stored.
 */
export function shownTitle(site: { settings: Settings }, kind: string, title: string): string {
  if (!templatesRequired(site)) return title;
  const kinds = kindsOf(site);
  const def = Object.hasOwn(kinds, kind) ? kinds[kind]! : undefined;
  const label = def?.label ?? valueLabel(undefined, kind);
  if (!def) return label;
  return title === label || title === kind || fromTemplate(def, title) ? title : label;
}

/**
 * A metrics file for `dossier metrics define`: `{ "version": 1, "metrics": {...}, "signal_kinds": {...} }`
 * (either part may be left out; a left-out part is not changed).
 */
export function parseMetricsFile(raw: unknown): { version: number; metrics?: MetricRegistry; signal_kinds?: SignalKinds } {
  const v = load(raw, 'file');
  if (!isObj(v)) return fail('file', 'must be an object: {"version": 1, "metrics": {...}, "signal_kinds": {...}}');
  const out: { version: number; metrics?: MetricRegistry; signal_kinds?: SignalKinds } = { version: version(v.version, 'file', 'write') };
  fields(v, FIELDS.metricsFile, 'file', 'write');
  if (v.metrics === undefined && v.signal_kinds === undefined) fail('file', 'needs "metrics", "signal_kinds" or both');
  if (v.metrics !== undefined) out.metrics = parseRegistry(v.metrics, 'write');
  if (v.signal_kinds !== undefined) out.signal_kinds = parseSignalKinds(v.signal_kinds, 'write');
  return out;
}

/** A signal kinds file for `dossier signals define`: `{ "version": 1, "signal_kinds": {...} }`. */
export function parseSignalKindsFile(raw: unknown): SignalKinds {
  const v = load(raw, 'file');
  if (!isObj(v)) return fail('file', 'must be an object: {"version": 1, "signal_kinds": {...}}');
  version(v.version, 'file', 'write');
  fields(v, FIELDS.kindsFile, 'file', 'write');
  return parseSignalKinds(v.signal_kinds ?? {}, 'write');
}

/** Stored setting `metrics`. */
export function parseMetricsDoc(raw: unknown, mode: ParseMode = 'read'): MetricsDoc {
  const v = load(raw, 'metrics');
  if (!isObj(v)) return fail('metrics', 'must be {"version": 1, "metrics": {...}}');
  const ver = version(v.version, 'metrics', mode);
  const extra = fields(v, FIELDS.metricsDoc, 'metrics', mode);
  return { ...extra, version: ver, metrics: parseRegistry(v.metrics ?? {}, mode, 'metrics.metrics') };
}

/** Stored setting `signal_kinds`. */
export function parseSignalKindsDoc(raw: unknown, mode: ParseMode = 'read'): SignalKindsDoc {
  const v = load(raw, 'signal_kinds');
  if (!isObj(v)) return fail('signal_kinds', 'must be {"version": 1, "kinds": {...}}');
  const ver = version(v.version, 'signal_kinds', mode);
  const extra = fields(v, FIELDS.kindsDoc, 'signal_kinds', mode);
  return { ...extra, version: ver, kinds: parseSignalKinds(v.kinds ?? {}, mode, 'signal_kinds.kinds') };
}

function number(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fail(path, 'must be a finite number');
  return v;
}

/** Panel types that read one metric. */
export const METRIC_PANELS: ReadonlySet<string> = new Set(['stat', 'line', 'bar', 'stacked', 'table', 'breakdown']);

/**
 * Boards document (`{ "version": 1, "boards": [...] }`; also stored as the `boards` setting). With
 * a registry, panels are checked against it (metric registered, `by` one of its dims, no `sum`
 * over time for gauges): `dossier boards set` always passes one so a typo fails at write time; the
 * settings reader does not (a later registry change shows an error in the panel instead).
 */
export function parseBoardsDoc(raw: unknown, mode: ParseMode = 'read', registry?: MetricRegistry, kinds?: SignalKinds): BoardsDoc {
  const v = load(raw, 'boards');
  if (!isObj(v)) return fail('boards', 'must be {"version": 1, "boards": [...]}');
  // Version first: a document from a newer Dossier is reported as such, not as unknown fields.
  const ver = version(v.version, 'boards', mode);
  const extra = fields(v, FIELDS.boardsDoc, 'boards', mode);
  const list = v.boards ?? [];
  if (!Array.isArray(list)) return fail('boards.boards', 'must be a list of boards');
  if (list.length > REGISTRY_LIMITS.boards) fail('boards.boards', `at most ${REGISTRY_LIMITS.boards} boards`);
  const seen = new Set<string>();
  const boards = list.map((b, i) => {
    const p = `boards.boards[${i}]`;
    if (!isObj(b)) return fail(p, 'must be an object');
    const bx = fields(b, FIELDS.board, p, mode);
    if (typeof b.id !== 'string' || !BOARD_ID_RE.test(b.id)) fail(`${p}.id`, 'must be a short slug (a-z, 0-9, - and _)');
    if (seen.has(b.id as string)) fail(`${p}.id`, `duplicate board id "${b.id}"`);
    seen.add(b.id as string);
    const board = { ...bx, id: b.id as string, label: text(b.label, `${p}.label`, 40, true)!, panels: [] } as Board;
    if (mode === 'write') {
      for (const [field, value] of [['id', board.id], ['label', board.label]] as const) {
        const tab = BUILTIN_TABS.get(value.trim().toLowerCase());
        if (tab) fail(`${p}.${field}`, `"${value}" collides with the built-in "${tab}" tab; choose another ${field}`);
      }
    }
    const description = text(b.description, `${p}.description`, 300);
    if (description) board.description = description;
    if (!Array.isArray(b.panels) || !b.panels.length) fail(`${p}.panels`, 'must list at least one panel');
    if ((b.panels as unknown[]).length > REGISTRY_LIMITS.panels) fail(`${p}.panels`, `at most ${REGISTRY_LIMITS.panels} panels per board`);
    board.panels = (b.panels as unknown[]).map((x, j) => parsePanel(x, `${p}.panels[${j}]`, mode, registry, kinds));
    return board;
  });
  return { ...extra, version: ver, boards };
}

function parsePanel(x: unknown, p: string, mode: ParseMode, registry?: MetricRegistry, kinds?: SignalKinds): Panel {
  if (!isObj(x)) return fail(p, 'must be an object');
  // A panel type from a newer Dossier is kept untouched on read; the dashboard skips it.
  if (mode === 'read' && typeof x.type === 'string' && !(PANEL_TYPES as readonly string[]).includes(x.type)) return { ...x } as Panel;
  const type = oneOf(x.type, `${p}.type`, PANEL_TYPES);
  const panel = { ...fields(x, FIELDS.panel, p, mode), type } as Panel;
  const title = text(x.title, `${p}.title`, 80);
  if (title) panel.title = title;
  const note = text(x.note, `${p}.note`, 200);
  if (note) panel.note = note;
  if (x.span !== undefined && x.span !== null) {
    if (x.span !== 1 && x.span !== 2 && x.span !== 3) fail(`${p}.span`, 'must be 1, 2 or 3');
    panel.span = x.span as 1 | 2 | 3;
  }
  if (METRIC_PANELS.has(type)) {
    if (typeof x.metric !== 'string' || !NAME_RE.test(x.metric)) fail(`${p}.metric`, 'must name a registered metric');
    panel.metric = x.metric as string;
    const def = registry?.[panel.metric];
    if (registry && !def) fail(`${p}.metric`, `"${panel.metric}" is not in the metric registry`);
    if (x.by !== undefined && x.by !== null) {
      if (typeof x.by !== 'string' || !NAME_RE.test(x.by)) fail(`${p}.by`, 'must name a dimension of the metric');
      if (def && !def.dims[x.by as string]) fail(`${p}.by`, `"${x.by}" is not a dimension of ${panel.metric} (dims: ${Object.keys(def.dims).join(', ') || 'none'})`);
      panel.by = x.by as string;
    }
    if ((type === 'stacked' || type === 'breakdown') && !panel.by) fail(`${p}.by`, `a ${type} panel needs "by" (a dimension of the metric)`);
    if (type === 'bar' && panel.by) fail(`${p}.by`, 'a bar panel shows one series over time; use "stacked" to split it or "breakdown" to rank values');
    if (x.agg !== undefined && x.agg !== null) {
      panel.agg = oneOf(x.agg, `${p}.agg`, AGGS);
      if (def?.kind === 'gauge' && panel.agg === 'sum') fail(`${p}.agg`, `${panel.metric} is a gauge; gauges are never summed across time (use last, avg or max)`);
    }
    if (x.compare !== undefined && x.compare !== null) {
      if (typeof x.compare !== 'boolean') fail(`${p}.compare`, 'must be true or false');
      panel.compare = x.compare as boolean;
    }
    if (x.thresholds !== undefined && x.thresholds !== null) {
      const t = x.thresholds;
      if (!isObj(t)) return fail(`${p}.thresholds`, 'must be an object');
      const th = { ...fields(t, FIELDS.thresholds, `${p}.thresholds`, mode), direction: oneOf(t.direction, `${p}.thresholds.direction`, ['above', 'below'] as const, 'above') } as Thresholds;
      if (t.warn !== undefined && t.warn !== null) th.warn = number(t.warn, `${p}.thresholds.warn`);
      if (t.critical !== undefined && t.critical !== null) th.critical = number(t.critical, `${p}.thresholds.critical`);
      if (th.warn === undefined && th.critical === undefined) fail(`${p}.thresholds`, 'needs warn, critical or both');
      if (th.warn !== undefined && th.critical !== undefined && (th.direction === 'above' ? th.critical < th.warn : th.critical > th.warn)) {
        fail(`${p}.thresholds`, `critical must be ${th.direction === 'above' ? 'at least' : 'at most'} warn when the direction is ${th.direction}`);
      }
      panel.thresholds = th;
    }
  } else {
    for (const key of ['metric', 'by', 'agg', 'thresholds', 'compare'] as const) if (x[key] !== undefined) fail(`${p}.${key}`, `does not apply to ${type} panels`);
  }
  if (type === 'signals' || METRIC_PANELS.has(type)) {
    if (x.kinds !== undefined && x.kinds !== null) {
      if (!Array.isArray(x.kinds) || x.kinds.length > 20 || x.kinds.some((k) => typeof k !== 'string' || !NAME_RE.test(k))) fail(`${p}.kinds`, 'must list signal kind names');
      if (kinds) for (const k of x.kinds as string[]) if (!kinds[k]) fail(`${p}.kinds`, `"${k}" is not a registered signal kind`);
      panel.kinds = x.kinds as string[];
    }
  } else if (x.kinds !== undefined) {
    fail(`${p}.kinds`, `does not apply to ${type} panels`);
  }
  if (type === 'analytics') {
    const query = oneOf(x.query, `${p}.query`, Object.keys(ANALYTICS_BLOCKS));
    const blocks = ANALYTICS_BLOCKS[query]!;
    panel.query = query;
    panel.block = oneOf(x.block, `${p}.block`, blocks, blocks[0]);
  } else if (x.query !== undefined || x.block !== undefined) {
    fail(`${p}.query`, 'only analytics panels take a query');
  }
  return panel;
}

/** Settings-reader form: parse in `read` mode; anything invalid reads as unset. */
export const readDoc =
  <T>(parse: (v: unknown, mode: ParseMode) => T) =>
  (v: unknown): T | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    try {
      return parse(v, 'read');
    } catch {
      return undefined;
    }
  };

/** Canonical cell key: dims sorted by name, `name=value` joined by `|` ('' = no dims). */
export function dimsKey(dims: Record<string, string>): string {
  return Object.keys(dims)
    .sort()
    .map((k) => `${k}=${dims[k]}`)
    .join('|');
}

/** Human label for a dimension value: the registry's label, else the value with separators as spaces. */
export function valueLabel(def: DimDef | undefined, value: string): string {
  const l = def?.labels?.[value];
  if (l) return l;
  const s = value.replace(/[_.:-]+/g, ' ').trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : value;
}

type Settings = { metrics?: MetricsDoc; signal_kinds?: SignalKindsDoc; boards?: BoardsDoc; timezone?: string };
/** The site's registry (empty without the module). */
export const registryOf = (s: { settings: Settings }): MetricRegistry => s.settings.metrics?.metrics ?? {};
export const kindsOf = (s: { settings: Settings }): SignalKinds => s.settings.signal_kinds?.kinds ?? {};
export const boardsOf = (s: { settings: Settings }): Board[] => s.settings.boards?.boards ?? [];
/** The zone a metric's buckets are cut in: its pinned zone, else the site's. */
export const metricZone = (def: MetricDef, s: { settings: Settings }): string => def.timezone ?? (s.settings.timezone || 'UTC');

/** Sites with any k-protected metric take signal titles only from registered templates. */
export const templatesRequired = (s: { settings: Settings }): boolean => Object.values(registryOf(s)).some((d) => d.k > 0);

/**
 * Pin each metric's time zone and grain against the registry already stored. A new metric takes the
 * site's time zone unless it names one; an existing metric keeps its zone and grain (stored buckets
 * were cut with them), and changing either is refused: define a new metric instead. Applied to
 * every write of the `metrics` setting, whichever path it comes through.
 */
export function pinRegistry(next: MetricRegistry, current: MetricRegistry, siteTz: string): MetricRegistry {
  for (const [name, def] of Object.entries(next)) {
    const old = Object.hasOwn(current, name) ? current[name] : undefined;
    if (old) {
      const zone = old.timezone ?? siteTz;
      if (def.timezone && def.timezone !== zone) {
        throw new MetricConfigError(`metrics.${name}.timezone: is ${zone} and cannot change (stored days were cut in it); define a new metric for ${def.timezone}`);
      }
      if (def.grain !== old.grain) {
        throw new MetricConfigError(`metrics.${name}.grain: is ${old.grain} and cannot change (stored buckets were cut with it); define a new metric`);
      }
      def.timezone = zone;
    } else {
      def.timezone ??= siteTz;
    }
  }
  return next;
}
