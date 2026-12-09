#!/usr/bin/env node
/**
 * Compare AenTech's visits-alerts.py with Dossier's alert rules for a time window.
 *
 *   node scripts/aentech-alerts-compare.mjs <reference.json> <dossier-replay.json> [dossier-shadow-log.json]
 *
 * reference.json      scripts/aentech-alerts-reference.py output (replayed passes + inbox + its state file)
 * dossier-replay.json `dossier alerts detect --site aentech --from .. --to .. --rules --json`
 * dossier-shadow.json `dossier alerts log --site aentech --mode shadow --json` (what the running instance logged)
 *
 * Keys are compared after mapping ids: Dossier's imported session ids are `aen_<sid>` and
 * network hashes `nh_aen_<hash>`; inbox keys are `msg:<line id>` on both sides. Prints a
 * summary per alert kind and every key only one side has. Ids only, no message text.
 */
import { readFileSync } from 'node:fs';

const [refPath, dosPath, shadowPath] = process.argv.slice(2);
if (!refPath || !dosPath) {
  console.error('usage: aentech-alerts-compare.mjs <reference.json> <dossier-replay.json> [dossier-shadow-log.json]');
  process.exit(2);
}
const ref = JSON.parse(readFileSync(refPath, 'utf8'));
const dos = JSON.parse(readFileSync(dosPath, 'utf8'));
const shadow = shadowPath ? JSON.parse(readFileSync(shadowPath, 'utf8')) : null;

/** One canonical key for both systems. */
function norm(key) {
  let k = key.replace(/nh_aen_/g, '').replace(/(^|:)aen_/g, '$1');
  // Click keys: the reference keeps the raw href (case, dashes); Dossier normalizes it.
  k = k.replace(/:click:tel:([^:]*)$/i, (_, n) => `:click:tel:${n.replace(/[^\d+]/g, '')}`);
  k = k.replace(/:click:mailto:(.*)$/i, (_, a) => `:click:mailto:${decodeURIComponent(a).toLowerCase()}`);
  k = k.replace(/:view:(\/.*?)\/?$/, (_, p) => `:view:${p || '/'}`);
  return k;
}

const kindOfKey = (k) => k.split(':')[0];
const refKeys = new Map();
for (const m of ref.replay) refKeys.set(norm(m.key), { kind: m.kind, at: m.at, subject: m.subject });
for (const i of ref.inbox) {
  if (i.kind === 'chat' && !i.pinged) continue;
  refKeys.set(`msg:${i.key}`, { kind: i.kind === 'chat' ? 'chatline' : 'form', at: i.at, subject: i.kind, staff: i.staff, host: i.host });
}
const dosKeys = new Map();
for (const m of dos) {
  const k = norm(m.key);
  if (!dosKeys.has(k)) dosKeys.set(k, { kind: m.kind, at: m.at, subject: m.subject, rule: m.rule });
}

const kinds = new Set([...[...refKeys.values()].map((v) => v.kind), ...[...dosKeys.values()].map((v) => v.kind)]);
const rows = [];
for (const kind of [...kinds].sort()) {
  const r = [...refKeys].filter(([, v]) => v.kind === kind).map(([k]) => k);
  const d = [...dosKeys].filter(([, v]) => v.kind === kind).map(([k]) => k);
  const both = r.filter((k) => dosKeys.has(k));
  rows.push({ kind, reference: r.length, dossier: d.length, both: both.length, onlyRef: r.filter((k) => !dosKeys.has(k)), onlyDos: d.filter((k) => !refKeys.has(k)) });
}

console.log('| Alert kind | visits-alerts.py | Dossier | Same key | Only reference | Only Dossier |');
console.log('| --- | --- | --- | --- | --- | --- |');
for (const r of rows) console.log(`| ${r.kind} | ${r.reference} | ${r.dossier} | ${r.both} | ${r.onlyRef.length} | ${r.onlyDos.length} |`);
console.log('');
for (const r of rows) {
  for (const k of r.onlyRef) console.log(`only reference  ${r.kind.padEnd(9)} ${k}  ${refKeys.get(k).at}  ${refKeys.get(k).subject}`);
  for (const k of r.onlyDos) console.log(`only Dossier    ${r.kind.padEnd(9)} ${k}  ${dosKeys.get(k).at}  ${dosKeys.get(k).subject}  (rule ${dosKeys.get(k).rule ?? '-'})`);
}

// What the reference actually sent (its state file keeps 8 days of keys) vs the replay.
if (ref.state?.sent_keys) {
  const sent = ref.state.sent_keys.map(norm);
  const inboxSeen = (ref.state.inbox_seen ?? []).map((k) => `msg:${k}`);
  console.log('');
  console.log(`reference state (${ref.state.updated}): ${sent.length} visit keys, ${inboxSeen.length} inbox lines handled in the last 8 days`);
  for (const k of [...sent, ...inboxSeen]) {
    console.log(`  ${dosKeys.has(k) ? 'in Dossier      ' : refKeys.has(k) ? 'replay only     ' : 'not in either   '} ${k}`);
  }
}

if (shadow) {
  const groups = new Map();
  for (const d of shadow) for (const k of d.moment_keys) groups.set(norm(k), d);
  console.log('');
  console.log(`Dossier shadow log: ${new Set(shadow.map((d) => d.delivery_group)).size} messages, ${groups.size} moments`);
  for (const [k, d] of groups) console.log(`  ${d.created_at}  ${d.rule_id.padEnd(12)} ${kindOfKey(k).padEnd(9)} ${k}  ${refKeys.has(k) ? 'reference too' : 'Dossier only'}`);
}
