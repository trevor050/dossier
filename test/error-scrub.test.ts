import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { scrubAddresses, scrubErrorData, scrubErrorText } from '../src/error-scrub.js';
import { createRelay } from '../src/relay.js';
import { createCollectHandler } from '../src/server/collect.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { hasNetworkAddress, parseRelayCollect, scrubRelayMetadata } from '../src/server/relay-payload.js';
import { createSite, issueServerKey } from '../src/server/sites.js';

const message = 'Failed alice@example.test at 192.0.2.19 and 2001:db8::42 token sk_fake_A9b8C7d6E5f4G3h2J1k0 URL https://example.test/api?secret=oops#part';
const source = 'https://cdn.example.test/app.js?key=secret#fragment';
const clean = { message: 'Failed [email] at [ip] and [ip] token [token] URL https://example.test/api?…', source: 'https://cdn.example.test/app.js', line: 12 };

describe('error privacy', () => {
  it('keeps ordinary error and URL tokens while recognizing bounded addresses', () => {
    for (const text of [
      'TypeError: Foo::bad is not a function', 'https://cdn.jsdelivr.net/npm/react@18.2.0/umd/react.js', 'Step::add',
      'https://app.example.com/assets/index-B3xYz9Q1.js', 'initializeAnalyticsDashboard', 'ClassroomManagementPanel',
      'Checksum 0123456789abcdef0123456789abcde', 'Identifier abcdefabcdefabcdefabcdefabcdefab',
    ]) {
      expect(scrubErrorText(text)).toBe(text);
      expect(scrubAddresses(text)).toBe(text);
    }
    expect(hasNetworkAddress('TypeError: Foo::bad is not a function')).toBe(false);
    expect(scrubAddresses('react@18.2.0')).toBe('react@18.2.0');
    expect(scrubAddresses('alice%40example.test')).toBe('[email]');
    expect(hasNetworkAddress('https://[2001:db8::42]/')).toBe(true);
    expect(scrubRelayMetadata('Chrome/131.0.0.0 192.0.2.1', 'en alice@example.test', 'Org 2001:db8::1')).toEqual({
      ua: 'Chrome/131.0.0.0 [ip]', lang: 'en [email]', org: 'Org [ip]',
    });
  });

  it('projects addresses in individual relay fields without discarding the batch', () => {
    const ids = { vid: `cl_${'a'.repeat(24)}`, sid: `cs_${'a'.repeat(24)}`, net: `nh_${'a'.repeat(22)}` };
    const result = parseRelayCollect({ page: '/contact/alice%40example.test', events: [
      { type: 'click_target', data: { label: 'alice@example.test', target: 'button' } },
      { type: 'js_error', data: { message: 'Failed 192.0.2.3', line: 10 } },
    ] }, ids);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(JSON.stringify(result.value)).not.toMatch(/alice|192\.0\.2\.3/);
      expect(result.value.events).toHaveLength(2);
    }
  });
  it('scrubs common secrets and addresses while preserving grouping details', () => {
    expect(scrubErrorData({ message, source, line: 12 })).toEqual(clean);
    expect(scrubErrorText('JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.fakeSignatureForTesting')).toBe('JWT [token]');
    expect(scrubErrorText('hex 0123456789abcdef0123456789abcdef email alice%40example.test')).toBe('hex [token] email [email]');
    expect(scrubErrorText('URL https://example.test/a9B8c7D6e5F4g3H2i1J0k9L8==/resource')).toBe('URL https://example.test/[token]/resource');
    expect(scrubErrorText('TypeError: Cannot read properties of undefined')).toBe('TypeError: Cannot read properties of undefined');
    expect(scrubErrorText('Failed on [::ffff:192.0.2.20] loading /settings?token=secret#tab')).toBe('Failed on [ip] loading /settings?…');
    expect(scrubErrorText('Cannot read private member #state')).toBe('Cannot read private member #state');
  });

  let db: Db;
  let collect: ReturnType<typeof createCollectHandler>;
  let key: string;
  beforeAll(async () => {
    db = await createPgliteDb();
    await migrate(db);
    collect = createCollectHandler({ db });
    await createSite(db, { id: 'native', hosts: ['native.example'] });
    await createSite(db, { id: 'relay', hosts: ['relay.example'], settings: { ingest: 'relay' } });
    key = await issueServerKey(db, 'relay');
  });
  afterAll(async () => { vi.unstubAllGlobals(); await db.close(); });

  it('stores identical scrubbed data from native, relay SDK, direct relay and authenticated server ingest', async () => {
    const endpoint = 'https://collector.example/api/collect';
    const body = { vid: 'visitor-123', sid: 'session-123', page: '/', events: [{ type: 'js_error', seq: 1, data: { message, source, line: 12 } }] };
    const native = await collect(new Request(endpoint, { method: 'POST', headers: { origin: 'https://native.example' }, body: JSON.stringify(body) }), { ip: '198.51.100.20' });
    expect(native.status).toBe(204);
    vi.stubGlobal('fetch', (url: URL, init: RequestInit) => collect(new Request(url, init)));
    const relay = createRelay({ url: endpoint, site: 'relay', serverKey: key, dailySalt: () => Buffer.alloc(32, 3) });
    expect(await relay.forward(JSON.stringify(body), { ip: '198.51.100.21', userAgent: 'Test/1.0' })).toEqual({ sent: true });
    const direct = await collect(new Request(`${endpoint}?kind=relay`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ site: 'relay', ids: { vid: `cl_${'a'.repeat(24)}`, sid: `cs_${'a'.repeat(24)}`, net: `nh_${'a'.repeat(22)}` }, body }) }));
    expect(direct.status).toBe(204);
    const server = await collect(new Request(`${endpoint}?kind=server`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ events: [{ name: 'js_error', props: { message, source, line: 12 } }] }) }));
    expect(server.status).toBe(200);
    const rows = (await db.query<{ data: unknown }>("SELECT data FROM events WHERE type='js_error'")).rows;
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row.data).toEqual(clean);
  });
});
