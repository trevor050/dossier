# Relay sites

Use a relay site when anonymous marketing pages share an origin with a signed-in product. The tracker sends analytics through the host’s existing telemetry endpoint. The host decides which requests qualify and forwards only anonymous public-page traffic to Dossier.

## Set up the site

```sh
npx dossier migrate
npx dossier site add marketing --hosts www.example.com ingest=relay \
  'paths={"allow":["/","/pricing","/blog/**"],"deny":["/blog/internal/**"]}'
npx dossier site key marketing
npx dossier site token marketing --read --label host-dashboard
```

Store the `dsk_` key in the host’s telemetry backend. A server key is `dsk_` followed by 43 URL-safe base64 characters (`/^dsk_[\w-]{43}$/`); anything else makes `forward()` return `{ sent: false, reason: 'invalid', detail: 'server_key' }`. Store the separate `dsr_` token in the host’s authenticated dashboard backend. `dossier site key <id> --json` and `dossier site token <id> --read --json` print them once and are idempotent afterwards.

In the browser, use `initDossier({ transport })` on eligible pages. Transport forces cookieless collection and disables persistent IDs, replay, fingerprinting and chat text capture. The hook receives the tracker body (a JSON string) and `{ beacon }`. Send it through your existing endpoint, including the same credentials your endpoint uses to exclude signed-in traffic, and use `keepalive` when `beacon` is true.

The transport resolves with `{ ok, json? }` or `null`. The tracker never retries and never reads the result of an ordinary send: `null`, a rejection and `{ ok: false }` all mean the batch is dropped, which is the right outcome for refused or ineligible traffic. The only answer it reads is a link check, which relay sites never make because transport mode stores no ids. Resolve quickly (after the host endpoint answers, not after Dossier does) so page unloads are not delayed.

## Forward from a CommonJS Cloud Function

The SDK is ESM and supports Node 20.19+. Import it with `await import()` from CommonJS. The example shows the Dossier branch inside an existing telemetry handler. The host-specific helpers stand for your existing request limits, verified identity checks and trusted client IP extraction.

```js
const { onRequest } = require('firebase-functions/v2/https');
const { readAnonymousAnalytics, getDailyRelaySalt } = require('./telemetry-host.cjs');

let relay;
async function getRelay() {
  if (!relay) {
    const { createRelay } = await import('@trevor050/dossier/relay');
    relay = createRelay({
      url: process.env.DOSSIER_COLLECT_URL,
      serverKey: process.env.DOSSIER_SERVER_KEY,
      site: 'marketing',
      dailySalt: getDailyRelaySalt,
      paths: { allow: ['/', '/pricing', '/blog/**'], deny: ['/blog/internal/**'] },
      timeoutMs: 1500,
    });
  }
  return relay;
}

exports.telemetry = onRequest({ secrets: ['DOSSIER_SERVER_KEY'] }, async (req, res) => {
  const eligible = await readAnonymousAnalytics(req);
  if (eligible) {
    const { bodyText, ip } = eligible;
    await (await getRelay()).forward(bodyText, {
      ip,
      userAgent: req.get('user-agent'),
      acceptLanguage: req.get('accept-language'),
      gpc: req.get('sec-gpc'),
      dnt: req.get('dnt'),
    });
  }
  res.status(204).end();
});
```

Resolve authentication before forwarding. Keep host account identifiers and personal data out of URLs, referrers, error strings and custom event properties. `forward()` returns `{ sent, reason? }`, refuses redirects, and retries once on 5xx or 429 within the same timeout. A 429 retry waits 100 ms. When `reason` is `'invalid'`, the result includes a machine-readable `detail` such as `body_json`, `body_ids`, or `content_type`. Relay validation failures from the collector use JSON with `error: 'invalid'` and a `detail` such as `ids` or `enrichment`. Record failure counts without recording request bodies.

### Test the relay by hand

`dossier verify --site <id> --json` with `DOSSIER_SERVER_KEY` set sends a complete test visit through `createRelay` and deletes it afterwards; use it first. To exercise your own forwarding code, call `forward()` with the smallest body the collector stores, one landing (`visit`) event:

<!-- minimal-body -->
```js
const body = JSON.stringify({
  vid: 'manual-test-visitor',
  sid: 'manual-test-session',
  page: '/pricing',
  events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0, data: { path: '/pricing', title: 'Pricing' } }],
});
const result = await relay.forward(body, {
  ip: '192.0.2.10', // a documentation address, never a real visitor
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
// { sent: true }
```

- `vid` and `sid` are 6 to 128 characters of `A-Z a-z 0-9 _ -` (`detail: 'body_ids'` otherwise). The SDK replaces them with relay-derived ids, so any valid value works.
- `page` must pass the path policy (`reason: 'path'` otherwise) and is where the visit lands. A `ts` older than a day or more than five minutes ahead is replaced by the arrival time.
- Use a browser user agent: tool user agents (curl, headless browsers) are stored as bot visits, which the dashboard hides by default.
- The visit shows under the site's visits within a few seconds and stays until retention prunes it (`verify` deletes its own), so send hand-made visits to a staging site when that matters.

### Invoke a Cloud Run service that requires IAM

Grant the telemetry backend’s runtime service account `roles/run.invoker` on the Dossier service. Install `google-auth-library` v10 or later in the host backend and use the service’s Cloud Run URL as the ID token audience, without the collector path. The client uses the runtime’s Application Default Credentials and refreshes its token when needed. [Cloud Run service-to-service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

In the CommonJS example, create an ID token client inside `getRelay()` and keep it in the relay’s header provider.

```js
const { GoogleAuth } = require('google-auth-library');

// Inside getRelay(), in the initialization block.
const { createRelay } = await import('@trevor050/dossier/relay');
const idClient = await new GoogleAuth().getIdTokenClient(process.env.DOSSIER_RUN_URL);
relay = createRelay({
  url: process.env.DOSSIER_COLLECT_URL,
  serverKey: process.env.DOSSIER_SERVER_KEY,
  site: 'marketing',
  dailySalt: getDailyRelaySalt,
  paths: { allow: ['/', '/pricing', '/blog/**'], deny: ['/blog/internal/**'] },
  headers: async () => {
    const authorization = (await idClient.getRequestHeaders()).get('authorization');
    if (!authorization) throw new Error('Missing Cloud Run ID token');
    return { Authorization: authorization };
  },
});
```

The SDK calls `headers` for each attempt and sends the configured `serverKey` in `X-Dossier-Key` when the provider sets `Authorization`. The provider can return its own `X-Dossier-Key` explicitly. Dossier gives that header precedence when both credentials are present. The same two-header setup works for direct `kind=server` and `kind=message` requests.

Header names are case insensitive. The SDK rejects any `Content-Type` entry in the provider. Supply only service credentials and other host-owned headers. An optional `fetch` option accepts a Fetch-compatible implementation that honors the supplied abort signal and redirect policy.

## Daily salt and network enrichment

Use `crypto.randomBytes(32)` to create one secret per site and UTC day. Atomically get or create today's salt in a host-owned store so all function instances use the same bytes. The SDK calls `dailySalt(utcDay)` for today and yesterday, with `utcDay` as a `YYYY-MM-DD` string. Return a 32-byte `Buffer` for a stored salt and `null` when yesterday's entry is absent. Look up yesterday's salt without creating it. Expire stored and cached copies once their UTC day is older than yesterday. If the provider fails or today's salt is missing, the SDK drops the beacon. Dossier never receives the salts.

The SDK derives fresh visitor and network hashes each UTC day. When yesterday's salt is available, it also sends yesterday's visitor ID. The collector reuses yesterday's ID only to continue a cookieless session on the same site with activity less than 30 minutes ago. A half-hour bucket supplies the fallback session ID when no session is active. Network hashes rotate at midnight. Named sites use the site ID as their hash scope and can omit `meta.host`. The `default` site requires it. Any supplied host or HTTP(S) origin must match the site's configured host list. Default ports are normalized.

By default, the SDK sends `Authorization: Bearer <server key>` and `Content-Type: application/json`. A configured `headers` provider can add outbound service headers. The SDK posts to `?kind=relay` with `{ site, ids: { vid, sid, net }, previousVid?, host?, enrich, ua, lang, body }`. The body contains tracker analytics with relay-derived identity. Session cookies, fingerprints, tracked links and raw visitor IDs are stripped, and page-view nonces are rekeyed. Relay collection keeps built-in tracker fields and custom event counts. It drops arbitrary custom properties and scrubs literal IP and email addresses from fields. The SDK strips referrer queries and fragments. The collector drops denied same-host referrers and stores only the origin of other referrers. The relay limit defaults to 6,000 requests per server key per minute per process. Set `DOSSIER_RELAY_RATE_LIMIT` to override it.

By default, `enrich.prefix` contains the IPv4 `/24` or IPv6 `/48`. Dossier uses it in memory for the local ASN lookup and stores only the result. To keep the prefix on the host too, supply `asnLookup` with a 0.4 ASN table, its binary data, or a lookup function. You can also pass `meta.enrich` with `{ asn, org, country }`. The raw IP, cookies, visitor request headers and the host’s user IDs stay on the host.

## Path policy and dashboard access

Set `paths` on the Dossier site as well as the SDK. Paths are matched case-insensitively, with query strings, fragments, and semicolon parameters excluded. `*` matches within one path segment. `**` as a segment matches any number of segments. A deny match wins, and supplying `allow` means a path must match it. A robots.txt-style prefix (`/admin` also covering `/admin-console` and `/admin/users`) is two rules: `/admin*` and `/admin*/**`. Rules are refused (by `dossier validate`, `dossier site apply` and the SDK, which answers `detail: 'paths'`) when they contain `?`, `#`, `%`, a backslash, a `.` or `..` segment, or `**` inside a segment. With a policy active, tracker, replay and chat requests require a page. Authenticated server events and messages with no page are accepted. Backend batch responses include `rejected` when the path policy drops any records.

Relay sites accept `kind=server` and `kind=message` with the site’s server key. Omit raw IPs. Metadata-only messages can carry a topic or delivery state. Contact fields and free-text message content require `relay_messages=true`.

Send the dashboard backend’s `dsr_` token as a bearer on `GET` or `POST` to `/api/admin?api=<route>`. Put query parameters in the URL. A read token reaches exactly these routes (exported as `READ_TOKEN_ROUTES` from `@trevor050/dossier/routes`, a dependency-free subpath, so a host proxy can allow the same set without loading the server; a test keeps this list, the export and the routes the embed calls in step):

`analytics.site`, `analytics.compare`, `analytics.brief`, `analytics.visits`, `analytics.segments`, `analytics.flows`, `analytics.attention`, `analytics.actions`, `analytics.overview`, `analytics.acquisition`, `analytics.content`, `analytics.page`, `analytics.behavior`, `analytics.funnels`, `analytics.audience`, `analytics.quality`, `analytics.live`, `analytics.pulse`, `sites`, `deploys`, and the metrics module reads `metrics.registry`, `metrics.series`, `metrics.breakdown`, `signals.list` and `boards` (404 while the site's metrics module is off).

Every other route, any `asset`, and any request naming another site answer 403. The token’s site is implicit. Dossier audits the label as `read-token:<label>`. Each site has one read token. Use `--rotate` to replace it or `--revoke` to remove it. Cloudflare Access can continue to authenticate human dashboard users.

See [isolated instances](self-host.md#isolated-instances-for-relay-sites) for network access, [what Dossier collects](privacy.md) for stored fields per privacy mode, [presets](presets.md) for the `product` preset, [embedding](embed.md) for mounting analytics with a read token, and [metrics](metrics.md) for backend aggregates.
