import { readFile } from 'node:fs/promises';
import { databaseUrl, type Db } from '../server/db.js';
import { openDb } from './common.js';
import { assertSchemaReady } from '../server/migrations.js';
import { getSite, metricsAllowed, moduleOffMessage } from '../server/sites.js';
import { defineMetrics, defineSignalKinds, deleteMetricPoints, deleteSignals, setBoards } from '../server/metrics/config.js';
import { DOC_VERSION, MetricConfigError } from '../server/metrics/registry.js';

const HELP = `Metrics module: aggregate numbers and signals your backend pushes, laid out as boards (docs/metrics.md).

  dossier metrics define --site S --file metrics.json [--dry-run]   Set the metric registry (and signal_kinds if the file has them)
  dossier metrics show --site S                                     Print the registry, signal kinds and boards
  dossier metrics delete <metric> --site S [--before <ISO date>]    Delete stored points of one metric
  dossier signals define --site S --file kinds.json [--dry-run]     Set the signal kinds
  dossier signals delete --site S [--kind <kind>] [--before <ISO>]  Delete stored signals
  dossier boards set --site S --file boards.json [--dry-run]        Set the boards (checked against the registry)
  dossier boards clear --site S                                     Remove every board

The site may also be given as the first argument after the action. Files are JSON documents with
"version": 1, validated strictly (unknown fields are refused). A site without a registry, signal
kinds or boards has the module off.`;

async function readJsonFile(path: string | undefined): Promise<unknown> {
  if (!path) throw new MetricConfigError('--file <path.json> is required');
  const text = await readFile(path, 'utf8');
  if (text.length > 1024 * 1024) throw new MetricConfigError('file is larger than 1 MiB');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new MetricConfigError(`${path} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
}

const VALUED = new Set(['--site', '--file', '--before', '--kind']);
const SWITCHES = new Set(['--dry-run', '--help']);
/** The flags each command accepts (beyond --help). Anything else is refused before the database opens. */
const ACCEPTS: Record<string, readonly string[]> = {
  'metrics define': ['--site', '--file', '--dry-run'],
  'metrics show': ['--site'],
  'metrics delete': ['--site', '--before'],
  'signals define': ['--site', '--file', '--dry-run'],
  'signals delete': ['--site', '--kind', '--before'],
  'boards set': ['--site', '--file', '--dry-run'],
  'boards clear': ['--site'],
};

/**
 * `dossier metrics|signals|boards ...`. Arguments are checked before the database is opened:
 * `--flag value` and `--flag=value` are both accepted; a flag without its value, an unknown flag,
 * a flag the command does not take, or a stray argument is an error, never ignored (a delete must
 * not broaden). `deps.db` (tests) replaces the connection from DATABASE_URL and is not closed.
 */
export async function metricsCommand(group: 'metrics' | 'signals' | 'boards', rawArgs: string[], deps: { db?: Db } = {}): Promise<void> {
  const args: string[] = [];
  for (const a of rawArgs) {
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq < 0) {
      args.push(a);
      continue;
    }
    const name = a.slice(0, eq);
    if (!VALUED.has(name)) throw new MetricConfigError(SWITCHES.has(name) ? `${name} takes no value` : `unknown flag ${name}`);
    args.push(name, a.slice(eq + 1));
  }
  for (const [i, a] of args.entries()) {
    if (!a.startsWith('--')) continue;
    if (!VALUED.has(a) && !SWITCHES.has(a)) throw new MetricConfigError(`unknown flag ${a}`);
    if (!VALUED.has(a)) continue;
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--') || !v.trim()) throw new MetricConfigError(`${a} needs a value`);
  }
  const opt = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? undefined : args[i + 1];
  };
  const valued = VALUED;
  const positional = args.filter((a, i) => !a.startsWith('--') && !valued.has(args[i - 1] ?? ''));
  const action = positional[0];
  const siteFlag = opt('site');
  const siteId = siteFlag ?? positional[1];
  const extra = siteFlag ? positional[1] : positional[2];
  if (!action || !siteId || args.includes('--help') || action === 'help') {
    console.log(HELP);
    return;
  }
  const accepts = ACCEPTS[`${group} ${action}`];
  if (accepts) {
    for (const a of args) {
      if (a.startsWith('--') && !accepts.includes(a)) throw new MetricConfigError(`${group} ${action} does not take ${a}`);
    }
    const expected = (group === 'metrics' && action === 'delete' ? 2 : 1) + (siteFlag ? 0 : 1);
    if (positional.length > expected) throw new MetricConfigError(`unexpected argument "${positional[expected]}"`);
  }
  const dryRun = args.includes('--dry-run');
  const before = opt('before');
  const beforeDate = before ? new Date(before) : undefined;
  if (beforeDate && !Number.isFinite(beforeDate.getTime())) throw new MetricConfigError('--before must be an ISO date');
  let db = deps.db;
  if (!db) {
    const url = databaseUrl();
    if (!url) throw new Error('DATABASE_URL is required');
    db = await openDb(url);
  }
  try {
    await assertSchemaReady(db);
    const report = (r: { warnings?: string[] } & Record<string, unknown>) => {
      for (const w of r.warnings ?? []) console.warn(`warning: ${w}`);
      const { warnings: _w, ...rest } = r;
      console.log(`${dryRun ? 'Valid (not saved): ' : ''}${JSON.stringify(rest)}`);
    };
    if ((action === 'define' || action === 'set') && ['metrics', 'signals', 'boards'].includes(group)) {
      // Defining needs the module switched on (preset or modules); show, delete and clear still work.
      const site = await getSite(db, siteId);
      if (site && !metricsAllowed(site)) throw new MetricConfigError(moduleOffMessage(site, 'metrics')!);
    }
    if (group === 'metrics' && action === 'define') return report(await defineMetrics(db, siteId, await readJsonFile(opt('file')), { dryRun }));
    if (group === 'signals' && action === 'define') return report(await defineSignalKinds(db, siteId, await readJsonFile(opt('file')), { dryRun }));
    if (group === 'boards' && action === 'set') return report(await setBoards(db, siteId, await readJsonFile(opt('file')), { dryRun }));
    if (group === 'boards' && action === 'clear') return report(await setBoards(db, siteId, { version: DOC_VERSION, boards: [] }));
    if (group === 'metrics' && action === 'show') {
      const site = await getSite(db, siteId);
      if (!site) throw new MetricConfigError(`no site "${siteId}"`);
      const s = site.settings;
      console.log(JSON.stringify({ metrics: s.metrics ?? {}, signal_kinds: s.signal_kinds ?? {}, boards: s.boards ?? [] }, null, 2));
      return;
    }
    if (group === 'metrics' && action === 'delete') {
      if (!extra) throw new MetricConfigError('name the metric to delete');
      console.log(JSON.stringify({ deleted: await deleteMetricPoints(db, siteId, extra, beforeDate) }));
      return;
    }
    if (group === 'signals' && action === 'delete') {
      console.log(JSON.stringify({ deleted: await deleteSignals(db, siteId, { kind: opt('kind'), before: beforeDate }) }));
      return;
    }
    console.log(HELP);
  } catch (err) {
    if (err instanceof MetricConfigError) {
      console.error(`error: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  } finally {
    if (!deps.db) await db.close();
  }
}
