import { KEY_RE, METRIC_LIMITS } from '../server/metrics/ingest.js';
import { NAME_RE, SEVERITIES, VALUE_RE } from '../server/metrics/registry.js';
import { SCHEMA_BASE, re } from './metrics.js';
import type { JsonSchema } from './validator.js';

/**
 * Request bodies of the metrics module's ingest (`?kind=metrics`, `?kind=signals`), published for
 * host code. The collector's parsers (`server/metrics/ingest.ts`) stay the authority: they also
 * check each point against the site's registry (metric registered, every dimension named).
 */

const at: JsonSchema = { type: ['string', 'number'], description: `ISO 8601 time (or epoch ms) within the last ${METRIC_LIMITS.maxAgeDays} days.` };

export const metricPointsSchema: JsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `${SCHEMA_BASE}metric-points.schema.json`,
  title: 'Dossier metric points request',
  description: 'Body of `POST <collector>?kind=metrics` (header `Authorization: Bearer <server key>` or `X-Dossier-Key`; mode `add` also needs `Idempotency-Key`). See docs/metrics.md.',
  type: 'object',
  required: ['points'],
  properties: {
    mode: { enum: ['set', 'add'], default: 'set' },
    source: { type: 'string', pattern: re(VALUE_RE), default: 'default', description: 'Producer name; `set` replaces only this source\'s partial.' },
    points: {
      type: 'array',
      minItems: 1,
      maxItems: METRIC_LIMITS.points,
      items: {
        type: 'object',
        required: ['metric', 'at', 'value'],
        properties: {
          metric: { type: 'string', pattern: re(NAME_RE) },
          at,
          value: {
            anyOf: [{ type: 'number', minimum: -1e15, maximum: 1e15 }, { type: 'string', pattern: '^\\s*-?\\d{1,16}(\\.\\d{1,6})?\\s*$' }],
            description: 'A number, or a decimal string (up to 6 decimal places) for exact values.',
          },
          dims: { type: 'object', additionalProperties: { type: 'string', pattern: re(VALUE_RE) }, description: 'A value for every dimension of the metric.' },
          contributors: { type: 'integer', minimum: 0, maximum: METRIC_LIMITS.maxContributors, description: 'Distinct people or things behind the value (required when the metric has k > 0).' },
        },
      },
    },
  },
};

const signal: JsonSchema = {
  type: 'object',
  required: ['kind'],
  properties: {
    at,
    kind: { type: 'string', pattern: re(NAME_RE), description: 'A registered signal kind.' },
    severity: { enum: [...SEVERITIES], default: 'info' },
    title: { type: 'string', maxLength: 120, description: 'Free-text title (kinds without a template). Required unless the signal resolves a condition.' },
    fields: {
      type: 'object',
      additionalProperties: { type: ['string', 'number'] },
      description: 'Values for the kind\'s title template (kinds with a template take fields, never a title).',
    },
    count: { type: 'integer', minimum: 1, maximum: 1e9 },
    link: { type: 'string', maxLength: 500, pattern: '^https?://[^\\s"\'<>]+$' },
    key: { type: 'string', pattern: re(KEY_RE), description: 'Identity of a condition (or of a replaceable marker).' },
    state: { enum: ['open', 'resolved'], description: 'Makes the signal a condition; needs `key`.' },
  },
  allOf: [
    { if: { required: ['state'] }, then: { required: ['key'] } },
    { not: { required: ['title', 'fields'] } },
  ],
};

export const signalsSchema: JsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `${SCHEMA_BASE}signals.schema.json`,
  title: 'Dossier signals request',
  description: 'Body of `POST <collector>?kind=signals` (header `Authorization: Bearer <server key>` or `X-Dossier-Key`): one signal, or `{"signals": [...]}`. See docs/metrics.md.',
  oneOf: [
    { type: 'object', required: ['signals'], properties: { signals: { type: 'array', minItems: 1, maxItems: METRIC_LIMITS.signals, items: signal } } },
    { ...signal, not: { required: ['signals'] } },
  ],
};
