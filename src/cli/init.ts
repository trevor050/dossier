import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { checkSiteConfig, formatErrors, SITE_ID_PATTERN, type SiteConfigFile } from '../schemas/index.js';
import { CliError, EXIT, emit, parseArgs } from './common.js';
import { installPresets, presetSpec, productStarters, type PresetSpec } from './presets.js';

const USAGE = `Usage: dossier init --preset <${installPresets().join('|')}> --site <id> [options]
       dossier init [--dir .] [--force]          (Vercel only: add api/collect.ts and api/admin.ts)

Writes the site's config file (dossier/site.json by default) for the preset and prints the
commands that finish the install. Never touches the database. Re-running is safe: existing files
are kept unless --force.

Options
  --preset <p>       personal | business | product
  --site <id>        site id (lowercase letters, digits, dashes)
  --host <h>         a host that serves the site's pages (repeatable as a,b); default none
  --name <n>         display name
  --timezone <tz>    IANA time zone for the dashboard (e.g. America/New_York)
  --public-paths <l> the only pages Dossier may store, comma separated (settings.paths.allow),
                     e.g. "/,/pricing,/blog/**"; recommended for product (keeps app routes out)
  --config-dir <d>   where config files go (default: dossier)
  --dir <path>       project directory (default .)
  --vercel           also add the Vercel route files api/collect.ts and api/admin.ts
  --force            overwrite existing files
  --json             machine-readable output`;

const SHIMS: Record<string, string> = {
  'api/collect.ts': `// Dossier collector: events, replay chunks, and the tracker script (GET).\nexport { default } from '@trevor050/dossier/vercel/collect';\n`,
  'api/admin.ts': `// Dossier dashboard and admin API, protected by DOSSIER_ADMIN_TOKEN.\nexport { default } from '@trevor050/dossier/vercel/admin';\n`,
};

type FileResult = { path: string; action: 'created' | 'overwritten' | 'skipped' };
type Step = { step: string; command?: string; check: string };

function writeFile(root: string, rel: string, body: string, force: boolean): FileResult {
  const path = join(root, rel);
  const exists = existsSync(path);
  if (exists && !force) return { path: rel.replace(/\\/g, '/'), action: 'skipped' };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return { path: rel.replace(/\\/g, '/'), action: exists ? 'overwritten' : 'created' };
}

function requireSpec(preset: string): PresetSpec {
  const spec = presetSpec(preset);
  if (!spec) throw new CliError(`unknown preset "${preset}"`, 'usage', EXIT.usage, `Pick one: ${installPresets().join(', ')}`);
  return spec;
}

/** The site config document a preset starts from. */
export function presetConfig(
  preset: string,
  site: string,
  opts: { name?: string; hosts?: string[]; timezone?: string; schemaPath?: string; publicPaths?: string[] } = {},
): SiteConfigFile & { $schema?: string } {
  const spec = requireSpec(preset);
  return {
    ...(opts.schemaPath ? { $schema: opts.schemaPath } : {}),
    version: 1,
    site,
    ...(opts.name ? { name: opts.name } : {}),
    preset,
    hosts: opts.hosts ?? [],
    settings: { ...spec.settings, ...(opts.timezone ? { timezone: opts.timezone } : {}), ...(opts.publicPaths?.length ? { paths: { allow: opts.publicPaths } } : {}) },
  };
}

/** The commands that finish an install after `init`, in order, each with the check that proves it. */
export function nextSteps(preset: string, site: string, configFile: string, hasHosts: boolean, configDir = 'dossier'): Step[] {
  const spec = requireSpec(preset);
  const steps: Step[] = [
    {
      step: 'Set the environment where Dossier runs (and in .env for CLI commands): DATABASE_URL, DOSSIER_ADMIN_TOKEN (any 16+ characters; `dossier token` prints one), DOSSIER_PUBLIC_URL (the origin that serves /api/admin).',
      check: 'dossier doctor --json reports database.url, auth.admin and env.public_url as pass',
    },
    { step: 'Create or upgrade the tables.', command: 'dossier migrate', check: 'dossier doctor --json: database.migrations is pass' },
    {
      step: 'Validate the config file without touching the database.',
      command: `dossier site apply --file ${configFile} --dry-run --json`,
      check: 'exit code 0 and "ok": true',
    },
    { step: 'Create the site (idempotent; re-run after every config change).', command: `dossier site apply --file ${configFile} --json`, check: '"action" is created, updated or unchanged' },
  ];
  if (!hasHosts && spec.ingest === 'browser') {
    steps.push({
      step: 'Add the host(s) that serve the site pages to "hosts" in the config file and apply again (browser events from other hosts are refused).',
      check: `dossier doctor --site ${site} --json: site.${site}.hosts is pass`,
    });
  }
  if (spec.serverKey) {
    steps.push({
      step: "Create the site's server key and store it as a secret in the site's backend (shown once).",
      command: `dossier site key ${site} --json`,
      check: `dossier doctor --site ${site} --json: site.${site}.server_key is pass`,
    });
  }
  if (spec.ingest === 'relay') {
    steps.push(
      {
        step: "Forward public-page analytics from the host's own telemetry endpoint with createRelay() from @trevor050/dossier/relay, and call initDossier({ transport }) on public pages only (docs/relay.md).",
        check: `DOSSIER_SERVER_KEY=dsk_... dossier verify --site ${site} --json: verify.accepted and verify.stored are pass`,
      },
      {
        step: `Replace the starter metrics and boards with the product's own facts, validate them offline, then define them.`,
        command: `dossier validate ${configDir}/metrics.json ${configDir}/boards.json --json && dossier metrics define --site ${site} --file ${configDir}/metrics.json && dossier boards set --site ${site} --file ${configDir}/boards.json`,
        check: 'validate exits 0; define and set print the stored counts',
      },
      {
        step: 'Send metric points from the backend (POST <collector>?kind=metrics, docs/metrics.md) and, to show analytics inside the host app, create a read token for the embed (docs/embed.md).',
        command: `dossier site token ${site} --read --label host-dashboard --json`,
        check: `dossier doctor --site ${site} --json: site.${site}.metrics.freshness and site.${site}.relay.read_token are pass`,
      },
    );
  } else {
    steps.push({
      step: 'Add the tracker to every page (or initDossier() from @trevor050/dossier/client in a bundled app).',
      command: `dossier site show ${site} --json   # prints the exact snippet and collector URL`,
      check: 'the page loads the script without CSP errors',
    });
  }
  steps.push(
    { step: 'Deploy, then check the whole install.', command: `dossier doctor --site ${site} --json`, check: 'exit code 0 (no check with status "fail")' },
    {
      step: `Prove collection end to end: a synthetic test visit is sent, checked against the privacy mode, and deleted${spec.serverKey ? ' (with DOSSIER_SERVER_KEY set, relay and metrics ingest too)' : ''}.`,
      command: `dossier verify --site ${site} --json`,
      check: 'exit code 0',
    },
  );
  return steps;
}

export async function initCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { booleans: ['force', 'vercel'], strings: ['preset', 'site', 'host', 'name', 'timezone', 'config-dir', 'dir', 'public-paths'] }, USAGE);
  if (args.bool('help')) {
    console.log(USAGE);
    return EXIT.ok;
  }
  const root = resolve(args.str('dir') ?? '.');
  const force = args.bool('force');
  const presetArg = args.str('preset');

  // Legacy form (0.1-0.5): only the Vercel route files.
  if (!presetArg && !args.str('site')) {
    const files = Object.entries(SHIMS).map(([rel, body]) => writeFile(root, rel, body, force));
    const token = randomBytes(24).toString('base64url');
    emit(args, { files, env: { DOSSIER_ADMIN_TOKEN: token } }, () =>
      [
        ...files.map((f) => `  ${f.action === 'skipped' ? 'skip  ' : 'create'} ${f.path}${f.action === 'skipped' ? ' (exists; --force to overwrite)' : ''}`),
        '',
        'Next:',
        '  1. Set environment variables (Vercel project settings, and .env for local commands):',
        '       DATABASE_URL=postgres://...',
        `       DOSSIER_ADMIN_TOKEN=${token}`,
        '  2. Create the tables:   npx dossier migrate',
        "  3. Add the tracker to your site's HTML:",
        '       <script defer src="/api/collect"></script>',
        "     or, in a bundled app:  import { initDossier } from '@trevor050/dossier/client'; initDossier();",
        '  4. Deploy, then open /api/admin and create a link for each person you send it to.',
        '',
        `For a full install with a preset: dossier init --preset <${installPresets().join('|')}> --site <id>`,
      ].join('\n'),
    );
    return EXIT.ok;
  }

  const spec = presetArg ? presetSpec(presetArg) : undefined;
  if (!presetArg || !spec) {
    throw new CliError(
      presetArg ? `unknown preset "${presetArg}"` : '--preset is required with --site',
      'usage',
      EXIT.usage,
      `Pick one: ${installPresets().map((p) => `${p} (${presetSpec(p)?.summary})`).join(' | ')}`,
    );
  }
  const site = args.str('site');
  if (!site || !new RegExp(SITE_ID_PATTERN).test(site)) {
    throw new CliError(site ? `invalid site id "${site}"` : '--site is required', 'usage', EXIT.usage, 'Use 1-40 lowercase letters, digits or dashes, e.g. --site my-site');
  }
  const configDir = args.str('config-dir') ?? 'dossier';
  const configRel = join(configDir, 'site.json');
  const schemaPath = relative(join(root, configDir), join(root, 'node_modules/@trevor050/dossier/schemas/site-config.schema.json')).replace(/\\/g, '/');
  const hosts = (args.str('host') ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  const publicPaths = (args.str('public-paths') ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const doc = presetConfig(presetArg, site, { name: args.str('name'), hosts, timezone: args.str('timezone'), schemaPath, publicPaths });
  const check = checkSiteConfig(doc);
  if (!check.ok) throw new CliError(`the generated config is invalid:\n${formatErrors(check.errors, '  ')}`, 'invalid_config', EXIT.usage, 'Fix the --host / --timezone / --name / --public-paths values.');

  const files: FileResult[] = [writeFile(root, configRel, `${JSON.stringify(doc, null, 2)}\n`, force)];
  if (spec.modules.includes('metrics')) {
    const starters = productStarters(dirname(schemaPath));
    files.push(writeFile(root, join(configDir, 'metrics.json'), `${JSON.stringify(starters.metrics, null, 2)}\n`, force));
    files.push(writeFile(root, join(configDir, 'boards.json'), `${JSON.stringify(starters.boards, null, 2)}\n`, force));
  }
  if (args.bool('vercel')) for (const [rel, body] of Object.entries(SHIMS)) files.push(writeFile(root, rel, body, force));

  const configFile = configRel.replace(/\\/g, '/');
  const steps = nextSteps(presetArg, site, configFile, hosts.length > 0, configDir.replace(/\\/g, '/'));
  emit(
    args,
    { preset: presetArg, site, summary: spec.summary, modules: spec.modules, ingest: spec.ingest, recipe: spec.recipe, files, next: steps },
    () =>
      [
        `Preset ${presetArg}: ${spec.summary}`,
        '',
        ...files.map((f) => `  ${f.action === 'skipped' ? 'skip  ' : f.action === 'overwritten' ? 'write ' : 'create'} ${f.path}${f.action === 'skipped' ? ' (exists; --force to overwrite)' : ''}`),
        '',
        'Next:',
        ...steps.map((s, i) => `  ${i + 1}. ${s.step}${s.command ? `\n       ${s.command}` : ''}\n       check: ${s.check}`),
        '',
        ...(spec.recipe ? [`Walkthrough: ${spec.recipe}`] : []),
      ].join('\n'),
  );
  return EXIT.ok;
}
