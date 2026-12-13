import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { READ_TOKEN_ROUTES } from '../src/server/index.js';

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
});
