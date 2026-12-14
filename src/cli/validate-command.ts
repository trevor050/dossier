import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkBoardsFile, checkMetricsFile, checkSignalKindsFile, checkSiteConfig, formatErrors, publishedSchemas, type SchemaError } from '../schemas/index.js';
import { parseMetricsFile, type MetricRegistry, type SignalKinds } from '../server/metrics/registry.js';
import { getSettings, updateSettings, DEFAULT_SETTINGS, RETENTION_BOUNDS, type Settings } from '../server/retention.js';
import { CliError, EXIT, emit, parseArgs, readJsonFile } from './common.js';
import { withSchemaDb } from './site-agent.js';

/**
 * Offline config validation (`dossier validate`), the published schemas (`dossier schema`) and
 * instance retention (`dossier retention`).
 */

type Context = { file: string; registry?: string };
type Verdict = { ok: boolean; errors: SchemaError[]; notes?: string[] };
type Kind = { name: string; schema: string; check: (doc: unknown, ctx: Context) => Verdict; detect: (doc: Record<string, unknown>) => boolean };

const verdict = (errors: SchemaError[], notes?: string[]): Verdict => ({ ok: !errors.length, errors, ...(notes?.length ? { notes } : {}) });

/**
 * Boards are checked against a metrics file, as `dossier boards set` checks them against the site's
 * registry: `--registry <file>`, else `metrics.json` next to the boards file.
 */
function checkBoards(doc: unknown, ctx: Context): Verdict {
  const sibling = join(dirname(ctx.file), 'metrics.json');
  const path = ctx.registry ?? (existsSync(sibling) ? sibling : undefined);
  if (!path) return verdict(checkBoardsFile(doc), ['no metrics file found: panels were not checked against a registry (pass --registry <metrics.json>)']);
  const { value } = readJsonFile(path, VALIDATE_USAGE);
  let metrics: MetricRegistry | undefined;
  let kinds: SignalKinds | undefined;
  try {
    const parsed = parseMetricsFile(value);
    metrics = parsed.metrics;
    kinds = parsed.signal_kinds;
  } catch (err) {
    return verdict([{ path: '', message: `registry ${path} is invalid (${err instanceof Error ? err.message : err}); validate it first` }]);
  }
  return verdict(checkBoardsFile(doc, metrics ?? {}, kinds ?? {}), [`checked against ${path}`]);
}

/** Config file kinds `dossier validate` knows. */
export const CONFIG_KINDS: Kind[] = [
  { name: 'site', schema: 'site-config.schema.json', check: (d) => checkSiteConfig(d), detect: (d) => 'site' in d && !('metrics' in d) && !('boards' in d) },
  { name: 'metrics', schema: 'metrics.schema.json', check: (d) => verdict(checkMetricsFile(d)), detect: (d) => 'metrics' in d || ('signal_kinds' in d && !('site' in d)) },
  { name: 'signal-kinds', schema: 'signal-kinds.schema.json', check: (d) => verdict(checkSignalKindsFile(d)), detect: () => false },
  { name: 'boards', schema: 'boards.schema.json', check: checkBoards, detect: (d) => 'boards' in d },
];

const VALIDATE_USAGE = `Usage: dossier validate <file.json> [more files] [--kind <${CONFIG_KINDS.map((k) => k.name).join('|')}>] [--registry <metrics.json>] [--json]

Checks config files offline (no database, no server) with the same rules the server applies on
write. The kind is read from the file's "$schema" or its fields; --kind forces it. Boards are
checked against --registry, else a metrics.json in the same folder.
Exit code 0 when every file is valid, 2 when one is not.`;

function kindOf(doc: unknown, forced: string | undefined): Kind {
  if (forced) {
    const k = CONFIG_KINDS.find((c) => c.name === forced);
    if (!k) throw new CliError(`unknown kind "${forced}"`, 'usage', EXIT.usage, `One of: ${CONFIG_KINDS.map((c) => c.name).join(', ')}`);
    return k;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new CliError('a config file must be a JSON object', 'invalid_config', EXIT.usage, 'Every Dossier config file is an object with "version": 1.');
  }
  const d = doc as Record<string, unknown>;
  const bySchema = typeof d.$schema === 'string' ? CONFIG_KINDS.find((k) => (d.$schema as string).endsWith(k.schema)) : undefined;
  const k = bySchema ?? CONFIG_KINDS.find((c) => c.detect(d));
  if (!k) throw new CliError('cannot tell what kind of config file this is', 'usage', EXIT.usage, `Add "$schema" or pass --kind (${CONFIG_KINDS.map((c) => c.name).join(', ')}).`);
  return k;
}

export async function validateCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { strings: ['kind', 'registry'] }, VALIDATE_USAGE);
  if (args.bool('help') || !args.positional.length) {
    if (!args.positional.length && !args.bool('help')) throw new CliError('no file given', 'usage', EXIT.usage, VALIDATE_USAGE);
    console.log(VALIDATE_USAGE);
    return EXIT.ok;
  }
  const files = args.positional.map((file) => {
    const { path, value } = readJsonFile(file, VALIDATE_USAGE);
    const kind = kindOf(value, args.str('kind'));
    const r = kind.check(value, { file: path, registry: args.str('registry') });
    return { file: path, kind: kind.name, valid: r.ok, errors: r.errors, ...(r.notes ? { notes: r.notes } : {}) };
  });
  const bad = files.filter((f) => !f.valid);
  if (args.json) console.log(JSON.stringify({ ok: !bad.length, files }, null, 2));
  else {
    for (const f of files) {
      console.log(f.valid ? `ok    ${f.file} (${f.kind})` : `FAIL  ${f.file} (${f.kind})\n${formatErrors(f.errors, '        ')}`);
      for (const n of f.notes ?? []) console.log(`      note: ${n}`);
    }
  }
  return bad.length ? EXIT.usage : EXIT.ok;
}

const SCHEMA_USAGE = `Usage: dossier schema [name] [--json]

Without a name: the list of published JSON Schemas. With one (e.g. site-config, metrics, metric-points):
the schema itself. The same files ship in the package under schemas/.`;

export async function schemaCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, SCHEMA_USAGE);
  if (args.bool('help')) {
    console.log(SCHEMA_USAGE);
    return EXIT.ok;
  }
  const all = publishedSchemas();
  const [name] = args.positional;
  if (!name) {
    const names = Object.keys(all).map((n) => n.replace(/\.schema\.json$/, ''));
    emit(args, { schemas: names.map((n) => ({ name: n, file: `schemas/${n}.schema.json` })) }, () => names.join('\n'));
    return EXIT.ok;
  }
  const file = `${name.replace(/\.schema\.json$/, '')}.schema.json`;
  const text = all[file];
  if (!text) throw new CliError(`no schema "${name}"`, 'usage', EXIT.usage, `One of: ${Object.keys(all).map((n) => n.replace(/\.schema\.json$/, '')).join(', ')}`);
  process.stdout.write(text);
  return EXIT.ok;
}

const RETENTION_USAGE = `Usage: dossier retention [--human-days N] [--bot-days N] [--replay-days N] [--json]

Data retention for the whole instance (every site), in days:
${(['retention_human_days', 'retention_bot_days', 'retention_replay_days'] as const).map((k) => `  ${k} ${RETENTION_BOUNDS[k].join('-')} (default ${DEFAULT_SETTINGS[k]})`).join('\n')}
Without options: prints the current values. Expired data is deleted by \`dossier serve\` hourly
(DOSSIER_RETENTION_INTERVAL_MIN) or by \`dossier prune\`.`;

const RETENTION_FLAGS: Record<string, keyof Settings> = {
  'human-days': 'retention_human_days',
  'bot-days': 'retention_bot_days',
  'replay-days': 'retention_replay_days',
};

export async function retentionCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { strings: Object.keys(RETENTION_FLAGS) }, RETENTION_USAGE);
  if (args.bool('help')) {
    console.log(RETENTION_USAGE);
    return EXIT.ok;
  }
  const patch: Partial<Record<keyof Settings, number>> = {};
  for (const [flag, key] of Object.entries(RETENTION_FLAGS)) {
    const raw = args.str(flag);
    if (raw === undefined) continue;
    const n = Number(raw);
    const [min, max] = RETENTION_BOUNDS[key];
    if (!Number.isInteger(n) || n < min || n > max) throw new CliError(`--${flag} must be a whole number of days from ${min} to ${max}`, 'usage', EXIT.usage);
    patch[key] = n;
  }
  return withSchemaDb(async (db) => {
    const settings = Object.keys(patch).length ? await updateSettings(db, patch) : await getSettings(db);
    emit(args, { scope: 'instance', changed: Object.keys(patch), retention: settings }, () =>
      `human visits ${settings.retention_human_days} d, bots ${settings.retention_bot_days} d, replay ${settings.retention_replay_days} d (every site)`,
    );
    return EXIT.ok;
  });
}
