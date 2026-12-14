---
name: dossier
description: Install, configure or check Dossier (@trevor050/dossier), self-hosted first-party web analytics with presets and server-enforced privacy modes (cookieless, relay, aggregate metrics, or named links). Use when adding Dossier or analytics with Dossier to a site or product, wiring its tracker, relay, server events, inbox forms, metrics or boards, or when a Dossier install needs doctor/verify.
---

# Install Dossier

A decision procedure. Each step names the command and the check that proves it; finish a step only when its check holds. The install commands (`init`, `migrate`, `validate`, `schema`, `site`, `doctor`, `verify`, `retention`) take `--json` and answer one object: `{"ok": true, ...}`, or `{"ok": false, "error": {"code", "message", "fix"}}`. `metrics define` and `boards set` print their stored counts as JSON without the envelope; their exit code is the signal. Apply the `fix` text as written. Exit codes: `0` done, `1` a check or the operation failed, `2` change the input (arguments or a config file), `3` the environment is not ready (no database, not migrated).

Docs ship in the package at `node_modules/@trevor050/dossier/docs/` (also `https://github.com/trevor050/dossier/tree/main/docs`); `dossier <command> --help` is always current.

## 1. Detect the stack

Read `package.json`, the framework config and the deploy config. Name three facts:

- **Pages**: static HTML or a static generator, Next.js, or a single-page app.
- **Backend**: none, serverless functions, or a long-running server; and whether it already has a telemetry or analytics endpoint.
- **Signed-in users**: whether public pages share an origin with a signed-in app.

Check: the three facts are written down with the file that shows each.

## 2. Pick the preset

| Preset | Pick when | Privacy | Ingest |
|---|---|---|---|
| `personal` | A personal or portfolio site; the owner sends links to named people | Named links (`persist: link`), heading sections | Browser |
| `business` | A business site with forms; leads, optional outreach | Cookieless, IPs truncated | Browser, plus server key for delivered forms |
| `product` | A product with a backend and signed-in users | Cookieless, no IPs; only anonymous public pages | Relay through the host backend, plus metrics |
| `analytics` | Visit analytics only: no named links, forms, outreach or backend | Instance defaults | Browser |

A site with signed-in users on the same origin is `product`, whatever its size: the relay keeps signed-in traffic out by construction. Full preset and module reference: `presets.md`. Check: one preset, with the fact from step 1 that decided it.

## 3. Pick hosting

| Hosting | Pick when | Collector URL |
|---|---|---|
| Vercel + Neon | The site already deploys on Vercel | `https://<site>/api/collect` (`init --vercel` adds `api/collect.ts` and `api/admin.ts`; `vercel integration add neon` creates the database) |
| Docker + Postgres | There is a server or VPS | `docker compose up -d` with the repo's `docker-compose.yml`; the container runs `serve --migrate` |
| Cloud Run + Cloud SQL | The backend runs on Google Cloud, typical for `product` | The repo's `Dockerfile` as a Cloud Run service (`serve --migrate`), `DATABASE_URL` pointing at Cloud SQL, IAM-only invocation; the backend sends a Google ID token in `Authorization` and the site key in `X-Dossier-Key` |
| Local trial | Before choosing, or to prove the config on this machine | `DATABASE_URL=pglite:./.dossier/db`, `npx dossier serve` on `http://localhost:8787/api/collect`, and the site's local address as its host with the port (`--host localhost:3000`). PGlite serves one process: stop `serve` before any other `dossier` command, and verify with `--in-process` |

Docs: `setup.md` (Vercel), `self-host.md` (Docker, Cloud Run as an isolated relay instance). Check: you can state the collector URL the deployment will have.

## 4. Install and write the config

```sh
npm install https://github.com/trevor050/dossier/releases/download/v0.6.1/trevor050-dossier-0.6.1.tgz   # latest release URL: setup.md#installing
npx dossier init --preset <preset> --site <id> --host <www.example.com> [--timezone <IANA zone>] [--public-paths "/,/pricing,/blog/**"] [--vercel] --json
```

`init` writes `dossier/site.json` (and for `product`, starter `dossier/metrics.json` and `dossier/boards.json`), never touches a database, and returns the remaining steps in `next`. Site ids are lowercase letters, digits and dashes. For `product`, pass `--public-paths` with the public pages only: anything outside them is dropped even if the host forwards it.

Check: exit 0 and `files` lists the config files.

## 5. Map the codebase into the config

Search the codebase for each source and record it in `dossier/site.json` (`settings`) or the metrics files. Names are the codebase's own; invent nothing.

| Found in the code | Becomes | Where |
|---|---|---|
| A form whose submission matters (contact, signup, quote) | A goal on its event name: the tracker's `form_submit`, or a `dossier.track('<name>')` call after the handler succeeds | `settings.goals = "<event>:<Label>,..."` |
| A form the backend actually delivers | A message the backend posts with the server key (`?kind=message`), shown in the inbox | backend code (inbox.md) |
| A fact only the backend knows (payment, booking, delivered email) | A server event (`?kind=server`), listed as a goal | backend code (setup.md#server-events), `settings.goals` |
| A number the backend can count (signups, active users, spend) | A metric point (`?kind=metrics`) | `dossier/metrics.json` (metrics.md) |
| Releases, incidents, outages | Signals (`?kind=signals`), conditions with `key` and `state` | `signal_kinds` in `dossier/metrics.json` |
| Pages a staff copy or demo host serves | `staff_hosts`, or `team: true` on that site | `settings` |

Every key and its allowed values: `dossier schema site-settings` (also `schemas/` in the package). Check:

```sh
npx dossier validate dossier/*.json --json
```

exits 0. A failure names the path (`/settings/goals`) and what is expected; fix the file and run it again.

## 6. Environment and database

Set where Dossier runs, and in `.env` for CLI commands:

- `DATABASE_URL`: Postgres 14+ (pooled on serverless). To try everything locally first: `DATABASE_URL=pglite:./.dossier/db` (embedded; add `.dossier/` to `.gitignore`). PGlite serves one process at a time: while `dossier serve` holds the directory, other commands cannot open it, and a process killed mid-write can leave it unreadable (delete it and migrate again).
- `DOSSIER_ADMIN_TOKEN`: 16+ characters; `npx dossier token` prints one.
- `DOSSIER_PUBLIC_URL`: the origin that serves `/api/admin`.

```sh
npx dossier migrate --json
npx dossier doctor --offline --json
```

Check: `database.url`, `database.reachable`, `database.migrations`, `auth.admin` and `env.public_url` are `pass`. Order on upgrades: migrate, then deploy.

## 7. Apply the config

```sh
npx dossier site apply --file dossier/site.json --json          # idempotent; re-run after every edit
npx dossier site key <id> --json                                # business, product: store server_key as the backend secret DOSSIER_SERVER_KEY
npx dossier metrics define --site <id> --file dossier/metrics.json   # product
npx dossier boards set --site <id> --file dossier/boards.json        # product
npx dossier site token <id> --read --label host-dashboard --json     # product, to embed analytics in the host app
```

Keys and tokens are printed once and stored hashed; a second run answers `"created": false`. Put them in the platform's secret store, never in the repository. Check: `site apply` answers `"action"` `created`, `updated` or `unchanged`.

## 8. Connect the pages

- **Browser ingest**: `npx dossier site show <id> --json` prints `collector.tracker_snippet`, the exact `<script>` for the site's privacy mode. Put it in the shared layout, before other analytics. Bundled apps call `initDossier()` from `@trevor050/dossier/client` with the same options. A client-rendered 404 page calls `dossier.notFound()`.
- **Relay ingest** (`product`): in the backend's existing telemetry endpoint, after it has excluded signed-in traffic, call `createRelay({ url, serverKey, site, dailySalt, paths }).forward(bodyText, { ip, userAgent, acceptLanguage, gpc, dnt })` from `@trevor050/dossier/relay`. On public pages call `initDossier({ transport })` so the tracker posts to that endpoint. relay.md has the salt store and the Cloud Run variant.
- **Embed** (optional): `mountDossier()` from `@trevor050/dossier/embed`, data through a backend proxy holding the read token (embed.md).

Check: a page load shows a request to the collector (browser) or to the host endpoint (relay) in the network panel, with no CSP error in the console.

## 9. Deploy, then doctor

Deploy with the environment from step 6, then:

```sh
npx dossier doctor --site <id> --json
```

Doctor reads `DOSSIER_COLLECT_URL`, else derives the collector from `DOSSIER_PUBLIC_URL`, and probes it: the tracker script, CORS for each host, each page's CSP. It loads the root of each host; `--page-url http://localhost:3000/contact` probes a specific page instead. `info` lines such as `site.<id>.upgrade.privacy` list behavior that changed in 0.6; read them, nothing needs fixing. Check: exit 0. Each failed check carries a `fix`; apply it and run doctor again. `warn` lines (no path policy on a relay site, a metric never received) are worth fixing before calling the install done.

## 10. Verify end to end

```sh
DOSSIER_SERVER_KEY=dsk_... npx dossier verify --site <id> --json
```

Sends one synthetic visit to the deployed collector (through the relay SDK on relay sites), checks it was stored as the privacy mode promises (ids, IP storage, no identity links), sends one metric point when metrics are on, then deletes both. Verify reads the stored rows through `DATABASE_URL`, so it must be the database the deployment writes to. `--url` names the collector, `--in-process` tests configuration without a deployment. On PGlite verify always runs in-process (`verify.transport` says so). Check: exit 0, and every check `pass` or `skip`; a `skip` on `verify.server_key` means relay and metrics were not exercised.

The install is done when doctor and verify both exit 0 against the deployment (on a local trial: against the PGlite directory, with `serve` stopped).

## Walkthroughs

Complete worked installs, one per preset: `docs/recipes/personal-site.md`, `docs/recipes/business-site.md`, `docs/recipes/product.md`.
