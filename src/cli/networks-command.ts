import { openDb } from './common.js';
import { readFileSync } from 'node:fs';
import { databaseUrl } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { NETWORK_SOURCES, networkStatus, refreshNetworks } from '../server/networks.js';

const HELP = `dossier networks refresh [--asn-data <dossier-asn.bin>]
dossier networks status
dossier networks sources

refresh   Download the public hosting/VPN lists and replace the network_types table (run weekly).
          With --asn-data (or DOSSIER_ASN_DATA), the clouds' published IP ranges are mapped to ASNs
          with that local ASN table (build it with: dossier enrich build-asn --out <path>).
status    Rows per kind and the last result of every source.
sources   Every source with its URL and license (notices: docs/network-sources.md).`;

export async function networksCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || args.includes('--help') || sub === 'help') {
    console.log(HELP);
    return;
  }
  if (sub === 'sources') {
    for (const s of NETWORK_SOURCES) console.log(`${s.id.padEnd(20)} ${s.license}\n${''.padEnd(20)} ${s.url}`);
    return;
  }
  const url = databaseUrl();
  if (!url) throw new Error('DATABASE_URL is required');
  const db = await openDb(url);
  try {
    await assertSchemaReady(db);
    if (sub === 'status') {
      console.log(JSON.stringify(await networkStatus(db), null, 2));
      return;
    }
    if (sub !== 'refresh') throw new Error(HELP);
    const i = args.indexOf('--asn-data');
    const path = i >= 0 ? args[i + 1] : process.env.DOSSIER_ASN_DATA;
    let asnData: Uint8Array | undefined;
    if (path) {
      try {
        asnData = readFileSync(path);
      } catch (error) {
        // Without the table the published ranges are skipped; the ASN lists still refresh.
        console.warn(`[dossier-networks] ASN table unavailable (${(error as NodeJS.ErrnoException).code ?? error}); published ranges skipped`);
      }
    }
    const started = Date.now();
    console.log(`[dossier-networks] refreshing${asnData ? ' (with published ranges)' : ''}`);
    const result = await refreshNetworks(db, { asnData, log: (m) => console.log(m) });
    console.log(`[dossier-networks] ${result.rows} networks ${JSON.stringify(result.byKind)}, ${result.vetoed} vetoed (X4BNet residential exclusions), ${Date.now() - started} ms`);
    const failed = result.sources.filter((s) => !s.ok);
    if (failed.length) console.warn(`[dossier-networks] failed sources: ${failed.map((s) => `${s.id} (${s.error}; ${s.usedLastGood ? 'kept last good' : 'no last good copy'})`).join(', ')}`);
  } finally {
    await db.close();
  }
}
