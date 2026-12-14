# Recipe: a product with a backend

A web product with public marketing pages and a signed-in app. Public-page visits are relayed through the product's own backend (the browser never talks to Dossier, and no IP is stored), the backend sends aggregate metrics and events (signups, active users, deploys), boards chart them, and the analytics are embedded inside the product's admin area behind its own login. Dossier runs on Cloud Run with Cloud SQL; any Docker host with Postgres works the same way.

Preset `product`: `ingest: relay`, `persist: none`, `ip_storage: none`, path allow-list, metrics and boards.

## 1. Install and write the config

```sh
npm install https://github.com/trevor050/dossier/releases/download/v0.6.1/trevor050-dossier-0.6.1.tgz
npx dossier init --preset product --site app --host www.example.com --public-paths "/,/pricing,/blog/**" --timezone UTC --json
```

This writes `dossier/site.json`, `dossier/metrics.json` (starter metrics `signups` and `active_users`, signal kind `deploy`) and `dossier/boards.json` (a `product` board).

`--public-paths` is the allow-list: only these pages are ever stored, so signed-in routes stay out even when the tracker runs on them. A robots.txt-style prefix (`/docs` covering `/docs-v2` and `/docs/intro`) is two rules: `/docs*` and `/docs*/**`.

Check: `npx dossier validate dossier/*.json --json` exits 0.

## 2. Map the product's facts

Replace the starter metrics with what the backend already knows. Each metric is a number per time bucket; each signal is an event worth marking on a chart.

| In the codebase | Becomes |
|---|---|
| Account creation handler | sum metric `signups`, dimension `plan` with its values |
| Nightly job that counts active users | gauge metric `active_users` |
| Billing webhook | sum metric `mrr_change` in the currency's smallest unit, or a decimal string |
| CI deploy step | signal kind `deploy` with a title template |
| Incident tooling | signal kind `incident` with `key` and `state: open/resolved` |

Metrics that describe people take `k` (for example `"k": 5`): any value from fewer than k contributors is suppressed. Every dimension of a k metric lists its `values`. docs/metrics.md has the registry fields; `npx dossier schema metrics` prints the schema.

Check: `npx dossier validate dossier/metrics.json dossier/boards.json --json` exits 0. Boards are checked against the sibling `metrics.json`, so a panel naming a metric that does not exist fails here.

## 3. Try it locally first

The whole flow runs on an embedded database, no Postgres needed:

```sh
export DATABASE_URL=pglite:./.dossier/db  DOSSIER_ADMIN_TOKEN=$(npx dossier token)
npx dossier migrate
npx dossier site apply --file dossier/site.json --json
npx dossier metrics define --site app --file dossier/metrics.json
npx dossier boards set --site app --file dossier/boards.json
export DOSSIER_SERVER_KEY=$(npx dossier site key app --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).server_key')
npx dossier verify --site app --in-process --json
```

Check: verify exits 0 with `verify.accepted`, `verify.stored` and `verify.metrics.stored` passing. It relays one synthetic visit through `createRelay`, sets one metric point under source `dossier-verify`, reads both back and deletes them.

PGlite serves one process at a time: stop `dossier serve` before running other commands on the same directory. Add `.dossier/` to `.gitignore`.

## 4. Run Dossier on Cloud Run

The repository's `Dockerfile` is the service image (self-host.md#docker-on-its-own). From a clone of the repository:

```sh
gcloud sql instances create dossier --database-version=POSTGRES_17 --tier=db-f1-micro --region=us-central1
gcloud sql databases create dossier --instance=dossier
gcloud run deploy dossier --source . --region=us-central1 \
  --add-cloudsql-instances=PROJECT:us-central1:dossier \
  --set-secrets=DATABASE_URL=dossier-database-url:latest,DOSSIER_ADMIN_TOKEN=dossier-admin-token:latest \
  --set-env-vars=DOSSIER_PUBLIC_URL=https://dossier-xyz.a.run.app --no-allow-unauthenticated
```

With `--no-allow-unauthenticated`, only the product's backend reaches Dossier: grant its service account `roles/run.invoker`, and send a Google ID token in `Authorization` with the server key in `X-Dossier-Key` (relay.md#invoke-a-cloud-run-service-that-requires-iam). Read-token calls send the Google token in `X-Serverless-Authorization` instead (self-host.md#isolated-instances-for-relay-sites).

Then, with `DATABASE_URL` pointing at Cloud SQL (through the Cloud SQL Auth Proxy) and `DOSSIER_PUBLIC_URL` set:

```sh
npx dossier migrate
npx dossier site apply --file dossier/site.json --json
npx dossier metrics define --site app --file dossier/metrics.json
npx dossier boards set --site app --file dossier/boards.json
npx dossier site key app --json                  # store server_key as the secret DOSSIER_SERVER_KEY
npx dossier site token app --read --label admin --json   # store token as the secret DOSSIER_READ_TOKEN
```

Check: `npx dossier doctor --site app --json` exits 0. `site.app.relay.paths` passes because the allow-list is set.

## 5. Relay public-page analytics

The tracker on public pages posts to the product's own endpoint (`initDossier({ transport })`), and the endpoint forwards with the relay SDK:

```js
import { createRelay } from '@trevor050/dossier/relay';

const relay = createRelay({
  url: process.env.DOSSIER_COLLECT_URL,           // https://dossier-xyz.a.run.app/api/collect
  serverKey: process.env.DOSSIER_SERVER_KEY,
  site: 'app',
  dailySalt: getDailySalt,                         // 32 random bytes per UTC day, shared by all instances
  paths: { allow: ['/', '/pricing', '/blog/**'] }, // same rules as the site config
  timeoutMs: 1500,
});

const result = await relay.forward(bodyText, { ip, userAgent, acceptLanguage, gpc, dnt });
// { sent: true } or { sent: false, reason, detail? }: count failures, never retry, never log the body
```

relay.md covers the daily salt store, the transport contract on the page and what the SDK strips.

Check: `npx dossier verify --site app --json` with `DOSSIER_SERVER_KEY` set passes `verify.accepted` and `verify.stored` (the test visit goes through `createRelay` to the deployed collector).

## 6. Send metrics and signals

```js
await fetch(`${process.env.DOSSIER_COLLECT_URL}?kind=metrics`, {
  method: 'POST',
  headers: { 'x-dossier-key': process.env.DOSSIER_SERVER_KEY, 'content-type': 'application/json' },
  body: JSON.stringify({ mode: 'set', source: 'nightly', points: [{ metric: 'active_users', at: new Date().toISOString(), value: count }] }),
  signal: AbortSignal.timeout(5000),
});
```

`set` replaces what that `source` sent for the bucket, so re-running a job never double counts. Signals go to `?kind=signals` (`{ "kind": "deploy", "title": "Release 1.4.0", "key": "release-1.4.0" }`; the `key` makes a retry update the same signal). Missing data stays missing on charts and is never drawn as zero.

Check: `npx dossier doctor --site app --json` shows `site.app.metrics.freshness` passing once each metric has data.

## 7. Embed the analytics

```js
import { mountDossier } from '@trevor050/dossier/embed';

mountDossier(document.getElementById('analytics'), {
  site: 'app',
  views: ['site'],
  fetcher: async (route, params) => {
    const res = await fetch(`/internal/dossier?${new URLSearchParams({ api: route, ...params })}`);
    if (!res.ok) throw Object.assign(new Error(res.statusText), { status: res.status });
    return res.json();
  },
});
```

The backend route behind `/internal/dossier` checks the product's own staff auth, allows only `READ_TOKEN_ROUTES` and the site, and forwards with `DOSSIER_READ_TOKEN`. embed.md has the full Express handler, theming and the route list.

Check: the admin page renders the Site view, and the proxy answers 403 for a route outside `READ_TOKEN_ROUTES`.
