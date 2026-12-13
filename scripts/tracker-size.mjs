// Tracker size budget per preset (docs/design/v0.6.md §9).
// Run after `node scripts/build-assets.mjs`: reads the built tracker and module chunks from
// src/generated/client-assets.ts and the presets from src/presets.ts.
//
//   node scripts/tracker-size.mjs [--json]
//
// For each preset: gzip (level 9) of the core (`tracker.js`) plus each chunk the preset's tracker
// options may load (`trackerChunks`), against a threshold. That is the worst case; `first load`
// leaves out chunks requested only on demand (`ON_DEMAND_CHUNKS`: errors, on the first error). Also checks that the core holds none of the
// modules' code (so a module that is off adds 0 bytes) and that a bundler install of
// `@trevor050/dossier/client` splits every module out of its entry chunk.
// Exit code 1 when a preset is over budget or a check fails.
import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const json = process.argv.includes('--json');

/** Gzipped bytes allowed per preset (core + its chunks). Measured value plus ~5%; raise deliberately. */
const BUDGET = {
  personal: 10_300, // measured 9,849, first load 8,838 (0.5.1: 10,313 with every module inline)
  business: 11_750, // measured 11,260, first load 10,249
  product: 11_250, // measured 10,772, first load 9,761
  analytics: 10_300, // measured 9,849, first load 8,838
};

/** Strings only a module's code contains. Each must be in its own chunk and absent from the core and the bundler entry. */
const MARKERS = {
  errors: ['js_error', '[email]', '[token]'],
  forms: ['form_start', 'form_invalid', 'data-dossier-form'],
  vitals: ['web_vitals', 'largest-contentful-paint', 'layout-shift'],
  chat: ['kind:"chat"', '"operator"'],
};

/** Import a TypeScript module through an in-memory esbuild bundle. */
async function load(file) {
  const res = await build({ entryPoints: [join(root, file)], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
  return import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`);
}

const gz = (text) => gzipSync(Buffer.from(text), { level: 9 }).length;
const sizes = (text) => ({ min: Buffer.byteLength(text), gzip: gz(text) });

const assetsFile = 'src/generated/client-assets.ts';
if (!existsSync(join(root, assetsFile))) {
  console.error(`${assetsFile} is missing: run node scripts/build-assets.mjs first`);
  process.exit(1);
}
const { CLIENT_ASSETS } = await load(assetsFile);
const { PRESETS, TRACKER_CHUNKS, ON_DEMAND_CHUNKS, trackerChunks } = await load('src/presets.ts');

const failures = [];
const asset = (name) => {
  const a = CLIENT_ASSETS[name];
  if (!a) throw new Error(`${name} is not in ${assetsFile}: rebuild assets`);
  return a.body;
};

// ---- script-tag tracker: core and chunks -------------------------------------
const core = asset('tracker.js');
const coreSize = sizes(core);
const chunks = Object.fromEntries(TRACKER_CHUNKS.map((c) => [c, sizes(asset(`${c}.js`))]));
for (const c of TRACKER_CHUNKS) {
  const body = asset(`${c}.js`);
  for (const m of MARKERS[c] ?? []) {
    if (!body.includes(m)) failures.push(`marker ${JSON.stringify(m)} not found in ${c}.js (update MARKERS)`);
    if (core.includes(m)) failures.push(`tracker.js contains ${c} module code (${JSON.stringify(m)})`);
  }
  if (!MARKERS[c]) failures.push(`no MARKERS for chunk ${c}`);
}

const presets = Object.values(PRESETS).map((p) => {
  const used = trackerChunks(p.tracker);
  const gzip = coreSize.gzip + used.reduce((sum, c) => sum + chunks[c].gzip, 0);
  const min = coreSize.min + used.reduce((sum, c) => sum + chunks[c].min, 0);
  const budget = BUDGET[p.name];
  // What a page load fetches before anything happens: on-demand chunks (errors) come later, if ever.
  const firstLoad = coreSize.gzip + used.filter((c) => !ON_DEMAND_CHUNKS.includes(c)).reduce((sum, c) => sum + chunks[c].gzip, 0);
  if (budget === undefined) failures.push(`no BUDGET for preset ${p.name}`);
  else if (gzip > budget) failures.push(`preset ${p.name}: ${gzip} B gzip is over its ${budget} B budget`);
  return { name: p.name, chunks: used, min, gzip, firstLoad, budget: budget ?? null, ok: budget !== undefined && gzip <= budget };
});

// ---- bundler install: dynamic imports must split every module out of the entry ----------
const split = await build({
  entryPoints: [join(root, 'src/client/index.ts')],
  bundle: true,
  splitting: true,
  format: 'esm',
  minify: true,
  write: false,
  platform: 'browser',
  target: ['es2020', 'safari15'],
  outdir: join(root, '.local/tracker-size'),
  legalComments: 'none',
  logLevel: 'silent',
});
const entryFile = split.outputFiles.find((f) => f.path.endsWith(`${join('tracker-size', 'index.js')}`));
if (!entryFile) throw new Error('bundler check: no entry chunk in the esbuild output');
const entry = entryFile.text;
const others = split.outputFiles.filter((f) => f !== entryFile);
for (const [c, markers] of Object.entries(MARKERS)) {
  for (const m of markers) {
    if (entry.includes(m)) failures.push(`bundler entry chunk contains ${c} module code (${JSON.stringify(m)})`);
    if (!others.some((f) => f.text.includes(m))) failures.push(`bundler output has no split chunk with ${c} code (${JSON.stringify(m)})`);
  }
}
const bundler = {
  entry: sizes(entry),
  chunks: others.map((f) => ({ file: f.path.split(/[\\/]/).pop(), ...sizes(f.text) })),
};

const result = { core: coreSize, chunks, presets, bundler, failures, ok: failures.length === 0 };

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const pad = (v, n) => String(v).padStart(n);
  console.log('Tracker (script tag), bytes:      min     gzip');
  console.log(`  core       tracker.js     ${pad(coreSize.min, 9)} ${pad(coreSize.gzip, 8)}`);
  for (const c of TRACKER_CHUNKS) console.log(`  chunk      ${`${c}.js`.padEnd(14)} ${pad(chunks[c].min, 9)} ${pad(chunks[c].gzip, 8)}`);
  console.log('\nPreset totals, gzip: all chunks vs budget, and first load (without on-demand chunks):');
  for (const p of presets) {
    const chunkList = p.chunks.map((c) => ` + ${c}${ON_DEMAND_CHUNKS.includes(c) ? ' (on demand)' : ''}`).join('');
    console.log(`  ${p.name.padEnd(10)} ${pad(p.gzip, 7)} / ${pad(p.budget ?? '-', 6)}  ${p.ok ? 'ok  ' : 'OVER'}  first load ${pad(p.firstLoad, 6)}  core${chunkList}`);
  }
  console.log(`\nBundler install (esbuild, splitting): entry ${bundler.entry.min} B min / ${bundler.entry.gzip} B gzip, ${others.length} split chunk(s)`);
  for (const f of bundler.chunks) console.log(`  ${f.file.padEnd(28)} ${pad(f.min, 7)} ${pad(f.gzip, 7)}`);
  if (failures.length) {
    console.error(`\nFAIL:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  } else {
    console.log('\nok: every preset within budget; modules that are off add no bytes');
  }
}
process.exit(failures.length ? 1 : 0);
