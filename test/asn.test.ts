import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAsn } from '../src/cli/asn.js';
import { classifyNetwork, decodeIpOrg, encodeIpOrg, ipOrgStatus, lookupInTable, lookupNetwork, networkOrg, normalizeOrgName, orgForAsnInTable, resetIpOrg } from '../src/server/asn.js';

const oldPath = process.env.DOSSIER_ASN_DATA;
afterEach(() => { if (oldPath === undefined) delete process.env.DOSSIER_ASN_DATA; else process.env.DOSSIER_ASN_DATA = oldPath; resetIpOrg(); });

describe('local ASN table', () => {
  it('builds a TSV fixture and looks up IPv4, IPv6, mapped addresses and gaps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dossier-asn-'));
    try {
      const path = join(dir, 'asn.bin');
      await buildAsn(['--input', resolve('test/fixtures/asn.tsv'), '--out', path, '--strict']);
      process.env.DOSSIER_ASN_DATA = path;
      expect(lookupNetwork('8.8.8.8')).toEqual({ asn: 15169, org: 'Google LLC' });
      expect(networkOrg('::ffff:808:808')).toBe('Google LLC');
      expect(lookupNetwork('2606:4700:4700::1111')?.asn).toBe(13335);
      expect(lookupNetwork('8.8.9.0')).toBeUndefined();
      expect(lookupNetwork('not an ip')).toBeUndefined();
      expect(ipOrgStatus()?.bytes).toBe(readFileSync(path).length);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('normalizes registry names and classifies organizations', () => {
    expect(normalizeOrgName('WILPATERSON - WILLIAM PATERSON UNIVERSITY, US', 'US')).toBe('William Paterson University');
    expect(normalizeOrgName('HALLHOST-AS Warren Hall', 'GB')).toBe('Warren Hall');
    expect(normalizeOrgName('Not routed')).toBeUndefined();
    expect(classifyNetwork('Rutgers University')).toBe('education network');
    expect(classifyNetwork('T-Mobile USA')).toBe('mobile');
    expect(classifyNetwork('Cloudflare, Inc.')).toBe('hosting');
    expect(classifyNetwork('Comcast Cable')).toBe('consumer ISP');
    expect(classifyNetwork(null)).toBe('unknown');
  });
  it('handles overlapping ranges, aligned and unaligned buffers, and boundary addresses', () => {
    const encoded = encodeIpOrg([
      {start: '255.255.255.0', end: '255.255.255.255', asn: 42},
      {start: '2606:4700::', end: '2606:4700:ffff:ffff:ffff:ffff:ffff:ffff', asn: 1, name: 'Example'},
      {start: '2606:4700::8000:0:0:0', end: '2606:4700::ffff:ffff:ffff:ffff', asn: 2},
    ]);
    const padded = new Uint8Array(encoded.length + 1); padded.set(encoded, 1);
    const table = decodeIpOrg(padded.subarray(1))!;
    expect(lookupInTable(table, '255.255.255.255')?.asn).toBe(42);
    expect(lookupInTable(table, '2606:4700::8000:0:0:1')?.asn).toBe(1);
    expect(orgForAsnInTable(table, 42)).toBe('AS42');
    expect(decodeIpOrg(new Uint8Array(4))).toBeUndefined();
  });
  it('disables lookups when missing or corrupt, and strict build does not replace an existing table', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dossier-asn-'));
    try {
      const path = join(dir, 'asn.bin'); process.env.DOSSIER_ASN_DATA = path;
      expect(lookupNetwork('8.8.8.8')).toBeUndefined();
      writeFileSync(path, 'bad'); resetIpOrg();
      expect(lookupNetwork('8.8.8.8')).toBeUndefined();
      await expect(buildAsn(['--input', join(dir, 'missing'), '--out', path, '--strict'])).rejects.toThrow();
      expect(readFileSync(path, 'utf8')).toBe('bad');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

const real = resolve(process.env.DOSSIER_ASN_DATA ?? 'data/dossier-asn.bin');
describe.skipIf(!existsSync(real))('real table', () => {
  it.each([['8.8.8.8', 15169], ['2001:4860:4860::8888', 15169], ['1.1.1.1', 13335], ['2606:4700:4700::1111', 13335]])('looks up %s', (ip, asn) => {
    process.env.DOSSIER_ASN_DATA = real;
    expect(lookupNetwork(ip)?.asn).toBe(asn);
  });
});
