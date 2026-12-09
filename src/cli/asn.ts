import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { encodeIpOrg, normalizeOrgName, type RangeRow } from '../server/asn.js';

const SOURCE_URL = 'https://iptoasn.com/data/ip2asn-combined.tsv.gz';

export async function buildAsn(args: string[]): Promise<void> {
  const value = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    const v = args[index + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} requires a path`);
    return v;
  };
  const strict = args.includes('--strict');
  let tmp: string | undefined;
  try {
    const input = value('--input');
    const out = resolve(value('--out') ?? process.env.DOSSIER_ASN_DATA ?? 'data/dossier-asn.bin');
    const started = Date.now();
    let raw: Buffer;
    if (input) raw = readFileSync(input);
    else {
      const response = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(120_000), headers: { 'user-agent': 'dossier-asn-builder' } });
      if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
      raw = Buffer.from(await response.arrayBuffer());
    }
    const text = (raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString('utf8');
    const rows: RangeRow[] = [];
    for (const line of text.split(/\r?\n/)) {
      const [start, end, asnText, country, description] = line.split('\t');
      const asn = Number(asnText);
      if (start && end && Number.isInteger(asn) && asn > 0 && asn <= 0xffffffff) rows.push({ start, end, asn, name: normalizeOrgName(description ?? '', country) });
    }
    if (rows.length < (input ? 1 : 100_000)) throw new Error(`source looks truncated (${rows.length} routed rows)`);
    const table = encodeIpOrg(rows);
    mkdirSync(dirname(out), { recursive: true });
    tmp = `${out}.${process.pid}.tmp`;
    writeFileSync(tmp, table);
    renameSync(tmp, out);
    console.log(`[dossier-asn] wrote ${out}: ${(table.byteLength / 1048576).toFixed(1)} MB, ${rows.length} routed rows, ${Date.now() - started} ms`);
  } catch (error) {
    if (tmp) rmSync(tmp, { force: true });
    if (strict) throw error;
    console.warn(`[dossier-asn] table not built: ${error instanceof Error ? error.message : String(error)}`);
  }
}
