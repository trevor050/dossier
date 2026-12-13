import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { metricPointsSchema, signalsSchema } from '../src/schemas/metric-requests.js';
import { boardsFileSchema, checkBoardsFile, checkMetricsFile, checkSignalKindsFile, metricsFileSchema, signalKindsFileSchema } from '../src/schemas/metrics.js';
import { checkSetting } from '../src/schemas/site-settings.js';
import { validate, type JsonSchema } from '../src/schemas/validator.js';
import { parseMetricPoints, parseSignals } from '../src/server/metrics/ingest.js';
import { parseMetricsFile, type MetricRegistry } from '../src/server/metrics/registry.js';

/**
 * The metrics module's documents are validated by their parsers (server, `dossier metrics|boards`,
 * `dossier validate`); the published JSON Schemas describe the same structure for editors and
 * agents. These tables hold both to the same verdict, and list the cross-reference rules only the
 * parsers can check.
 */

const schemaOk = (schema: JsonSchema, doc: unknown) => validate(schema, doc).length === 0;
const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')) as unknown;
const EXAMPLES = readdirSync(new URL('../examples/metrics/', import.meta.url)).map((d) => `examples/metrics/${d}`);

describe('examples/metrics', () => {
  for (const dir of EXAMPLES) {
    it(`${dir} passes the schemas and the parsers`, () => {
      const metrics = read(`${dir}/metrics.json`);
      expect(validate(metricsFileSchema, metrics)).toEqual([]);
      expect(checkMetricsFile(metrics)).toEqual([]);
      const parsed = parseMetricsFile(metrics);
      const boards = read(`${dir}/boards.json`);
      expect(validate(boardsFileSchema, boards)).toEqual([]);
      expect(checkBoardsFile(boards, parsed.metrics ?? {}, parsed.signal_kinds ?? {})).toEqual([]);
    });
  }
});

const M = (metrics: unknown, extra: Record<string, unknown> = {}) => ({ version: 1, metrics, ...extra });
const B = (panels: unknown[], extra: Record<string, unknown> = {}) => ({ version: 1, boards: [{ id: 'main', label: 'Main', panels, ...extra }] });
const REGISTRY: MetricRegistry = parseMetricsFile(
  M({ signups: { dims: { plan: { values: ['free', 'team'] } } }, active: { kind: 'gauge' } }, { signal_kinds: { deploy: {} } }),
).metrics!;

/** [label, schema, document, both accept?] — the schema and the parser must agree. */
const STRUCTURAL: Array<[string, 'metrics' | 'boards' | 'kinds', unknown, boolean]> = [
  ['minimal metric', 'metrics', M({ signups: {} }), true],
  ['only signal kinds', 'metrics', { version: 1, signal_kinds: { deploy: { label: 'Deploy' } } }, true],
  ['$schema accepted', 'metrics', { $schema: '../schemas/metrics.schema.json', ...M({ a: {} }) }, true],
  ['typo in a metric field', 'metrics', M({ signups: { unti: 'count' } }), false],
  ['unknown unit', 'metrics', M({ signups: { unit: 'apples' } }), false],
  ['unknown grain', 'metrics', M({ signups: { grain: 'week' } }), false],
  ['capitalized metric name', 'metrics', M({ Signups: {} }), false],
  ['negative k', 'metrics', M({ signups: { k: -1 } }), false],
  ['fractional k', 'metrics', M({ signups: { k: 1.5 } }), false],
  ['five dimensions', 'metrics', M({ s: { dims: { a: {}, b: {}, c: {}, d: {}, e: {} } } }), false],
  ['dimension value with spaces', 'metrics', M({ s: { dims: { plan: { values: ['Free plan'] } } } }), false],
  ['k > 0 with an open dimension', 'metrics', M({ s: { k: 5, dims: { plan: {} } } }), false],
  ['k > 0 with closed dimensions', 'metrics', M({ s: { k: 5, dims: { plan: { values: ['a'] } } } }), true],
  ['label over 80 characters', 'metrics', M({ s: { label: 'x'.repeat(81) } }), false],
  ['unknown time zone', 'metrics', M({ s: { timezone: 'Mars/Base' } }), false],
  ['missing version', 'metrics', { metrics: { s: {} } }, false],
  ['newer version', 'metrics', { version: 2, metrics: { s: {} } }, false],
  ['neither part', 'metrics', { version: 1 }, false],
  ['number field with values', 'metrics', { version: 1, signal_kinds: { sync: { title: 'Sync {n}', fields: { n: { type: 'number', values: ['a'] } } } } }, false],
  ['text field without values', 'metrics', { version: 1, signal_kinds: { sync: { title: 'Sync {r}', fields: { r: {} } } } }, false],
  ['fields without a title', 'metrics', { version: 1, signal_kinds: { sync: { fields: { r: { values: ['eu'] } } } } }, false],
  ['template kind', 'metrics', { version: 1, signal_kinds: { sync: { title: 'Sync failed in {r}', fields: { r: { values: ['eu', 'us'] } } } } }, true],
  ['kinds file', 'kinds', { version: 1, signal_kinds: { deploy: {} } }, true],
  ['kinds file typo', 'kinds', { version: 1, signal_kinds: { deploy: { lable: 'x' } } }, false],
  ['board', 'boards', B([{ type: 'line', metric: 'signups' }]), true],
  ['board without panels', 'boards', B([]), false],
  ['unknown panel type', 'boards', B([{ type: 'pie', metric: 'signups' }]), false],
  ['stacked without by', 'boards', B([{ type: 'stacked', metric: 'signups' }]), false],
  ['bar with by', 'boards', B([{ type: 'bar', metric: 'signups', by: 'plan' }]), false],
  ['metric panel without metric', 'boards', B([{ type: 'stat' }]), false],
  ['analytics panel', 'boards', B([{ type: 'analytics', query: 'analytics.pulse', block: 'pages' }]), true],
  ['unknown analytics query', 'boards', B([{ type: 'analytics', query: 'overview' }]), false],
  ['analytics without query', 'boards', B([{ type: 'analytics' }]), false],
  ['metric on a signals panel', 'boards', B([{ type: 'signals', metric: 'signups' }]), false],
  ['span 4', 'boards', B([{ type: 'stat', metric: 'signups', span: 4 }]), false],
  ['thresholds without levels', 'boards', B([{ type: 'stat', metric: 'signups', thresholds: { direction: 'above' } }]), false],
  ['board id with spaces', 'boards', { version: 1, boards: [{ id: 'Main board', label: 'M', panels: [{ type: 'stat', metric: 'signups' }] }] }, false],
  ['no boards (clears them)', 'boards', { version: 1 }, true],
  ['thirteen boards', 'boards', { version: 1, boards: Array.from({ length: 13 }, (_, i) => ({ id: `b${i}`, label: 'B', panels: [{ type: 'stat', metric: 'signups' }] })) }, false],
];

describe('metric document schemas agree with the parsers', () => {
  const schemaFor = { metrics: metricsFileSchema, boards: boardsFileSchema, kinds: signalKindsFileSchema };
  const parserFor = { metrics: checkMetricsFile, boards: (d: unknown) => checkBoardsFile(d), kinds: checkSignalKindsFile };
  for (const [label, kind, doc, valid] of STRUCTURAL) {
    it(`${valid ? 'accept' : 'refuse'}: ${label}`, () => {
      expect(schemaOk(schemaFor[kind], doc), 'schema').toBe(valid);
      expect(parserFor[kind](doc).length === 0, 'parser').toBe(valid);
    });
  }

  it('the parsers alone check cross-references (schema-valid, refused on write)', () => {
    const crossRef: Array<[string, unknown, () => unknown[]]> = [
      ['placeholder that is not a field', { version: 1, signal_kinds: { s: { title: 'In {x}', fields: { r: { values: ['eu'] } } } } }, () => []],
      ['label for an unlisted value', M({ s: { dims: { plan: { values: ['a'], labels: { b: 'B' } } } } }), () => []],
    ];
    for (const [label, doc] of crossRef) {
      expect(schemaOk(metricsFileSchema, doc), label).toBe(true);
      expect(checkMetricsFile(doc).length, label).toBeGreaterThan(0);
    }
    const panels: Array<[string, unknown]> = [
      ['metric not registered', { type: 'line', metric: 'nope' }],
      ['by is not a dimension', { type: 'stacked', metric: 'signups', by: 'region' }],
      ['sum over a gauge', { type: 'stat', metric: 'active', agg: 'sum' }],
      ['critical below warn', { type: 'stat', metric: 'signups', thresholds: { warn: 10, critical: 5 } }],
      ['unregistered signal kind', { type: 'signals', kinds: ['outage'] }],
      ['block of another query', { type: 'analytics', query: 'analytics.funnels', block: 'pages' }],
    ];
    for (const [label, panel] of panels) {
      expect(schemaOk(boardsFileSchema, B([panel])), label).toBe(true);
      expect(checkBoardsFile(B([panel]), REGISTRY, { deploy: { label: 'Deploy' } }).length, label).toBeGreaterThan(0);
    }
  });

  it('errors point into the file', () => {
    expect(checkMetricsFile(M({ signups: { unti: 'count' } }))).toEqual([
      { path: '/metrics/signups/unti', message: expect.stringMatching(/unknown field \(did you mean "unit"\?\)/) },
    ]);
    expect(checkBoardsFile(B([{ type: 'stacked', metric: 'signups', by: 'region' }]), REGISTRY)[0]!.path).toBe('/boards/0/panels/0/by');
    expect(checkMetricsFile({ metrics: {} })[0]!.path).toBe('/version');
  });

  it('the stored settings use the same parsers: strict on write, lenient on read', () => {
    expect(checkSetting('metrics', M({ s: {} }), 'write').ok).toBe(true);
    expect(checkSetting('metrics', M({ s: { unti: 'x' } }), 'write').ok).toBe(false);
    // A document from a newer Dossier is refused on write and kept (extras included) on read.
    expect(checkSetting('boards', { version: 2, boards: [] }, 'write').ok).toBe(false);
    expect(checkSetting('boards', { version: 2, boards: [], later: true }, 'read')).toEqual({ ok: true, value: { version: 2, boards: [], later: true } });
    expect(checkSetting('signal_kinds', { version: 1, kinds: { deploy: {} } }, 'write')).toEqual({ ok: true, value: { version: 1, kinds: { deploy: { label: 'deploy' } } } });
  });
});

describe('ingest request schemas agree with the collector', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const at = '2026-12-01T00:00:00Z';
  const points: Array<[string, unknown, boolean]> = [
    ['set', { points: [{ metric: 'signups', at, value: 3, dims: { plan: 'free' } }] }, true],
    ['decimal string', { mode: 'add', source: 'billing', points: [{ metric: 'active', at, value: '12.50' }] }, true],
    ['empty', { points: [] }, false],
    ['bad mode', { mode: 'replace', points: [{ metric: 'active', at, value: 1 }] }, false],
    ['bad source', { source: 'Billing Service', points: [{ metric: 'active', at, value: 1 }] }, false],
    ['missing at', { points: [{ metric: 'active', value: 1 }] }, false],
    ['value too large', { points: [{ metric: 'active', at, value: 2e15 }] }, false],
    ['seven decimals', { points: [{ metric: 'active', at, value: '1.0000001' }] }, false],
    ['negative contributors', { points: [{ metric: 'active', at, value: 1, contributors: -1 }] }, false],
  ];
  for (const [label, body, valid] of points) {
    it(`metrics ${valid ? 'accept' : 'refuse'}: ${label}`, () => {
      expect(schemaOk(metricPointsSchema, body), 'schema').toBe(valid);
      expect(parseMetricPoints(body, REGISTRY, () => 'UTC', now).ok, 'collector').toBe(valid);
    });
  }
  const signals: Array<[string, unknown, boolean]> = [
    ['marker', { kind: 'deploy', title: 'Deployed', at }, true],
    ['list', { signals: [{ kind: 'deploy', title: 'A' }, { kind: 'deploy', title: 'B', severity: 'warn' }] }, true],
    ['condition', { kind: 'deploy', title: 'Down', key: 'api', state: 'open' }, true],
    ['resolve without title', { kind: 'deploy', key: 'api', state: 'resolved' }, true],
    ['state without key', { kind: 'deploy', title: 'Down', state: 'open' }, false],
    ['bad severity', { kind: 'deploy', title: 'x', severity: 'fatal' }, false],
    ['bad link', { kind: 'deploy', title: 'x', link: 'javascript:alert(1)' }, false],
    ['zero count', { kind: 'deploy', title: 'x', count: 0 }, false],
    ['empty list', { signals: [] }, false],
  ];
  for (const [label, body, valid] of signals) {
    it(`signals ${valid ? 'accept' : 'refuse'}: ${label}`, () => {
      expect(schemaOk(signalsSchema, body), 'schema').toBe(valid);
      expect(parseSignals(body, { deploy: { label: 'Deploy' } }, { now }).ok, 'collector').toBe(valid);
    });
  }
});
