import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRelay, type RelayOptions } from '../src/relay.js';
import { encodeIpOrg } from '../src/server/asn.js';

const body = JSON.stringify({ vid: 'browser-visitor', sid: 'browser-session', scid: 'browser-cookie', fpid: 'browser-fingerprint',
  ref_tag: 'private-link', page: '/pilot', ip: '203.0.113.42', user_id: 'private-account', events: [{ type: 'visit' }] });
const visitor = { ip: '203.0.113.42', userAgent: 'Example browser', acceptLanguage: 'fr-CA', now: new Date('2026-03-01T23:59:59Z') };
const config = (patch: Partial<RelayOptions> = {}): RelayOptions => ({
  url: 'https://collector.example/api/collect?x=1', site: 'example', serverKey: `dsk_${'x'.repeat(43)}`,
  dailySalt: async () => Buffer.alloc(32, 5), ...patch,
});

afterEach(() => vi.unstubAllGlobals());

describe('relay SDK', () => {
  it('sends only relay headers and server-derived visitor, session and network IDs', async () => {
    const fetch = vi.fn(async (_url: URL, _opts: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const salt = vi.fn(config().dailySalt);
    expect(await createRelay(config({ dailySalt: salt })).forward(body, visitor)).toEqual({ sent: true });
    expect(salt).toHaveBeenCalledWith('2026-03-01');
    const [url, request] = fetch.mock.calls[0]!;
    expect(url.href).toBe('https://collector.example/api/collect?x=1&kind=relay');
    expect(request).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(Object.fromEntries(new Headers(request.headers))).toEqual({
      authorization: `Bearer ${config().serverKey}`, 'content-type': 'application/json',
    });
    const wire = JSON.parse(String(request.body));
    expect(wire).toMatchObject({ site: 'example',
      enrich: { prefix: '203.0.113.0/24' }, ua: visitor.userAgent, lang: visitor.acceptLanguage });
    expect(wire.ids).toEqual({ vid: expect.stringMatching(/^cl_/), sid: expect.stringMatching(/^cs_/), net: expect.stringMatching(/^nh_/) });
    expect(wire.body).toMatchObject({ vid: wire.ids.vid, sid: wire.ids.sid, page: '/pilot' });
    for (const secret of [visitor.ip, 'browser-', 'private-link', 'private-account']) expect(String(request.body)).not.toContain(secret);
  });

  it('honors GPC and DNT before resolving a salt or making a request', async () => {
    const fetch = vi.fn();
    const dailySalt = vi.fn(config().dailySalt);
    vi.stubGlobal('fetch', fetch);
    const relay = createRelay(config({ dailySalt }));
    expect(await relay.forward(body, { ...visitor, gpc: '1' })).toEqual({ sent: false, reason: 'gpc' });
    expect(await relay.forward(body, { ...visitor, dnt: true })).toEqual({ sent: false, reason: 'dnt' });
    expect(dailySalt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('applies both wildcard types, denies before allowing and rejects traversal aliases', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const dailySalt = vi.fn(config().dailySalt);
    vi.stubGlobal('fetch', fetch);
    const relay = createRelay(config({ dailySalt, paths: { allow: ['/', '/blog/**', '/docs/*'], deny: ['/blog/private/**'] } }));
    const at = (page: string, extra = {}) => relay.forward(JSON.stringify({ ...JSON.parse(body), page, ...extra }), visitor);
    for (const page of ['/school', '/blog/private', '/blog/deep/../private/x', '/blog%2Fprivate/x', '/docs/a/b']) {
      expect(await at(page), page).toEqual({ sent: false, reason: 'path' });
    }
    expect(await at('/blog', { summary: { pages: ['/blog', '/school'] } })).toEqual({ sent: false, reason: 'path' });
    expect(dailySalt).not.toHaveBeenCalled();
    for (const page of ['/', '/blog', '/blog/deep/post?utm_source=example', '/docs/intro/']) expect(await at(page)).toEqual({ sent: true });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('fails closed on missing, malformed or rejected salts and invalid tracker input', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const failure = createRelay(config({ dailySalt: async () => { throw new Error('salt unavailable'); } }));
    expect(await failure.forward(body, visitor)).toEqual({ sent: false, reason: 'salt' });
    expect(await createRelay(config({ dailySalt: () => Buffer.alloc(0) })).forward(body, visitor)).toEqual({ sent: false, reason: 'salt' });
    const invalidBodies = [
      ['{', 'body_json'], ['[]', 'body_shape'], ['{}', 'body_ids'], ['a'.repeat(65_537), 'body_size'],
      [JSON.stringify({ ...JSON.parse(body), internal: true }), 'internal'],
    ] as const;
    for (const [value, detail] of invalidBodies) expect(await failure.forward(value, visitor)).toEqual({ sent: false, reason: 'invalid', detail });
    expect(await failure.forward(body, { ...visitor, ip: 'not an IP' })).toEqual({ sent: false, reason: 'invalid', detail: 'ip' });
    expect(await createRelay(config({ serverKey: 'bad-key' })).forward(body, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'server_key' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requests the two UTC salts and keeps forwarding when prior history is absent', async () => {
    const fetch = vi.fn(async (_url: URL, _opts: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const dailySalt = vi.fn((day: string) => day === '2026-03-01' ? Buffer.alloc(32) : null);
    expect(await createRelay(config({ dailySalt })).forward(body, visitor)).toEqual({ sent: true });
    expect(dailySalt.mock.calls).toEqual([['2026-03-01'], ['2026-02-28']]);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).not.toHaveProperty('previousVid');

    const unavailable = createRelay(config({ dailySalt: (day) => {
      if (day === '2026-02-28') throw new Error('salt store unavailable');
      return Buffer.alloc(32);
    } }));
    expect(await unavailable.forward(body, visitor)).toEqual({ sent: false, reason: 'salt' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('drops unknown properties and scrubs literal personal addresses without losing tracker events', async () => {
    const fetch = vi.fn(async (_url: URL, _opts: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const relay = createRelay(config());
    const input = JSON.parse(body);
    const data = { userId: 'private-account', email: 'person@example.test', ip: visitor.ip };
    expect(await relay.forward(JSON.stringify({ ...input, client: data, events: [{ type: 'custom', data }] }), visitor)).toEqual({ sent: true });
    expect(String(fetch.mock.calls[0]![1].body)).not.toMatch(/private-account|person@example\.test|203\.0\.113\.42/);
    const titles = ['person%40example.test', visitor.ip, '2001:db8::a', 'Step::add'];
    const events = titles.map((title) => ({ type: 'visit', data: { title } }));
    expect(await relay.forward(JSON.stringify({ ...input, events }), visitor)).toEqual({ sent: true });
    const projected = JSON.parse(String(fetch.mock.calls[1]![1].body)).body.events;
    expect(projected.map((event: { data: { title: string } }) => event.data.title)).toEqual(['[email]', '[ip]', '[ip]', 'Step::add']);
  });

  it('requires a trusted source for the default site and canonicalizes default ports', async () => {
    const fetch = vi.fn(async (_url: URL, _opts: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const relay = createRelay(config({ site: 'default' }));
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'host' });
    expect(await relay.forward(body, { ...visitor, host: 'https://not-a-host.example/private' })).toEqual({ sent: false, reason: 'invalid', detail: 'host' });
    expect(fetch).not.toHaveBeenCalled();
    for (const host of ['BROWSER.example:443', 'browser.example:80', 'https://browser.example', 'http://browser.example:80']) {
      expect(await relay.forward(body, { ...visitor, host })).toEqual({ sent: true });
    }
    const wire = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(new Set(wire.map((entry) => entry.ids.vid)).size).toBe(1);
    expect(wire.map((entry) => entry.host)).toEqual(['https://browser.example', 'http://browser.example', 'https://browser.example', 'http://browser.example']);
  });

  it('checks the tracker body size after relay projection', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const input = JSON.stringify({ ...JSON.parse(body), events: [{ type: 'visit', data: { title: '::1 '.repeat(14_500) } }] });
    expect(Buffer.byteLength(input)).toBeLessThan(65_536);
    expect(await createRelay(config()).forward(input, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'body_size' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('scopes projected pageview IDs to the site across server key rotation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }));
    const input = JSON.stringify({ ...JSON.parse(body), summary: { pageview_id: 'pageview-nonce' },
      events: [{ type: 'pageview', data: { pvid: 'pageview-nonce' } }] });
    const options = [{}, { serverKey: `dsk_${'y'.repeat(43)}` }, { site: 'another-site' }];
    for (const patch of options) {
      expect(await createRelay(config({ ...patch, fetch })).forward(input, visitor)).toEqual({ sent: true });
    }
    const projected = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).body);
    const [first, rotated, otherSite] = projected.map((body) => {
      expect(body.summary.pageview_id).toBe(body.events[0].data.pvid);
      return body.summary.pageview_id;
    });
    expect(first).toMatch(/^pv_/);
    expect(rotated).toBe(first);
    expect(otherSite).not.toBe(first);
  });

  it('accepts a 0.4 ASN table or explicit enrichment without forwarding a prefix', async () => {
    const fetch = vi.fn(async (_url: URL, _opts: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const asnLookup = encodeIpOrg([{ start: visitor.ip, end: visitor.ip, asn: 64507, name: 'Example Network' }]);
    const relay = createRelay(config({ asnLookup }));
    expect(await relay.forward(body, visitor)).toEqual({ sent: true });
    expect(await relay.forward(body, { ...visitor, enrich: { asn: 42, country: 'ca' } })).toEqual({ sent: true });
    const enrichment = fetch.mock.calls.map(([, request]) => JSON.parse(String(request.body)).enrich);
    expect(enrichment).toEqual([{ asn: 64507, org: 'Example Network' }, { asn: 42, country: 'CA' }]);
  });

  it('refuses redirects over real HTTP without attempting the destination', async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? '');
      req.resume();
      if (req.url?.startsWith('/collect')) res.writeHead(307, { location: '/other' }).end();
      else res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const url = `http://127.0.0.1:${address.port}/collect`;
      expect(await createRelay(config({ url })).forward(body, visitor)).toEqual({ sent: false, reason: 'http' });
      expect(hits).toEqual(['/collect?kind=relay']);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('retries exactly once on 5xx and never throws on a network error', async () => {
    const fetch = vi.fn<(_url: URL, _opts: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const relay = createRelay(config());
    expect(await relay.forward(body, visitor)).toEqual({ sent: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![1]).toEqual(fetch.mock.calls[1]![1]);
    fetch.mockClear().mockResolvedValue(new Response(null, { status: 503 }));
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'http' });
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockClear().mockRejectedValue(new Error('offline'));
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'http' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('merges fresh IAM credentials on each attempt using the supplied fetch', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const headers = vi.fn<NonNullable<RelayOptions['headers']>>()
      .mockReturnValueOnce({ Authorization: 'Bearer first-id-token', 'X-Request-Source': 'host' })
      .mockResolvedValueOnce({ authorization: 'Bearer second-id-token', 'x-request-source': 'host' });
    expect(await createRelay(config({ fetch, headers })).forward(body, visitor)).toEqual({ sent: true });
    expect(globalFetch).not.toHaveBeenCalled();
    expect(headers.mock.calls).toEqual([[], []]);
    expect(fetch.mock.calls.map(([, init]) => Object.fromEntries(new Headers(init?.headers)))).toEqual(
      ['first-id-token', 'second-id-token'].map((token) => ({
        authorization: `Bearer ${token}`, 'x-dossier-key': config().serverKey,
        'content-type': 'application/json', 'x-request-source': 'host',
      })),
    );
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
  });

  it('refuses reserved or malformed headers without sending the request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const forbidden = createRelay(config({ fetch, headers: () => ({ 'CoNtEnT-TyPe': 'application/json' }) }));
    expect(await forbidden.forward(body, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'content_type' });
    const rejected = createRelay(config({ fetch, headers: async () => { throw new Error('provider failed'); } }));
    expect(await rejected.forward(body, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'headers' });
    const malformed = createRelay(config({ fetch, headers: () => ({ 'X-Request-Source': 'line\nbreak' }) }));
    expect(await malformed.forward(body, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'headers' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the same timeout for a pending header provider and skips fetch when it resolves late', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    let finishHeaders!: (headers: Record<string, string>) => void;
    const headers = vi.fn(() => new Promise<Record<string, string>>((resolve) => { finishHeaders = resolve; }));
    const relay = createRelay(config({ fetch, headers, timeoutMs: 25 }));
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'timeout' });
    expect(headers).toHaveBeenCalledOnce();
    finishHeaders({ Authorization: 'Bearer late-id-token' });
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('surfaces recognized collector validation details and ignores unrelated error bodies', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'invalid', detail: 'ids' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: 'invalid', detail: 'unexpected response' }, { status: 400 }))
      .mockResolvedValueOnce(new Response('Bad gateway request', { status: 400 }));
    const relay = createRelay(config({ fetch }));
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'invalid', detail: 'ids' });
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'http' });
    expect(await relay.forward(body, visitor)).toEqual({ sent: false, reason: 'http' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('waits before retrying a 429 and shares the original timeout', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(async () => new Response(null, { status: 429 })).mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetch);
      const result = createRelay(config()).forward(body, visitor);
      await vi.advanceTimersByTimeAsync(99);
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ sent: true });
      expect(fetch).toHaveBeenCalledTimes(2);
      fetch.mockClear();
      const expired = createRelay(config({ timeoutMs: 50 })).forward(body, visitor);
      await vi.advanceTimersByTimeAsync(150);
      expect(await expired).toEqual({ sent: false, reason: 'timeout' });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds both attempts and slow salt providers with one timeout', async () => {
    const fetch = vi.fn<(_url: URL, _opts: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetch);
    expect(await createRelay(config({ timeoutMs: 25 })).forward(body, visitor)).toEqual({ sent: false, reason: 'timeout' });
    expect(fetch.mock.calls.map(([, init]) => init.signal?.aborted)).toEqual([true, true]);
    fetch.mockClear();
    let resolveSalt!: (salt: Buffer) => void;
    const dailySalt = () => new Promise<Buffer>((resolve) => { resolveSalt = resolve; });
    expect(await createRelay(config({ timeoutMs: 25, dailySalt })).forward(body, visitor)).toEqual({ sent: false, reason: 'timeout' });
    resolveSalt(Buffer.alloc(32));
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });
});
