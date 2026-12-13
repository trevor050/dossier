/**
 * Metric registry, signal kinds and boards
 * ----------------------------------------
 * Three site settings describe the numbers a host pushes to Dossier and how they are laid out:
 *
 *   metrics       { "<metric>": { label, unit, kind, grain, dims, k, description } }
 *   signal_kinds  { "<kind>": { label, description } }
 *   boards        [ { id, label, panels: [ { type, metric, by, agg, ... } ] } ]
 *
 * Each has a strict parser that throws `MetricConfigError` with the path of the first problem
 * (used by the CLI and the admin API so a bad file gets a readable answer), and a lenient wrapper
 * for the site-settings mechanism (stored JSON is re-validated on every read; invalid = unset).
 * Nothing here is domain specific: every name, label and value comes from the host's JSON.
 */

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
  dims: Record<string, DimDef>;
  /** Cells below k are folded on read (0 = off). Only for `count` metrics. */
  k: number;
  description?: string;
};

export type MetricRegistry = Record<string, MetricDef>;
export type SignalKindDef = { label: string; description?: string };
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

/** Built-in analytics blocks a board can embed, per report route. */
export const ANALYTICS_BLOCKS: Record<string, readonly string[]> = {
  'analytics.pulse': ['activity', 'pages', 'sources', 'campaigns', 'places', 'devices', 'networks', 'actions', 'sections', 'hours', 'quality'],
  'analytics.funnels': ['funnel'],
};

export const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const VALUE_RE = /^[a-z0-9_.:-]{1,64}$/;
const BOARD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const REGISTRY_LIMITS = { metrics: 200, dims: 4, values: 200, signalKinds: 100, boards: 12, panels: 30, k: 1000 } as const;
export const GRAIN_MS: Record<MetricGrain, number> = { hour: 3_600_000, day: 86_400_000 };

export class MetricConfigError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (path: string, why: string): never => {
  throw new MetricConfigError(`${path}: ${why}`);
};

function parseJsonish(v: unknown, what: string): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    throw new MetricConfigError(`${what} is not valid JSON`);
  }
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

/** Validate a metric registry (object keyed by metric name, or its JSON text). */
export function parseRegistry(raw: unknown): MetricRegistry {
  const v = parseJsonish(raw, 'metrics');
  if (!isObj(v)) return fail('metrics', 'must be an object keyed by metric name');
  const names = Object.keys(v);
  if (names.length > REGISTRY_LIMITS.metrics) fail('metrics', `at most ${REGISTRY_LIMITS.metrics} metrics`);
  const out: MetricRegistry = {};
  for (const name of names) {
    const p = `metrics.${name}`;
    if (!NAME_RE.test(name)) fail(p, 'metric names are lowercase letters, digits and _, starting with a letter (max 64)');
    const m = v[name];
    if (!isObj(m)) fail(p, 'must be an object');
    const d = m as Record<string, unknown>;
    const unit = oneOf(d.unit, `${p}.unit`, METRIC_UNITS, 'count');
    const kind = oneOf(d.kind, `${p}.kind`, METRIC_KINDS, 'sum');
    const grain = oneOf(d.grain, `${p}.grain`, METRIC_GRAINS, 'day');
    let k = 0;
    if (d.k !== undefined && d.k !== null) {
      if (typeof d.k !== 'number' || !Number.isInteger(d.k) || d.k < 0 || d.k > REGISTRY_LIMITS.k) fail(`${p}.k`, `must be a whole number from 0 to ${REGISTRY_LIMITS.k}`);
      k = d.k as number;
    }
    if (k > 0 && unit !== 'count') fail(`${p}.k`, 'k applies to count metrics only (a cell below k is a small group of people or things)');
    const dims: Record<string, DimDef> = {};
    if (d.dims !== undefined && d.dims !== null) {
      if (!isObj(d.dims)) fail(`${p}.dims`, 'must be an object keyed by dimension name');
      const dn = Object.keys(d.dims as object);
      if (dn.length > REGISTRY_LIMITS.dims) fail(`${p}.dims`, `at most ${REGISTRY_LIMITS.dims} dimensions per metric`);
      for (const dim of dn) {
        const dp = `${p}.dims.${dim}`;
        if (!NAME_RE.test(dim)) fail(dp, 'dimension names are lowercase letters, digits and _, starting with a letter');
        const raw = (d.dims as Record<string, unknown>)[dim];
        if (raw !== undefined && raw !== null && !isObj(raw)) fail(dp, 'must be an object ({} for any value)');
        const def = (raw ?? {}) as Record<string, unknown>;
        const out: DimDef = {};
        const label = text(def.label, `${dp}.label`, 60);
        if (label) out.label = label;
        if (def.values !== undefined && def.values !== null) {
          if (!Array.isArray(def.values) || !def.values.length || def.values.length > REGISTRY_LIMITS.values) {
            fail(`${dp}.values`, `must list 1 to ${REGISTRY_LIMITS.values} values`);
          }
          for (const [i, x] of (def.values as unknown[]).entries()) {
            if (typeof x !== 'string' || !VALUE_RE.test(x)) fail(`${dp}.values[${i}]`, 'values are 1-64 characters of a-z 0-9 _ . : -');
          }
          out.values = [...new Set(def.values as string[])];
        }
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
    const def: MetricDef = { label: text(d.label, `${p}.label`, 80) ?? name, unit, kind, grain, dims, k };
    const description = text(d.description, `${p}.description`, 300);
    if (description) def.description = description;
    out[name] = def;
  }
  return out;
}

/** Validate signal kinds: `{ kind: { label, description } }` or a list of kind names. */
export function parseSignalKinds(raw: unknown): SignalKinds {
  let v = parseJsonish(raw, 'signal_kinds');
  if (Array.isArray(v)) v = Object.fromEntries(v.map((k) => [k, {}]));
  if (!isObj(v)) return fail('signal_kinds', 'must be an object keyed by kind (or a list of kind names)');
  const names = Object.keys(v);
  if (names.length > REGISTRY_LIMITS.signalKinds) fail('signal_kinds', `at most ${REGISTRY_LIMITS.signalKinds} kinds`);
  const out: SignalKinds = {};
  for (const name of names) {
    const p = `signal_kinds.${name}`;
    if (!NAME_RE.test(name)) fail(p, 'kind names are lowercase letters, digits and _, starting with a letter');
    const d = v[name] ?? {};
    if (!isObj(d)) fail(p, 'must be an object');
    const def: SignalKindDef = { label: text((d as Record<string, unknown>).label, `${p}.label`, 60) ?? name.replace(/_/g, ' ') };
    const description = text((d as Record<string, unknown>).description, `${p}.description`, 300);
    if (description) def.description = description;
    out[name] = def;
  }
  return out;
}

function number(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fail(path, 'must be a finite number');
  return v;
}

/** Panel types that read one metric. */
export const METRIC_PANELS: ReadonlySet<PanelType> = new Set(['stat', 'line', 'bar', 'stacked', 'table', 'breakdown']);

/**
 * Validate boards. With a registry, panels are also checked against it (metric registered, `by`
 * one of its dims, no `sum` over time for gauges): the CLI always passes one so a typo fails at
 * write time; the settings reader does not (a later registry change shows an error in the panel).
 */
export function parseBoards(raw: unknown, registry?: MetricRegistry, kinds?: SignalKinds): Board[] {
  const v = parseJsonish(raw, 'boards');
  const list = isObj(v) && Array.isArray(v.boards) ? v.boards : v;
  if (!Array.isArray(list)) return fail('boards', 'must be a list of boards');
  if (list.length > REGISTRY_LIMITS.boards) fail('boards', `at most ${REGISTRY_LIMITS.boards} boards`);
  const seen = new Set<string>();
  return list.map((b, i) => {
    const p = `boards[${i}]`;
    if (!isObj(b)) fail(p, 'must be an object');
    if (typeof b.id !== 'string' || !BOARD_ID_RE.test(b.id)) fail(`${p}.id`, 'must be a short slug (a-z, 0-9, - and _)');
    if (seen.has(b.id as string)) fail(`${p}.id`, `duplicate board id "${b.id}"`);
    seen.add(b.id as string);
    const board: Board = { id: b.id as string, label: text(b.label, `${p}.label`, 40, true)!, panels: [] };
    const description = text(b.description, `${p}.description`, 300);
    if (description) board.description = description;
    if (!Array.isArray(b.panels) || !b.panels.length) fail(`${p}.panels`, 'must list at least one panel');
    if ((b.panels as unknown[]).length > REGISTRY_LIMITS.panels) fail(`${p}.panels`, `at most ${REGISTRY_LIMITS.panels} panels per board`);
    board.panels = (b.panels as unknown[]).map((x, j) => parsePanel(x, `${p}.panels[${j}]`, registry, kinds));
    return board;
  });
}

function parsePanel(x: unknown, p: string, registry?: MetricRegistry, kinds?: SignalKinds): Panel {
  if (!isObj(x)) return fail(p, 'must be an object');
  const type = oneOf(x.type, `${p}.type`, PANEL_TYPES);
  const panel: Panel = { type };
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
      if (!isObj(t)) fail(`${p}.thresholds`, 'must be an object');
      const th: Thresholds = { direction: oneOf((t as Record<string, unknown>).direction, `${p}.thresholds.direction`, ['above', 'below'] as const, 'above') };
      const tt = t as Record<string, unknown>;
      if (tt.warn !== undefined && tt.warn !== null) th.warn = number(tt.warn, `${p}.thresholds.warn`);
      if (tt.critical !== undefined && tt.critical !== null) th.critical = number(tt.critical, `${p}.thresholds.critical`);
      if (th.warn === undefined && th.critical === undefined) fail(`${p}.thresholds`, 'needs warn, critical or both');
      if (th.warn !== undefined && th.critical !== undefined && (th.direction === 'above' ? th.critical < th.warn : th.critical > th.warn)) {
        fail(`${p}.thresholds`, `critical must be ${th.direction === 'above' ? 'at least' : 'at most'} warn when the direction is ${th.direction}`);
      }
      panel.thresholds = th;
    }
  } else {
    for (const key of ['metric', 'by', 'agg', 'thresholds'] as const) if (x[key] !== undefined) fail(`${p}.${key}`, `does not apply to ${type} panels`);
  }
  if (type === 'signals' || METRIC_PANELS.has(type)) {
    if (x.kinds !== undefined && x.kinds !== null) {
      if (!Array.isArray(x.kinds) || x.kinds.length > 20 || x.kinds.some((k) => typeof k !== 'string' || !NAME_RE.test(k))) fail(`${p}.kinds`, 'must list signal kind names');
      if (kinds) for (const k of x.kinds as string[]) if (!kinds[k]) fail(`${p}.kinds`, `"${k}" is not a registered signal kind`);
      panel.kinds = x.kinds as string[];
    }
  }
  if (type === 'analytics') {
    const query = oneOf(x.query, `${p}.query`, Object.keys(ANALYTICS_BLOCKS));
    const blocks = ANALYTICS_BLOCKS[query]!;
    panel.query = query;
    panel.block = oneOf(x.block, `${p}.block`, blocks, blocks.length === 1 ? blocks[0] : undefined);
  } else if (x.query !== undefined || x.block !== undefined) {
    fail(`${p}.query`, 'only analytics panels take a query');
  }
  return panel;
}

/** Lenient forms for the site-settings mechanism: invalid stored JSON reads as unset. */
export const lenient =
  <T>(parse: (v: unknown) => T) =>
  (v: unknown): T | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    try {
      return parse(v);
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
