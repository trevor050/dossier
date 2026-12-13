#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { buildAsn } from './asn.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getConfig } from '../server/config.js';
import { createPgliteDb, databaseUrl, migrationUrl, type Db } from '../server/db.js';
import { log, setLogFormat } from '../server/log.js';
import { migrate } from '../server/migrations.js';
import { parseTrustProxy } from '../server/node.js';
import { dashboardBase, describeNotice, detectFormat, sendNotice, type Notice } from '../server/notify.js';
import { getSettings, pruneExpired } from '../server/retention.js';
import { startServer, type RunningServer } from '../server/serve.js';
import { linksCommand, presetsCommand, siteCommand } from './admin-commands.js';
import { inboxCommand } from './inbox-command.js';
import { importCommand } from './import-command.js';
import { sampleSite } from '../demo/sample-site.js';
import { DEMO_GOALS, seedDemo } from '../demo/seed.js';
import { seedAnalyticsDemo } from '../demo/analytics-seed.js';
import { outreachCommand } from './outreach.js';
import { deploysCommand } from './deploys-command.js';
import { networksCommand } from './networks-command.js';
import { crmCommand } from './crm-command.js';
import { alertsCommand } from './alerts-command.js';
import { metricsCommand } from './metrics-command.js';
import { seedDemoOutreach } from '../demo/outreach-seed.js';
import { seedMetricsDemo } from '../demo/metrics-seed.js';
import { VERSION } from '../version.js';
import { openDb, runCommand } from './common.js';
import { initCommand } from './init.js';
import { doctorCommand } from './doctor.js';
import { verifyCommand } from './verify.js';
import { retentionCommand, schemaCommand, validateCommand } from './validate-command.js';
import { siteAgentCommand } from './site-agent.js';
import { reportPrivacyUpgrade } from './upgrade-notices.js';

const HELP = `dossier ${VERSION}

Usage: npx dossier <command> [options]

Commands
  init               Scaffold a site config for a preset: --preset personal|business|product|analytics --site <id>
                     (without --preset: add api/collect.ts and api/admin.ts for Vercel)
  doctor             Check the install (database, migrations, auth, sites, keys, CORS/CSP) and say what to fix
  verify             Send a synthetic test visit, check it against the privacy mode, delete it
  validate           Check config files offline: dossier validate dossier/site.json
  schema             Print a published JSON Schema (site-config, site-settings, metrics, boards, ...)
  retention          Show or set data retention (instance-wide)
  enrich build-asn   Build the optional local network organization table
  migrate            Create or upgrade the Postgres tables (needs DATABASE_URL)
  demo               Run the dashboard on fake data, no database needed
  serve              Run collector + dashboard + /health as a Node server (needs DATABASE_URL)
  site               Manage sites: apply | show | add | list | set | key | token  (dossier site --help)
  presets            List presets: modules, settings, dashboard and tracker options (--json)
  links              Manage named links: add | list | rm     (dossier links --help)
  inbox              Form submissions and chats: list | show | rm (dossier inbox --help)
  outreach           Outreach sends: import | list           (dossier outreach --help)
  deploys            Production changes: add | import (dossier deploys --help)
  networks           Hosting/VPN network lists: refresh | status | sources (dossier networks --help)
  crm                CRM sync: sync | push attio              (dossier crm --help)
  alerts             Alert rules: list | preset | set | run | test | log | detect (dossier alerts help)
  metrics            Metric registry: define | show | delete    (dossier metrics --help)
  signals            Signal kinds: define | delete
  boards             Boards of metrics and analytics: set | clear
  import beacon-log  Import a JSONL beacon log and inbox log (dossier import --help)
  prune              Delete data older than your retention settings
  notify-test        Send a sample "link opened" notification to DOSSIER_NOTIFY_URL
  token              Print a random admin token

Options
  --port <n>         Port for demo/serve (default $PORT or 8787)
  --host <addr>      serve: interface to listen on (default all)
  --sample           serve: also serve a sample site at / that sends events
  --migrate          serve: apply pending migrations before listening
  --concurrently     migrate: build indexes with CREATE INDEX CONCURRENTLY and validate
                     constraints outside the transaction (large tables that must keep writing)
  --trust-proxy [h]  serve: take the client IP from header h (e.g. cf-connecting-ip), or from
                     X-Real-IP / X-Forwarded-For without h. Only behind your own proxy.
                     Env: DOSSIER_TRUST_PROXY.
  --dir <path>       init: project directory (default .)
  --force            init: overwrite existing files
  --return           notify-test: send a "came back" notification instead of "opened"

Agent-facing commands (init, doctor, verify, validate, schema, retention, site) take --json:
one JSON object on stdout, exit code 0 ok, 1 failed, 2 invalid input, 3 environment not ready.

Environment is read from the process and from .env / .env.local in the current directory.
DATABASE_URL may be pglite:<dir> for a local embedded database (one process at a time).
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v === undefined || v.startsWith('--') ? undefined : v;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

/** Minimal .env loader: KEY=value lines, existing environment wins. */
function loadEnvFiles() {
  for (const file of ['.env', '.env.local']) {
    const path = resolve(file);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || process.env[m[1]!] !== undefined) continue;
      process.env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

async function requireDb(url = databaseUrl()): Promise<Db> {
  if (!url) {
    console.error('DATABASE_URL is not set. Put it in .env or export it, e.g.\n  DATABASE_URL=postgres://user:pass@host:5432/db npx dossier migrate\nTo try Dossier locally without Postgres: DATABASE_URL=pglite:./.dossier/db');
    process.exit(3);
  }
  return openDb(url);
}

/** Run the server until SIGINT/SIGTERM, then shut down gracefully (a second signal exits at once). */
async function serveUntilSignal(opts: Parameters<typeof startServer>[0], banner: (url: string) => void) {
  let running: RunningServer;
  try {
    running = await startServer(opts);
  } catch (err) {
    log('error', `could not listen on port ${opts.port}: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  banner(running.url);
  let signals = 0;
  const stop = (signal: string) => {
    if (++signals > 1) process.exit(1);
    void running.close(signal).then(() => process.exit(0));
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

/** Help for commands that have no options parser of their own (they must never start work on --help). */
const COMMAND_USAGE: Record<string, string> = {
  serve: `Usage: dossier serve [--port <n>] [--host <addr>] [--migrate [--concurrently]] [--sample] [--trust-proxy [header]]

Runs the collector (/api/collect), dashboard and admin API (/api/admin) and /api/health as a Node
server. Needs DATABASE_URL. With DATABASE_URL=pglite:<dir> the server holds that directory: stop it
before running other dossier commands on the same directory.

  --port <n>         port (default $PORT or 8787)
  --host <addr>      interface to listen on (default all)
  --migrate          apply pending migrations before listening
  --concurrently     with --migrate: build indexes without blocking writes
  --sample           also serve a sample site at / that sends events
  --trust-proxy [h]  take the client IP from header h, or from X-Real-IP / X-Forwarded-For`,
  demo: `Usage: dossier demo [--port <n>]

Runs the dashboard on an in-memory database with fake visitors, a sample site at / and a metrics
demo site (?site=quillmark). Nothing is written to disk.`,
  migrate: `Usage: dossier migrate [--concurrently] [--json]

Creates or upgrades the tables in DATABASE_URL (Postgres, or pglite:<dir> for a local trial).
Safe to re-run. --json prints {"ok":true,"applied":[...]}.`,
  prune: `Usage: dossier prune

Deletes data older than the retention settings once (the server also does this hourly).`,
  token: `Usage: dossier token

Prints a random admin token for DOSSIER_ADMIN_TOKEN.`,
  'notify-test': `Usage: dossier notify-test [--return]

Sends a sample "link opened" (or, with --return, "came back") notification to DOSSIER_NOTIFY_URL.`,
};

async function main() {
  const cmd = process.argv[2];
  if (cmd && COMMAND_USAGE[cmd] && (flag('help') || process.argv.includes('-h'))) {
    console.log(COMMAND_USAGE[cmd]);
    return;
  }
  loadEnvFiles();
  const port = Number(arg('port') ?? process.env.PORT ?? 8787);

  switch (cmd) {
    case 'enrich':
      if (process.argv[3] !== 'build-asn') throw new Error('Usage: dossier enrich build-asn [--out path] [--input tsv] [--strict]');
      await buildAsn(process.argv.slice(4));
      return;
    case 'init':
      await runCommand(process.argv, () => initCommand(process.argv.slice(3)));
      return;
    case 'doctor':
      await runCommand(process.argv, () => doctorCommand(process.argv.slice(3)));
      return;
    case 'verify':
      await runCommand(process.argv, () => verifyCommand(process.argv.slice(3)));
      return;
    case 'validate':
      await runCommand(process.argv, () => validateCommand(process.argv.slice(3)));
      return;
    case 'schema':
      await runCommand(process.argv, () => schemaCommand(process.argv.slice(3)));
      return;
    case 'retention':
      await runCommand(process.argv, () => retentionCommand(process.argv.slice(3)));
      return;
    case 'migrate': {
      const db = await requireDb(migrationUrl());
      const json = flag('json');
      try {
        const applied = await migrate(db, json ? () => {} : (m) => console.log(`  ${m}`), { concurrently: flag('concurrently') });
        if (json) console.log(JSON.stringify({ ok: true, applied }));
        else console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Already up to date.');
        await reportPrivacyUpgrade(db, console.warn);
      } finally {
        await db.close();
      }
      return;
    }
    case 'prune': {
      const db = await requireDb();
      try {
        const result = await pruneExpired(db, await getSettings(db), 10_000, { offModules: true });
        console.log(result);
      } finally {
        await db.close();
      }
      return;
    }
    case 'demo': {
      console.log('Starting demo with an in-memory database and fake visitors…');
      process.env.DOSSIER_GOALS ??= DEMO_GOALS;
      const db = await createPgliteDb();
      await migrate(db);
      await seedDemo(db);
      await seedAnalyticsDemo(db);
      await seedDemoOutreach(db);
      await seedMetricsDemo(db);
      await serveUntilSignal({ db, port, demo: true, sampleHtml: sampleSite({ replay: 1 }), retentionMinutes: 0 }, (base) => {
        console.log(`\n  Dashboard  ${base}/api/admin`);
        console.log(`  Sample     ${base}/   (try ${base}/?to=admissions-office)`);
        console.log(`  Collector  ${base}/api/collect\n`);
      });
      return;
    }
    case 'serve': {
      // Containers and services get one JSON object per line; a terminal gets text.
      if (!process.env.DOSSIER_LOG_FORMAT && !process.stdout.isTTY) setLogFormat('json');
      const trustProxy = parseTrustProxy(
        flag('trust-proxy') ? (arg('trust-proxy') ?? true) : (process.env.DOSSIER_TRUST_PROXY ?? false),
      );
      if (flag('migrate')) {
        const mdb = await requireDb(migrationUrl());
        try {
          const applied = await migrate(mdb, (m) => log('info', `migration ${m}`), { concurrently: flag('concurrently') });
          log('info', applied.length ? `applied ${applied.length} migration(s)` : 'schema up to date');
          await reportPrivacyUpgrade(mdb, (message) => log('warn', message));
        } finally {
          await mdb.close();
        }
      }
      const db = await requireDb();
      const retention = Number(process.env.DOSSIER_RETENTION_INTERVAL_MIN ?? 60);
      await serveUntilSignal(
        {
          db,
          port,
          host: arg('host') ?? process.env.HOST ?? undefined,
          sampleHtml: flag('sample') ? sampleSite({ replay: Number(arg('replay') ?? 1) }) : null,
          trustProxy,
          trustedHops: Math.max(1, Math.trunc(Number(process.env.DOSSIER_TRUST_PROXY_HOPS ?? 1)) || 1),
          retentionMinutes: Number.isFinite(retention) && retention >= 0 ? retention : 60,
          logRequests: ['1', 'true', 'on'].includes((process.env.DOSSIER_LOG_REQUESTS ?? '').toLowerCase()),
        },
        (base) =>
          log('info', 'listening', {
            url: base,
            dashboard: `${base}/api/admin`,
            collector: `${base}/api/collect`,
            health: `${base}/api/health`,
            version: VERSION,
            trust_proxy: trustProxy,
          }),
      );
      return;
    }
    case 'site': {
      const [sub, ...rest] = process.argv.slice(3);
      if (sub === 'apply' || sub === 'show' || (sub && rest.includes('--json'))) {
        await runCommand(process.argv, () => siteAgentCommand(sub, rest));
        return;
      }
      await siteCommand(process.argv.slice(3));
      return;
    }
    case 'presets':
      presetsCommand(process.argv.slice(3));
      return;
    case 'links':
      await linksCommand(process.argv.slice(3));
      return;
    case 'inbox':
      await inboxCommand(process.argv.slice(3));
      return;
    case 'import':
      await importCommand(process.argv.slice(3));
      return;
    case 'outreach':
      await outreachCommand(process.argv.slice(3));
      return;
    case 'deploys':
      await deploysCommand(process.argv.slice(3));
      return;
    case 'networks':
      await networksCommand(process.argv.slice(3));
      return;
    case 'crm':
      await crmCommand(process.argv.slice(3));
      return;
    case 'alerts':
      await alertsCommand(process.argv.slice(3));
      return;
    case 'metrics':
    case 'signals':
    case 'boards':
      await metricsCommand(cmd, process.argv.slice(3));
      return;
    case 'notify-test': {
      const config = getConfig();
      if (!config.notifyUrls.length) {
        console.error('DOSSIER_NOTIFY_URL is not set. For example:\n  DOSSIER_NOTIFY_URL=https://ntfy.sh/your-secret-topic npx dossier notify-test');
        process.exit(1);
      }
      const notice: Notice = {
        kind: flag('return') ? 'return' : 'first',
        link: { id: 'test123', slug: 'notify-test', label: 'Notification test' },
        vid: 'notify-test-visitor',
        sid: 'notify-test-session',
        page: '/',
        referrer: null,
        location: { city: 'Hamilton', region: 'New York', country: 'US' },
        device: { browser: 'Safari', os: 'macOS', type: 'desktop' },
        at: new Date(),
        previousAt: flag('return') ? new Date(Date.now() - 2 * 86_400_000) : null,
        dashboardUrl: `${dashboardBase(config.publicUrl, 'https://your-site.example/')}#/`,
      };
      for (const url of config.notifyUrls) console.log(`  ${detectFormat(url, config.notifyFormat).padEnd(8)} ${new URL(url).host}`);
      console.log(`\n${describeNotice(notice).text}\n`);
      const error = await sendNotice(config, notice);
      if (error) {
        console.error(`Failed: ${error}`);
        process.exit(1);
      }
      console.log('Sent.');
      return;
    }
    case 'token':
      console.log(randomBytes(24).toString('base64url'));
      return;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    case '--version':
    case '-v':
      console.log(VERSION);
      return;
    default:
      console.error(`Unknown command "${cmd}".\n`);
      console.log(HELP);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
