import {
  AGGS,
  ANALYTICS_BLOCKS,
  BOARD_ID_RE,
  DOC_VERSION,
  METRIC_GRAINS,
  METRIC_KINDS,
  METRIC_PANELS,
  METRIC_UNITS,
  MetricConfigError,
  NAME_RE,
  PANEL_TYPES,
  REGISTRY_LIMITS,
  VALUE_RE,
  parseBoardsDoc,
  parseMetricsFile,
  parseSignalKindsFile,
  type MetricRegistry,
  type SignalKinds,
} from '../server/metrics/registry.js';
import type { JsonSchema, SchemaError } from './validator.js';

/**
 * Metrics module documents
 * ------------------------
 * The rules for metric registries, signal kinds and boards live in their parsers
 * (`server/metrics/registry.ts`): they also check cross-references a JSON Schema cannot express
 * (a panel's `by` must be a dimension of its metric, a gauge is never summed over time, a label
 * value must be one of the listed values). The schemas below are generated from the same
 * constants and describe the structure for editors and agents; `dossier validate` and the server
 * both run the parsers. `test/schemas.test.ts` holds the two to the same verdict on a corpus.
 */

export const SCHEMA_BASE = 'https://raw.githubusercontent.com/trevor050/dossier/main/schemas/';
export const re = (r: RegExp) => r.source;
const text = (maxLength: number, description?: string): JsonSchema => ({ type: 'string', maxLength, ...(description ? { description } : {}) });
const version: JsonSchema = { type: 'integer', minimum: 1, maximum: DOC_VERSION, description: `Document format version (${DOC_VERSION}).` };

const dim: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: text(60),
    values: {
      type: 'array',
      minItems: 1,
      maxItems: REGISTRY_LIMITS.values,
      items: { type: 'string', pattern: re(VALUE_RE) },
      description: 'Closed list of values; points with any other value are refused. Leave out for an open dimension.',
    },
    labels: {
      type: 'object',
      propertyNames: { pattern: re(VALUE_RE) },
      additionalProperties: { type: 'string', minLength: 1, maxLength: 60 },
      description: 'Display label per value (each key must be one of `values` when that is set).',
    },
  },
};

const metric: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: text(80, 'Display name (default: the metric name).'),
    unit: { enum: [...METRIC_UNITS], default: 'count' },
    kind: { enum: [...METRIC_KINDS], default: 'sum', description: '`sum`: amounts that add up over time. `gauge`: a level (never summed across time).' },
    grain: { enum: [...METRIC_GRAINS], default: 'day', description: 'Bucket size. Fixed once defined.' },
    timezone: { type: 'string', format: 'iana-timezone', description: 'Where daily buckets are cut (default: the site time zone). Fixed once defined.' },
    dims: {
      type: 'object',
      maxProperties: REGISTRY_LIMITS.dims,
      propertyNames: { pattern: re(NAME_RE) },
      additionalProperties: dim,
      description: 'Dimensions; every point names a value for each.',
    },
    k: {
      type: 'integer',
      minimum: 0,
      maximum: REGISTRY_LIMITS.k,
      default: 0,
      description: 'Minimum contributors per shown value (k-anonymity). k > 0: points need `contributors` and mode `set`.',
    },
    description: text(300),
  },
  if: { required: ['k'], properties: { k: { minimum: 1 } } },
  then: { properties: { dims: { additionalProperties: { required: ['values'] } } } },
};

const registry: JsonSchema = {
  type: 'object',
  maxProperties: REGISTRY_LIMITS.metrics,
  propertyNames: { pattern: re(NAME_RE) },
  additionalProperties: metric,
  description: 'Metrics by name (lowercase letters, digits and _, starting with a letter).',
};

const signalField: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: text(60),
    type: { enum: ['value', 'number'], default: 'value' },
    values: { type: 'array', minItems: 1, maxItems: REGISTRY_LIMITS.values, items: { type: 'string', pattern: re(VALUE_RE) } },
    labels: { type: 'object', propertyNames: { pattern: re(VALUE_RE) }, additionalProperties: { type: 'string', minLength: 1, maxLength: 80 } },
  },
  if: { required: ['type'], properties: { type: { const: 'number' } } },
  then: { not: { anyOf: [{ required: ['values'] }, { required: ['labels'] }] } },
  else: { required: ['values'] },
};

const signalKinds: JsonSchema = {
  type: 'object',
  maxProperties: REGISTRY_LIMITS.signalKinds,
  propertyNames: { pattern: re(NAME_RE) },
  additionalProperties: {
    type: 'object',
    additionalProperties: false,
    properties: {
      label: text(60),
      description: text(300),
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'Title template; `{field}` placeholders are filled from the signal\'s `fields` (every placeholder a declared field, every field used).',
      },
      fields: {
        type: 'object',
        maxProperties: REGISTRY_LIMITS.signalFields,
        propertyNames: { pattern: re(NAME_RE) },
        additionalProperties: signalField,
        description: 'Typed template fields: a closed list of values, or `{"type": "number"}`. Sites with a k > 0 metric need a template on every kind.',
      },
    },
    dependentRequired: { fields: ['title'] },
  },
  description: 'Signal kinds by name.',
};

const metricPanel = [...METRIC_PANELS];
const panel: JsonSchema = {
  type: 'object',
  required: ['type'],
  additionalProperties: false,
  properties: {
    type: { enum: [...PANEL_TYPES] },
    title: text(80),
    note: text(200),
    span: { enum: [1, 2, 3], description: 'Columns the panel takes (flow layout).' },
    metric: { type: 'string', pattern: re(NAME_RE), description: 'Metric panels: a registered metric.' },
    by: { type: 'string', pattern: re(NAME_RE), description: 'A dimension of the metric (required for stacked and breakdown; not allowed on bar).' },
    agg: { enum: [...AGGS], description: 'How the range is folded into one value. Gauges never take `sum`.' },
    compare: { type: 'boolean', description: 'Show the previous period.' },
    thresholds: {
      type: 'object',
      additionalProperties: false,
      properties: { warn: { type: 'number' }, critical: { type: 'number' }, direction: { enum: ['above', 'below'], default: 'above' } },
      anyOf: [{ required: ['warn'] }, { required: ['critical'] }],
    },
    kinds: { type: 'array', maxItems: 20, items: { type: 'string', pattern: re(NAME_RE) }, description: 'Signal kinds to show (signals panels, or markers on metric panels).' },
    query: { enum: Object.keys(ANALYTICS_BLOCKS), description: 'Analytics panels: which report.' },
    block: { enum: [...new Set(Object.values(ANALYTICS_BLOCKS).flat())], description: 'Analytics panels: which block of the report.' },
  },
  allOf: [
    {
      if: { properties: { type: { enum: metricPanel } } },
      then: { required: ['metric'], not: { anyOf: [{ required: ['query'] }, { required: ['block'] }] } },
      else: { not: { anyOf: ['metric', 'by', 'agg', 'thresholds', 'compare'].map((k) => ({ required: [k] })) } },
    },
    { if: { properties: { type: { enum: ['stacked', 'breakdown'] } } }, then: { required: ['by'] } },
    { if: { properties: { type: { const: 'bar' } } }, then: { not: { required: ['by'] } } },
    { if: { properties: { type: { const: 'analytics' } } }, then: { required: ['query'], not: { required: ['kinds'] } } },
    { if: { properties: { type: { const: 'signals' } } }, then: { not: { anyOf: [{ required: ['query'] }, { required: ['block'] }] } } },
  ],
};

const board: JsonSchema = {
  type: 'object',
  required: ['id', 'label', 'panels'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: re(BOARD_ID_RE) },
    label: { type: 'string', minLength: 1, maxLength: 40 },
    description: text(300),
    panels: { type: 'array', minItems: 1, maxItems: REGISTRY_LIMITS.panels, items: panel },
  },
};

const doc = (id: string, title: string, description: string, required: string[], properties: Record<string, JsonSchema>, extra: JsonSchema = {}): JsonSchema => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `${SCHEMA_BASE}${id}`,
  title,
  description,
  type: 'object',
  required: ['version', ...required],
  additionalProperties: false,
  properties: { $schema: { type: 'string' }, version, ...properties },
  ...extra,
});

export const metricsFileSchema = doc(
  'metrics.schema.json',
  'Dossier metric registry file',
  'Metrics and signal kinds a host pushes (`dossier metrics define --site <id> --file <path>`). Either part may be left out; a left-out part is not changed. See docs/metrics.md.',
  [],
  { metrics: registry, signal_kinds: signalKinds },
  { anyOf: [{ required: ['metrics'] }, { required: ['signal_kinds'] }] },
);

export const signalKindsFileSchema = doc(
  'signal-kinds.schema.json',
  'Dossier signal kinds file',
  'Signal kinds (`dossier signals define --site <id> --file <path>`). See docs/metrics.md.',
  [],
  { signal_kinds: signalKinds },
);

export const boardsFileSchema = doc(
  'boards.schema.json',
  'Dossier boards file',
  'Dashboard boards (`dossier boards set --site <id> --file <path>`). Panels are also checked against the site registry: metric registered, `by` one of its dims, no `sum` for gauges. See docs/metrics.md.',
  [],
  { boards: { type: 'array', maxItems: REGISTRY_LIMITS.boards, items: board } },
);

/** The parsers' verdict as schema errors: `path` from the message (`metrics.x.unit: must be ...`). */
function parserErrors(run: () => unknown): SchemaError[] {
  try {
    run();
    return [];
  } catch (err) {
    if (!(err instanceof MetricConfigError)) throw err;
    const m = /^([^:\s]+): (.*)$/s.exec(err.message);
    const segs = m ? m[1]!.replace(/\[(\d+)\]/g, '.$1').split('.') : [];
    // Parser paths start with the document's name ("file", "boards"); the pointer is into the file.
    if (segs[0] === 'file' || (segs[0] === 'boards' && segs.length > 1)) segs.shift();
    const path = segs.length ? `/${segs.join('/')}` : '';
    return [{ path, message: m ? m[2]! : err.message }];
  }
}

export const checkMetricsFile = (doc: unknown) => parserErrors(() => parseMetricsFile(doc));
export const checkSignalKindsFile = (doc: unknown) => parserErrors(() => parseSignalKindsFile(doc));
/** Boards, checked against a registry and kinds when given (as `dossier boards set` does with the site's). */
export const checkBoardsFile = (doc: unknown, metrics?: MetricRegistry, kinds?: SignalKinds) => parserErrors(() => parseBoardsDoc(doc, 'write', metrics, kinds));

/** Stored site settings (`metrics`, `signal_kinds`, `boards`): the documents the CLI writes. */
export const metricsSettingSchema: JsonSchema = {
  type: 'object',
  required: ['version'],
  additionalProperties: false,
  properties: { $schema: { type: 'string' }, version, metrics: registry },
  description: 'Metrics module: the metric registry (written by `dossier metrics define`; docs/metrics.md). Unset = module off.',
};
export const signalKindsSettingSchema: JsonSchema = {
  type: 'object',
  required: ['version'],
  additionalProperties: false,
  properties: { $schema: { type: 'string' }, version, kinds: signalKinds },
  description: 'Metrics module: signal kinds (written by `dossier signals define`).',
};
export const boardsSettingSchema: JsonSchema = {
  type: 'object',
  required: ['version'],
  additionalProperties: false,
  properties: { $schema: { type: 'string' }, version, boards: { type: 'array', maxItems: REGISTRY_LIMITS.boards, items: board } },
  description: 'Metrics module: dashboard boards (written by `dossier boards set`).',
};
