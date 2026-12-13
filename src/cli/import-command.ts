import { openDb } from './common.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { databaseUrl } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { invalidateOutreach } from '../server/outreach/model.js';
import { getSite, moduleOffMessage } from '../server/sites.js';
import { importBeaconLog, type ImportState } from '../import/beacon-log.js';

const HELP = `Usage: dossier import beacon-log <visits.jsonl> [--inbox <inbox.jsonl>] --site <id> [--state <file>] [--full]
                                   [--team-host <host,...>]

Imports the JSONL archive of a homegrown beacon pipeline: every [visit] line
(views, leaves, clicks, sections, vitals, chat, scans, scanner lookups, contacts) and every
[inbox] line (forms, chat messages). Safe to re-run and to run on a schedule: lines are keyed
by their exact text, and only sessions with new lines are rebuilt.

  --site <id>        Target site (must exist: dossier site add <id> --hosts ...).
  --inbox <file>     Also import inbox.jsonl (messages are de-duplicated by their id).
  --state <file>     Where the read offsets are kept between runs (default: <visits.jsonl>.dossier.json).
                     Without it every run re-reads from the start (still idempotent, just slower).
  --full             Ignore the saved offsets and rebuild every session.
  --team-host <h>    Hosts only the team can open (default: the site's staff_hosts setting). A
                     network that opened one on a UTC day is a team network that day.

Needs DATABASE_URL.`;

function opt(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v === undefined || v.startsWith('--') ? undefined : v;
}

/** Source names: `beacon-log`, plus the earlier name of the same format (kept so existing schedules keep working). */
const SOURCES = new Set(['beacon-log', 'aentech']);

export async function importCommand(argv: string[]): Promise<void> {
  const [source, visitsPath] = argv;
  const known = source !== undefined && SOURCES.has(source);
  if (!known || !visitsPath || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    if (!known && source !== undefined && source !== '--help' && source !== '-h') process.exitCode = 1;
    return;
  }
  const siteId = opt(argv, 'site');
  if (!siteId) throw new Error('--site is required');
  const inboxPath = opt(argv, 'inbox');
  const statePath = opt(argv, 'state') ?? `${visitsPath}.dossier.json`;
  const teamHosts = opt(argv, 'team-host')?.split(',').map((h) => h.trim()).filter(Boolean);
  const url = databaseUrl();
  if (!url) throw new Error('DATABASE_URL is not set');

  const db = await openDb(url);
  try {
    await assertSchemaReady(db);
    const site = await getSite(db, siteId);
    if (!site) throw new Error(`unknown site "${siteId}" (dossier site add ${siteId} --hosts ...)`);
    const inboxOff = inboxPath ? moduleOffMessage(site, 'inbox') : null;
    if (inboxOff) throw new Error(inboxOff);
    let prev: ImportState | null = null;
    if (existsSync(statePath)) {
      try {
        prev = JSON.parse(readFileSync(statePath, 'utf8')) as ImportState;
      } catch {
        prev = null;
      }
    }
    const visits = readFileSync(visitsPath, 'utf8');
    const inbox = inboxPath ? (existsSync(inboxPath) ? readFileSync(inboxPath, 'utf8') : '') : null;
    const started = Date.now();
    const { state, stats } = await importBeaconLog(db, site, { visits, inbox }, prev, {
      full: argv.includes('--full'),
      teamHosts,
      log: (m) => console.error(m),
    });
    invalidateOutreach(db, site.id);
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, statePath);
    console.log(JSON.stringify({ site: site.id, ...stats, ms: Date.now() - started }));
  } finally {
    await db.close();
  }
}
