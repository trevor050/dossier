#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { buildAsn } from './asn.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getConfig } from '../server/config.js';
import { createPgDb, createPgliteDb, databaseUrl, migrationUrl, type Db } from '../server/db.js';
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
import { reportPrivacyUpgrade } from './upgrade-notices.js';

const HELP = `dossier ${VERSION}

Usage: npx dossier <command> [options]

Commands
  enrich build-asn   Build the optional local network organization table
  init               Add api/collect.ts and api/admin.ts to this project (Vercel)
  migrate            Create or upgrade the Postgres tables (needs DATABASE_URL)
  demo               Run the dashboard on fake data, no database needed
  serve              Run collector + dashboard + /health as a Node server (needs DATABASE_URL)
  site               Manage sites: add | list | set | key | token   (dossier site --help)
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

Environment is read from the process and from .env / .env.local in the current directory.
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

function requireDb(url = databaseUrl()): Db {
  if (!url) {
    console.error('DATABASE_URL is not set. Put it in .env or export it, e.g.\n  DATABASE_URL=postgres://user:pass@host:5432/db npx dossier migrate');
    process.exit(1);
  }
  return createPgDb(url);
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

const SHIMS: Record<string, string> = {
  'api/collect.ts': `// Dossier collector: events, replay chunks, and the tracker script (GET).\nexport { default } from '@trevor050/dossier/vercel/collect';\n`,
  'api/admin.ts': `// Dossier dashboard and admin API, protected by DOSSIER_ADMIN_TOKEN.\nexport { default } from '@trevor050/dossier/vercel/admin';\n`,
};

async function main() {
  const cmd = process.argv[2];
  loadEnvFiles();
  const port = Number(arg('port') ?? process.env.PORT ?? 8787);

  switch (cmd) {
    case 'enrich':
      if (process.argv[3] !== 'build-asn') throw new Error('Usage: dossier enrich build-asn [--out path] [--input tsv] [--strict]');
      await buildAsn(process.argv.slice(4));
      return;
    case 'init': {
      const dir = resolve(arg('dir') ?? '.');
      for (const [file, body] of Object.entries(SHIMS)) {
        const path = join(dir, file);
        if (existsSync(path) && !flag('force')) {
          console.log(`  skip   ${file} (exists; --force to overwrite)`);
          continue;
        }
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, body);
        console.log(`  create ${file}`);
      }
      console.log(`
Next:
  1. Set environment variables (Vercel project settings, and .env for local commands):
       DATABASE_URL=postgres://...
       DOSSIER_ADMIN_TOKEN=${randomBytes(24).toString('base64url')}
  2. Create the tables:   npx dossier migrate
  3. Add the tracker to your site's HTML:
       <script defer src="/api/collect"></script>
     or, in a bundled app:  import { initDossier } from '@trevor050/dossier/client'; initDossier();
  4. Deploy, then open /api/admin and create a link for each person you send it to.
`);
      return;
    }
    case 'migrate': {
      const db = requireDb(migrationUrl());
      try {
        const applied = await migrate(db, (m) => console.log(`  ${m}`), { concurrently: flag('concurrently') });
        console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Already up to date.');
        await reportPrivacyUpgrade(db, console.warn);
      } finally {
        await db.close();
      }
      return;
    }
    case 'prune': {
      const db = requireDb();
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
        const mdb = requireDb(migrationUrl());
        try {
          const applied = await migrate(mdb, (m) => log('info', `migration ${m}`), { concurrently: flag('concurrently') });
          log('info', applied.length ? `applied ${applied.length} migration(s)` : 'schema up to date');
          await reportPrivacyUpgrade(mdb, (message) => log('warn', message));
        } finally {
          await mdb.close();
        }
      }
      const db = requireDb();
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
    case 'site':
      await siteCommand(process.argv.slice(3));
      return;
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
