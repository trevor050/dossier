import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { READ_TOKEN_ROUTES } from '../src/server/index.js';
import { READ_TOKEN_ROUTES as LIGHT_ROUTES } from '../src/routes.js';

/**
 * A site read token must reach every analytics route the UI (and so the embed) calls, and docs/relay.md
 * lists exactly the routes it allows: a host proxy built from either never misses one.
 */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
}

describe('read-token routes', () => {
  it('cover every analytics route the UI calls', () => {
    const used = new Set<string>();
    for (const f of files(new URL('../ui/src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/['"`](analytics\.[a-z_]+)['"`]/g)) used.add(m[1]!);
    }
    expect(used.size).toBeGreaterThan(5);
    expect([...used].filter((r) => !READ_TOKEN_ROUTES.has(r))).toEqual([]);
  });

  it('are listed in docs/relay.md', () => {
    const doc = readFileSync(new URL('../docs/relay.md', import.meta.url), 'utf8');
    for (const r of READ_TOKEN_ROUTES) expect(doc, r).toContain(`\`${r}\``);
  });

  it('import from @trevor050/dossier/routes without loading server code', async () => {
    expect(LIGHT_ROUTES).toBe(READ_TOKEN_ROUTES);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.exports['./routes']).toEqual({ types: './dist/routes.d.ts', default: './dist/routes.js' });
    const out = await build({ entryPoints: ['src/routes.ts'], bundle: true, write: false, metafile: true, platform: 'node', format: 'esm', logLevel: 'silent' });
    expect(Object.keys(out.metafile.inputs)).toEqual(['src/routes.ts']);
  });

  it('docs import only subpaths the package exports', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const md = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? md(p) : /\.md$/.test(f) ? [p] : [];
      });
    const sources = [...md(join(root, 'docs')), ...md(join(root, 'skills')), join(root, 'llms.txt'), join(root, 'README.md')];
    const bad: string[] = [];
    for (const f of sources) {
      for (const m of readFileSync(f, 'utf8').matchAll(/(?:from|import\()\s*['"](@trevor050\/dossier(?:\/[^'"]*)?)['"]/g)) {
        const sub = '.' + m[1]!.slice('@trevor050/dossier'.length);
        if (!(sub in pkg.exports)) bad.push(`${f}: ${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
