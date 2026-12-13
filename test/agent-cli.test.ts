import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CliError, EXIT, collectUrl, parseArgs, runCommand } from '../src/cli/common.js';
import { initCommand, presetConfig } from '../src/cli/init.js';
import { presetNames, presetSettings } from '../src/presets.js';
import { presetSpec } from '../src/cli/presets.js';
import { siteAgentCommand, trackerSnippet } from '../src/cli/site-agent.js';
import { retentionCommand, schemaCommand, validateCommand } from '../src/cli/validate-command.js';
import { verifyCommand } from '../src/cli/verify.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import type { Site } from '../src/server/sites.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'dossier-cli-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Run a command body and capture what it prints (one JSON document in --json mode). */
async function capture(fn: () => Promise<number | void>): Promise<{ code: number; out: string; json: Record<string, unknown> }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')));
  const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')));
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true));
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    await runCommand(['--json'], fn);
  } finally {
    log.mockRestore();
    err.mockRestore();
    write.mockRestore();
  }
  const code = Number(process.exitCode ?? 0);
  process.exitCode = before;
  const out = lines.join('\n');
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out);
  } catch {
    /* text output */
  }
  return { code, out, json };
}

describe('argument parsing', () => {
  it('refuses unknown options and options without values', () => {
    expect(() => parseArgs(['--sitee', 'x'], { strings: ['site'] }, 'usage')).toThrow(CliError);
    expect(() => parseArgs(['--site'], { strings: ['site'] }, 'usage')).toThrow(/needs a value/);
    const a = parseArgs(['--site=x', 'pos', '--json'], { strings: ['site'] }, 'usage');
    expect([a.str('site'), a.positional, a.json]).toEqual(['x', ['pos'], true]);
  });

  it('derives the collector URL from DOSSIER_PUBLIC_URL', () => {
    expect(collectUrl(undefined, { DOSSIER_PUBLIC_URL: 'https://ex.example/' })).toBe('https://ex.example/api/collect');
    expect(collectUrl(undefined, { DOSSIER_PUBLIC_URL: 'https://ex.example/dossier/admin' })).toBe('https://ex.example/dossier/collect');
    expect(collectUrl(undefined, { DOSSIER_COLLECT_URL: 'https://c.example/a/collect/' })).toBe('https://c.example/a/collect');
    expect(collectUrl(undefined, {})).toBeNull();
  });

  it('prints errors as the JSON envelope with a stable exit code', async () => {
    const r = await capture(async () => {
      throw new CliError('nope', 'usage', EXIT.usage, 'do this');
    });
    expect(r.code).toBe(EXIT.usage);
    expect(r.json).toEqual({ ok: false, error: { code: 'usage', message: 'nope', fix: 'do this' } });
  });
});

describe('dossier init', () => {
  it('writes the preset config, keeps it on a re-run, overwrites with --force', async () => {
    const dir = tmp();
    const first = await capture(() => initCommand(['--preset', 'business', '--site', 'acme', '--host', 'www.acme.example', '--dir', dir, '--json']));
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({ ok: true, preset: 'business', site: 'acme', files: [{ path: 'dossier/site.json', action: 'created' }] });
    const doc = JSON.parse(readFileSync(join(dir, 'dossier/site.json'), 'utf8'));
    expect(doc).toMatchObject({ version: 1, site: 'acme', preset: 'business', hosts: ['www.acme.example'], settings: { persist: 'none', ip_storage: 'truncated' } });
    expect(doc.$schema).toBe('../node_modules/@trevor050/dossier/schemas/site-config.schema.json');
    const steps = (first.json.next as Array<{ command?: string }>).map((s) => s.command).filter(Boolean);
    expect(steps).toContain('dossier migrate');
    expect(steps).toContain('dossier site key acme --json');
    expect(steps.at(-1)).toBe('dossier verify --site acme --json');

    const again = await capture(() => initCommand(['--preset', 'business', '--site', 'acme', '--dir', dir, '--json']));
    expect(again.json.files).toEqual([{ path: 'dossier/site.json', action: 'skipped' }]);
    const forced = await capture(() => initCommand(['--preset', 'personal', '--site', 'acme', '--dir', dir, '--force', '--json']));
    expect(forced.json.files).toEqual([{ path: 'dossier/site.json', action: 'overwritten' }]);
    expect(JSON.parse(readFileSync(join(dir, 'dossier/site.json'), 'utf8')).settings).toEqual({ preset: 'personal', persist: 'link', sections: 'headings' });
  });

  it('product: relay ingest, public paths, and starter metrics and boards that validate', async () => {
    const dir = tmp();
    const r = await capture(() => initCommand(['--preset', 'product', '--site', 'app', '--public-paths', '/,/pricing,/blog/**', '--dir', dir, '--json']));
    expect(r.json).toMatchObject({ ingest: 'relay', files: [{ path: 'dossier/site.json' }, { path: 'dossier/metrics.json' }, { path: 'dossier/boards.json' }] });
    const doc = JSON.parse(readFileSync(join(dir, 'dossier/site.json'), 'utf8'));
    expect(doc.settings).toEqual({ preset: 'product', ingest: 'relay', persist: 'none', ip_storage: 'none', paths: { allow: ['/', '/pricing', '/blog/**'] } });
    const steps = JSON.stringify(r.json.next);
    expect(steps).toMatch(/createRelay/);
    expect(steps).toMatch(/dossier site token app --read/);
    expect(steps).not.toMatch(/Add the host/);
    const v = await capture(() => validateCommand([join(dir, 'dossier/site.json'), join(dir, 'dossier/metrics.json'), join(dir, 'dossier/boards.json'), '--json']));
    expect(v).toMatchObject({ code: 0, json: { ok: true } });
    const bad = await capture(() => initCommand(['--preset', 'product', '--site', 'app', '--public-paths', '/a/../b', '--dir', tmp(), '--json']));
    expect(bad.json.error).toMatchObject({ code: 'invalid_config' });
  });

  it('takes preset names and settings only from the preset definitions module', async () => {
    expect(presetNames()).toEqual(['personal', 'business', 'product', 'analytics']);
    for (const name of presetNames()) {
      const doc = presetConfig(name, 'x', { timezone: 'UTC' });
      expect(doc.settings).toEqual({ ...presetSettings(name), timezone: 'UTC' });
      expect(presetSpec(name)!.ingest).toBe(presetSettings(name)!.ingest === 'relay' ? 'relay' : 'browser');
      expect(doc.settings?.preset).toBe(name);
    }
    expect(presetSettings('nope')).toBeUndefined();
    const settings = presetSettings('business')!;
    settings.persist = 'cookie';
    expect(presetSettings('business')!.persist).toBe('none');
    const r = await capture(() => initCommand(['--preset', 'nope', '--site', 'x', '--json']));
    expect(r.code).toBe(EXIT.usage);
    expect(String((r.json.error as { fix: string }).fix)).toContain('personal (');
  });

  it('asks for a host when the preset collects in the browser and none was given', async () => {
    const r = await capture(() => initCommand(['--preset', 'personal', '--site', 'me', '--dir', tmp(), '--json']));
    expect(JSON.stringify(r.json.next)).toMatch(/Add the host\(s\)/);
  });

  it('refuses an unknown preset or a bad site id with exit code 2 and a fix', async () => {
    const bad = await capture(() => initCommand(['--preset', 'shop', '--site', 'x', '--dir', tmp()]));
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.json.error).toMatchObject({ code: 'usage', message: 'unknown preset "shop"' });
    expect((bad.json.error as { fix: string }).fix).toMatch(/personal .* business .* product/s);
    const id = await capture(() => initCommand(['--preset', 'personal', '--site', 'My Site', '--dir', tmp()]));
    expect(id.code).toBe(EXIT.usage);
    const host = await capture(() => initCommand(['--preset', 'personal', '--site', 'me', '--host', 'bad host', '--dir', tmp()]));
    expect(host.json.error).toMatchObject({ code: 'invalid_config' });
  });

  it('keeps the Vercel-only form without --preset', async () => {
    const dir = tmp();
    const r = await capture(() => initCommand(['--dir', dir, '--json']));
    expect(r.json.files).toEqual([
      { path: 'api/collect.ts', action: 'created' },
      { path: 'api/admin.ts', action: 'created' },
    ]);
    expect(existsSync(join(dir, 'api/collect.ts'))).toBe(true);
  });
});

describe('dossier validate and schema', () => {
  it('validates files offline and reports every error with its path', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ version: 1, site: 'ok', settings: { goals: 'signup:Signed up' } }));
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ version: 1, site: 'bad', settings: { persist: 'forever', timezone: 'Nowhere/Land' } }));
    writeFileSync(join(dir, 'broken.json'), '{ "version": 1, ');
    const ok = await capture(() => validateCommand([join(dir, 'ok.json'), '--json']));
    expect(ok).toMatchObject({ code: 0, json: { ok: true, files: [{ kind: 'site', valid: true }] } });
    const bad = await capture(() => validateCommand([join(dir, 'bad.json'), '--json']));
    expect(bad.code).toBe(EXIT.usage);
    const errors = (bad.json.files as Array<{ errors: Array<{ path: string }> }>)[0]!.errors.map((e) => e.path);
    expect(errors).toEqual(['/settings/persist', '/settings/timezone']);
    const broken = await capture(() => validateCommand([join(dir, 'broken.json'), '--json']));
    expect(broken.json.error).toMatchObject({ code: 'invalid_json' });
  });

  it('validates metrics and boards files, boards against the metrics file next to them', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ version: 1, metrics: { signups: { dims: { plan: { values: ['free', 'team'] } } } } }));
    writeFileSync(join(dir, 'boards.json'), JSON.stringify({ version: 1, boards: [{ id: 'main', label: 'Main', panels: [{ type: 'stacked', metric: 'signups', by: 'region' }] }] }));
    const r = await capture(() => validateCommand([join(dir, 'metrics.json'), join(dir, 'boards.json'), '--json']));
    expect(r.code).toBe(EXIT.usage);
    const [metrics, boards] = r.json.files as Array<{ kind: string; valid: boolean; errors: Array<{ path: string; message: string }>; notes?: string[] }>;
    expect(metrics).toMatchObject({ kind: 'metrics', valid: true });
    expect(boards).toMatchObject({ kind: 'boards', valid: false, errors: [{ path: '/boards/0/panels/0/by', message: expect.stringContaining('not a dimension of signups') }] });
    expect(boards!.notes![0]).toMatch(/checked against .*metrics\.json/);
    const alone = tmp();
    writeFileSync(join(alone, 'b.json'), JSON.stringify({ version: 1, boards: [] }));
    const loose = await capture(() => validateCommand([join(alone, 'b.json'), '--json']));
    expect(loose).toMatchObject({ code: 0, json: { files: [{ kind: 'boards', valid: true, notes: [expect.stringContaining('--registry')] }] } });
  });

  it('prints the published schemas', async () => {
    const list = await capture(() => schemaCommand(['--json']));
    expect((list.json.schemas as Array<{ name: string }>).map((s) => s.name)).toEqual(expect.arrayContaining(['site-config', 'site-settings']));
    const one = await capture(() => schemaCommand(['site-config']));
    expect(JSON.parse(one.out).title).toBe('Dossier site config file');
    const missing = await capture(() => schemaCommand(['nope']));
    expect(missing.code).toBe(EXIT.usage);
  });
});

describe('dossier site apply | show | key, retention (database)', () => {
  let dir: string;
  const env = { ...process.env };
  beforeAll(async () => {
    dir = tmp();
    process.env.DATABASE_URL = `pglite:${join(dir, 'db')}`;
    delete process.env.DOSSIER_DATABASE_URL;
    process.env.DOSSIER_PUBLIC_URL = 'https://dossier.example';
    const db = await createPgliteDb(join(dir, 'db'));
    await migrate(db);
    await db.close();
  });
  afterAll(() => {
    for (const k of ['DATABASE_URL', 'DOSSIER_PUBLIC_URL']) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
  });

  const file = (doc: unknown) => {
    const p = join(dir, `site-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(p, JSON.stringify(doc));
    return p;
  };

  it('creates, then reports unchanged, then updates and prunes', async () => {
    const f = file({ version: 1, site: 'shop', hosts: ['shop.example'], settings: { persist: 'none', goals: 'order:Ordered' } });
    const dry = await capture(() => siteAgentCommand('apply', ['--file', f, '--dry-run', '--json']));
    expect(dry.json).toMatchObject({ ok: true, dry_run: true, valid: true, plan: { action: 'create' } });
    const created = await capture(() => siteAgentCommand('apply', ['--file', f, '--json']));
    expect(created.json).toMatchObject({ ok: true, action: 'created', site: { id: 'shop', hosts: ['shop.example'] } });
    const same = await capture(() => siteAgentCommand('apply', ['--file', f, '--json']));
    expect(same.json).toMatchObject({ action: 'unchanged', changed: [] });
    const f2 = file({ version: 1, site: 'shop', hosts: ['shop.example', 'www.shop.example'], settings: { persist: 'none' } });
    const pruned = await capture(() => siteAgentCommand('apply', ['--file', f2, '--prune', '--json']));
    expect(pruned.json).toMatchObject({ action: 'updated', changed: ['hosts'], removed: ['goals'] });
    expect((pruned.json.site as { settings: Record<string, unknown> }).settings).toEqual({ persist: 'none' });
  });

  it('refuses an invalid file before touching the database (exit 2, every error listed)', async () => {
    const f = file({ version: 1, site: 'shop', settings: { persist: 'forever' }, hostz: [] });
    const r = await capture(() => siteAgentCommand('apply', ['--file', f, '--json']));
    expect(r.code).toBe(EXIT.usage);
    expect(r.json.error).toMatchObject({ code: 'invalid_config' });
    expect((r.json.error as { details: { errors: Array<{ path: string }> } }).details.errors.map((e) => e.path)).toEqual(['/hostz', '/settings/persist']);
  });

  it('explains a host that belongs to another site', async () => {
    const r = await capture(() => siteAgentCommand('apply', ['--file', file({ version: 1, site: 'other', hosts: ['shop.example'] }), '--json']));
    expect(r.json.error).toMatchObject({ code: 'host_taken' });
    expect((r.json.error as { fix: string }).fix).toMatch(/--remove-host/);
  });

  it('shows the collector URL and a snippet that matches the settings', async () => {
    const r = await capture(() => siteAgentCommand('show', ['shop', '--json']));
    expect(r.json).toMatchObject({
      privacy: { persist: 'none', cookieless_by_default: true },
      collector: { url: 'https://dossier.example/api/collect', configured: true, tracker_snippet: '<script defer src="https://dossier.example/api/collect" data-persist="none"></script>' },
      test: 'dossier verify --site shop --json',
    });
    const missing = await capture(() => siteAgentCommand('show', ['nope', '--json']));
    expect(missing.json.error).toMatchObject({ code: 'site_missing' });
  });

  it('issues a server key once and is idempotent afterwards', async () => {
    const first = await capture(() => siteAgentCommand('key', ['shop', '--json']));
    expect(first.json).toMatchObject({ created: true });
    expect(String(first.json.server_key)).toMatch(/^dsk_[\w-]{43}$/);
    const again = await capture(() => siteAgentCommand('key', ['shop', '--json']));
    expect(again.json).toMatchObject({ ok: true, created: false });
    expect(again.json.server_key).toBeUndefined();
  });

  it('issues a read token once and is idempotent afterwards; --revoke removes it', async () => {
    const first = await capture(() => siteAgentCommand('token', ['shop', '--read', '--label', 'host-dashboard', '--json']));
    expect(first.json).toMatchObject({ created: true, rotated: false });
    expect(String(first.json.read_token)).toMatch(/^dsr_[\w-]{43}$/);
    const again = await capture(() => siteAgentCommand('token', ['shop', '--read', '--json']));
    expect(again.json).toMatchObject({ ok: true, created: false, label: 'host-dashboard' });
    const rotated = await capture(() => siteAgentCommand('token', ['shop', '--read', '--rotate', '--json']));
    expect(rotated.json).toMatchObject({ created: true, rotated: true });
    expect(rotated.json.read_token).not.toBe(first.json.read_token);
    expect((await capture(() => siteAgentCommand('token', ['shop', '--read', '--revoke', '--json']))).json).toMatchObject({ revoked: true });
    expect((await capture(() => siteAgentCommand('token', ['shop', '--json']))).code).toBe(EXIT.usage);
  });

  it('sets instance retention with bounds', async () => {
    const r = await capture(() => retentionCommand(['--human-days', '90', '--json']));
    expect(r.json).toMatchObject({ scope: 'instance', changed: ['retention_human_days'], retention: { retention_human_days: 90 } });
    const bad = await capture(() => retentionCommand(['--bot-days', '999', '--json']));
    expect(bad.code).toBe(EXIT.usage);
  });

  it('verify on PGlite runs in-process even when a collector URL is configured, and says so', async () => {
    const applied = await capture(() => siteAgentCommand('apply', ['--file', file({ version: 1, site: 'pgv', hosts: ['pgv.example'], settings: { persist: 'none' } }), '--json']));
    expect(applied.code).toBe(EXIT.ok);
    const r = await capture(() => verifyCommand(['--site', 'pgv', '--json']));
    expect(r.code).toBe(EXIT.ok);
    expect(r.json.transport).toBe('in-process');
    const checks = r.json.checks as { id: string; status: string }[];
    expect(checks[0]).toMatchObject({ id: 'verify.transport', status: 'info' });
    expect(checks.find((c) => c.id === 'verify.stored')?.status).toBe('pass');
  });

  it('verify on PGlite refuses an explicit --url with exit code 3 and a fix', async () => {
    const r = await capture(() => verifyCommand(['--site', 'pgv', '--url', 'http://localhost:8787/api/collect', '--json']));
    expect(r.code).toBe(EXIT.environment);
    expect(r.json.error).toMatchObject({ code: 'pglite_http' });
    expect(String((r.json.error as { fix: string }).fix)).toMatch(/Drop --url/);
  });

  it('reports a database that is not migrated with exit code 3', async () => {
    const before = process.env.DATABASE_URL;
    process.env.DATABASE_URL = `pglite:${join(tmp(), 'empty')}`;
    clearSaltCache();
    try {
      const r = await capture(() => siteAgentCommand('list', ['--json']));
      expect(r.code).toBe(EXIT.environment);
      expect(r.json.error).toMatchObject({ code: 'schema_not_ready', fix: 'Run: dossier migrate' });
    } finally {
      process.env.DATABASE_URL = before;
    }
  });
});

describe('tracker snippet', () => {
  it('carries the settings the tracker reads from data attributes', () => {
    const site = { id: 's', name: 's', hosts: [], hasServerKey: false, createdAt: '', settings: { persist: 'link', sections: 'headings', link_params: 'to,ref' } } as Site;
    expect(trackerSnippet(site, 'https://d.example/api/collect')).toBe(
      '<script defer src="https://d.example/api/collect" data-persist="link" data-sections="headings" data-link-params="to,ref"></script>',
    );
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
