# Relay sites

Use a relay site when anonymous marketing pages share an origin with a signed-in product. The tracker sends analytics through the host’s existing telemetry endpoint. The host decides which requests qualify and forwards only anonymous public-page traffic to Dossier.

## Set up the site

```sh
npx dossier migrate
npx dossier site add marketing --hosts www.example.com ingest=relay \
  'paths={"allow":["/","/pilot","/blog/**"],"deny":["/blog/internal/**"]}'
npx dossier site key marketing
npx dossier site token marketing --read --label host-dashboard
```

Store the `dsk_` key in the host’s telemetry backend. Store the separate `dsr_` token in the host’s authenticated dashboard backend. In the browser, use `initDossier({ persist: 'none', transport })` on eligible pages. The transport receives the tracker body and `{ beacon }`. Send it through your existing endpoint, including the same credentials your endpoint uses to exclude signed-in traffic, and use `keepalive` when `beacon` is true. Replay, fingerprinting and chat text capture are disabled.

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
      paths: { allow: ['/', '/pilot', '/blog/**'], deny: ['/blog/internal/**'] },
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

Resolve authentication before forwarding. Keep host account identifiers and personal data out of URLs, referrers, error strings and custom event properties. Treat the transport and relay as best-effort analytics. `forward()` returns `{ sent, reason? }`, refuses redirects, and retries a 5xx response once within the same timeout. Record failure counts without recording request bodies.

## Daily salt and network enrichment

Use `crypto.randomBytes(32)` to create one secret per site and UTC day. Atomically get or create today's salt in a host-owned store so all function instances use the same bytes. The SDK calls `dailySalt(utcDay)` for today and yesterday. Return a 32-byte `Buffer` for a stored salt and `null` when yesterday's entry is absent. Look up yesterday's salt without creating it. Expire stored and cached copies once their UTC day is older than yesterday. If the provider fails or today's salt is missing, the SDK drops the beacon. Dossier never receives the salts.

The SDK derives fresh visitor and network hashes each UTC day. When yesterday's salt is available, it also sends yesterday's visitor ID. The collector can reuse that visitor on the same site and keep its active session across midnight. When the earlier session has expired, a new 30-minute bucket starts under the same visitor. Network hashes still rotate at midnight. Named sites use the site ID as their hash scope. For the special `default` site, pass the tracked page’s trusted host as `meta.host` when it differs from the collector host.

The only application request headers are `Authorization: Bearer <server key>` and `Content-Type: application/json`. The SDK posts to `?kind=relay` with `{ site, ids: { vid, sid, net }, previousVid?, enrich, ua, lang, body }`. The body contains tracker analytics with relay-derived identity. Session cookies, fingerprints, tracked links and raw visitor IDs are stripped, and page-view nonces are rekeyed. The user agent and language are bounded body fields. Relay collection keeps built-in tracker fields and custom event counts. It drops arbitrary custom properties, scrubs error strings and refuses literal IP or email addresses in the remaining tracker fields.

By default, `enrich.prefix` contains the IPv4 `/24` or IPv6 `/48`. Dossier uses it in memory for the local ASN lookup and stores only the result. To keep the prefix on the host too, supply `asnLookup` with a 0.4 ASN table, its binary data, or a lookup function. You can also pass `meta.enrich` with `{ asn, org, country }`. The raw IP, cookies, visitor request headers and the host’s user IDs stay on the host.

## Path policy and dashboard access

Set `paths` on the Dossier site as well as the SDK. Paths are case-sensitive and matched without the query string or fragment. `*` matches within one path segment. `**` as a segment matches any number of segments. A deny match wins, and supplying `allow` means a path must match it. With a policy active, all ingest kinds require a page. A backend batch can store its allowed records and drop the rest.

Relay sites accept `kind=server` and `kind=message` with the site’s server key. Omit raw IPs. Metadata-only messages can carry a topic or delivery state. Contact fields and free-text message content require `relay_messages=true`.

Send the dashboard backend’s `dsr_` token as a bearer on `GET` or `POST` to `/api/admin?api=analytics.site`, another supported `analytics.*` route, `api=sites` or `api=deploys`. Put query parameters in the URL. The token’s site is implicit, and specifying another site returns 403. Dossier audits the label as `read-token:<label>`. Each site has one read token. Use `--rotate` to replace it or `--revoke` to remove it. Cloudflare Access can continue to authenticate human dashboard users.

See [isolated instances](self-host.md#isolated-instances-for-relay-sites) for network access and [what Dossier collects](privacy.md) for stored fields.
