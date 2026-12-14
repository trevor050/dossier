# 0.6 integration friction

Three agents integrated Dossier 0.6 pre-releases into a real product, one lane each, and logged every point where they had to read Dossier's source, guess, or work around something. This file restates each entry without the consumer's specifics and records what 0.6 did about it. The fixes are judged by the thesis test (docs/design/thesis.md): an agent should be able to install and operate Dossier from the docs, the schemas and the `--json` CLI alone.

Totals: 41 entries; 34 closed, 7 open. Section 4 lists friction found while building the fixes, and section 5 friction from the first production upgrade; neither is counted in the totals.

## 1. Relay ingest (13 entries)

| # | Friction | Status |
|---|---|---|
| R1 | A vendored pre-release could not be told apart from the released version: `package.json` and `/api/health` reported the previous version. | **Open.** Release process: pre-release branches should carry a `-rc.N` version, and relay.md should say how to consume one. Not a code change in this lane. |
| R2 | The server key's shape was only in source, and `forward()` answered the same `invalid` for a bad URL, key, site, path policy or body. | **Closed.** `forward()` returns `{ sent: false, reason: 'invalid', detail }` naming the field (`server_key`, `paths`, `body_json`, `body_ids`, ...). relay.md gives the key shape. `dossier site key --json` prints a valid key, and `doctor` / `verify` check that it belongs to the site. |
| R3 | A hand-made test body with a short id was refused, and the id rule was only in the validator. | **Open, in part.** The `detail` now names the failing part (`body_ids`), `dossier verify` sends a correct body through `createRelay`, and relay.md documents the minimal body with its id rule (tested). A published JSON Schema for the full tracker body is still missing. |
| R4 | An invalid path rule turned every `forward()` into `invalid` with no signal when the relay was created. | **Closed.** `detail: 'paths'`; `dossier validate` and `dossier site apply` refuse the same rules with the rule's position and reason, using the schema the server applies. |
| R5 | robots.txt-style prefix rules ("`/admin` also covers `/admin-console`") had no documented translation. | **Closed.** relay.md: a prefix is two rules, `/p*` and `/p*/**`. Doctor's `relay.paths` warning repeats it. |
| R6 | A collector behind platform IAM (Cloud Run) could not be reached: the relay owned `Authorization` and took no `headers` or `fetch`. | **Closed** (relay lane). `headers` and `fetch` options; the server key moves to `X-Dossier-Key` when a provider sets `Authorization`. Metrics and signals ingest now read `X-Dossier-Key` too (section 4, N1). |
| R7 | The meaning of the transport's return value (retry, drop, link check) was undocumented. | **Closed.** relay.md documents it: `null`, a rejection or `ok: false` drops the beacon and is never retried; only a link check reads the response. |
| R8 | A 404 page rendered by a lazy route added its status meta after the tracker had read it. | **Closed.** The tracker checks the meta again shortly after init, so a meta added by a lazy route is picked up (test in tracker-features). setup.md still recommends `notFound()` for client-rendered 404s. |
| R9 | Per-day, per-path page views needed direct SQL: the admin API has fixed ranges and no daily breakdown, and "page views = `visit` + `pageview` events" was implicit. | **Open.** Needs an API decision (`from`/`to` plus a `by=day,path` breakdown, or a documented read-only view). |
| R10 | Retention was instance-wide, and no doc named its keys. | **Closed.** `dossier retention [--human-days N ...] --json`; self-host.md lists the keys, ranges, defaults and scope; doctor reports them. |
| R11 | A local collector with a relay site and key for end-to-end tests had to be assembled from internal exports. | **Closed.** `DATABASE_URL=pglite:<dir>` works for every command, so `init --preset product`, `migrate`, `site apply`, `site key` and `verify --in-process` give a local relay collector without Postgres. The product recipe walks through it. |
| R12 | A relay-only host installs the server dependencies (`pg`, `isbot`, optional PGlite). | **Open.** Packaging: a separate relay package, or optional server dependencies. Shared with E10. |
| R13 | The response shape of the analytics routes was undocumented. | **Open.** Response examples for `analytics.content` and `analytics.page` are still to be written; tied to R9. |

## 2. Embed and read tokens (12 entries)

| # | Friction | Status |
|---|---|---|
| E1 | The proxy's route allow-list was copied from docs that missed a route the Site view calls. | **Closed.** `READ_TOKEN_ROUTES` is exported from the package; a test checks that every `analytics.*` route the UI calls is in it and that relay.md lists every route. embed.md's proxy uses the export. |
| E2 | No per-route parameter table, so the proxy could not validate parameters without reading the UI. | **Closed by design.** embed.md now says to forward parameters unchanged: Dossier validates every parameter, and the read token pins the site, so no parameter reaches another site's data or a write route. A host-side table would drift from the UI. |
| E3 | Which parameters the embed sends, and which widen results, was only in source. | **Closed.** embed.md: `qt=all`, `bots=1` and `staff=1` widen results; the embed sends `qt=all&bots=1&mode=excluded` only for "Filtered out", and never `staff=1`. |
| E4 | relay.md did not list the read-token routes. | **Closed.** Listed, and tested against `READ_TOKEN_ROUTES` (E1). |
| E5 | The views type (`DossierView[]`) suggested views could be combined; mounting two throws. | **Closed.** The type's comment says exactly one view per mount (the array is kept for compatibility); the design doc shows single views. |
| E6 | Each view's home route was only in source. | **Closed.** embed.md: both views start at `#/site`. |
| E7 | Whether theme tokens may be `var(--host-token)` needed source reading. | **Closed.** embed.md says custom properties inherit through the shadow root, so a host can theme with its own variables. |
| E8 | No way to feature-detect views: mounting an unknown view throws. | **Closed.** `supportedViews` is exported (frozen list). |
| E9 | Lane branches conflicted on a shared build fix. | **Closed** by process: shared fixes land on the release branch before lanes branch. |
| E10 | A browser-only consumer of `./embed` installs the server dependencies. | **Open.** Same as R12. |
| E11 | The read-token path could not be tried locally: the demo database is in memory and accepts any bearer. | **Closed.** With `DATABASE_URL=pglite:<dir>`, `dossier site token <site> --read --json` issues a real `dsr_` token and `dossier serve` accepts it. |
| E12 | The embed rendered its own `<main>`, giving the host page two main landmarks. | **Closed.** The embed renders a labelled `<section>`. |

## 3. Metrics producer (16 entries)

| # | Friction | Status |
|---|---|---|
| M1 | The only description of metrics ingest was the design doc. | **Closed** (metrics lane). docs/metrics.md with `curl` and Node examples for points and signals. |
| M2 | Signals had no idempotency key, so a producer re-sending a window duplicated them. | **Closed.** Signal `key`: the same kind and key updates the signal. |
| M3 | Batch limits and rate limits were undocumented. | **Closed.** Documented (256 KB, 1,000 points, 100 signals, 300 requests per minute), with `413` and `429`. |
| M4 | The response shape and partial-failure behaviour were unspecified. | **Closed.** All or nothing, one transaction; the error names the point (`points[3]: ...`); success shapes documented. |
| M5 | The format of signal kinds and the command that loads them were unspecified. | **Closed.** `signal_kinds` may live in the metrics file; `dossier signals define`; `signal-kinds.schema.json`. |
| M6 | Analytics panel route names were not listed, and unknown ones were accepted. | **Closed.** The boards schema enumerates them, and `dossier validate` and `boards set` refuse others. |
| M7 | Panels had no filter, so a stat could not show one dimension value. | **Open.** A `where` on panels needs a decision on how it interacts with k-suppression. |
| M8 | What `agg` means for each metric kind was unclear. | **Closed.** docs/metrics.md defines it per kind; `agg=sum` on a gauge is refused. |
| M9 | What k is compared against for percents and gauges was unclear. | **Closed.** k compares `contributors` (the people behind a figure), never the value, for every unit; docs/metrics.md explains how contributors combine. |
| M10 | The available grains were not listed. | **Closed.** `hour` and `day`, in the docs and the schema enum. |
| M11 | Point shape (missing dimensions, unknown fields, `at` formats, alignment) was unclear. | **Closed.** `metric-points.schema.json`, validated in tests against the server's parser; the docs cover each field. |
| M12 | Clearing a cell under `set` was unclear. | **Closed.** Documented: send 0 explicitly; missing data is never shown as 0. `dossier metrics delete` removes points. |
| M13 | The collect URL and how the site is identified were unclear. | **Closed.** `dossier site show <site> --json` prints the collect URL and the key header; the key alone decides the site. |
| M14 | The top level of a boards file was unspecified. | **Closed.** `boards.schema.json`; `dossier validate` checks the file. |
| M15 | No offline check for a registry or boards file. | **Closed.** `dossier validate dossier/metrics.json dossier/boards.json`: no database, same rules as the server, boards checked against the sibling registry. |
| M16 | No local mode accepted metrics, so the producer was tested against a fake. | **Closed.** PGlite plus `dossier verify`, which sends a real metric point with the server key, reads it back and deletes it. |

## 4. Found while building these fixes

| # | Friction | Status |
|---|---|---|
| N1 | Metrics and signals ingest read only `Authorization: Bearer`, while relay, server events and messages also accepted `X-Dossier-Key`. A producer behind IAM could relay but not send metrics. | **Fixed.** Ingest uses the shared `requestServerKey` rule. |
| N2 | PGlite allows one process at a time, so CLI commands cannot open a directory that a local `dossier serve` holds, and an HTTP `verify` against a local PGlite server stored the test visit in the server's copy and failed to read it back ("nothing was stored"), leaving it behind. | **Fixed.** On PGlite, `verify` always runs in-process and reports `verify.transport` (info); an explicit `--url` is refused with exit 3 and a fix. The skill, recipes and `serve --help` say to stop `serve` before other commands. |

The skill was then run end to end by two fresh agents on throwaway sample sites (a business site with a quote form, and a product with signups, a deploy hook and signed-in pages), using only the packaged skill, docs, schemas and CLI. Both completed: the form reached the inbox; the metric point, the signal and a relayed visit were stored; doctor and in-process verify exited 0. What they hit:

| # | Friction | Status |
|---|---|---|
| N3 | After a `serve` on PGlite was force-killed, every command failed with `Aborted()`, with no hint of the cause. | **Fixed.** Doctor's `database.reachable` fix on PGlite names the one-process rule and the recovery (delete the trial directory, migrate again). |
| N4 | `dossier serve --help` started a server. | **Fixed.** `serve`, `demo`, `migrate`, `prune`, `token` and `notify-test` print usage on `--help`. |
| N5 | The skill said every command takes `--json`; `migrate`, `metrics define`, `boards set` and `inbox list` did not answer with the envelope. | **Fixed in part.** `migrate --json` prints `{"ok":true,"applied":[...]}`; the skill names the install commands that take `--json` and the two that print bare JSON. `inbox` has no `--json` (open). |
| N6 | docs/metrics.md links `examples/metrics/*`, which the package did not ship. | **Fixed.** `examples/` ships in the package. |
| N7 | The type of `dailySalt`'s argument was undocumented. | **Fixed.** relay.md: a `YYYY-MM-DD` string. |
| N8 | No local-trial path in the skill or the business recipe; the agent guessed `--host localhost` and `serve`. | **Fixed.** A "Local trial" hosting row in the skill and a local-trial paragraph in the business recipe. |
| N9 | The recipe's `clientIp` had no source for a bare Node server. | **Fixed.** The recipe names `req.socket.remoteAddress` and the proxy headers. |
| N10 | Doctor's CSP check loaded `http://<host>/`, so a site served on another port (local trial) was skipped. | **Fixed.** Hosts carry their port (`localhost:3000`) and doctor probes it; `doctor --page-url` (or `DOSSIER_PAGE_URL`) probes exact pages, and a page whose host no site lists fails with the host to add. The skipped check's fix names the option. |
| N11 | Exercising the relay by hand needed a tracker body; the minimal shape was found from `detail` values. | **Fixed.** relay.md "Test the relay by hand" gives the minimal body and its rules; a test forwards the documented body through `createRelay` and checks it is stored. A full tracker body schema stays open (R3). |

## 5. First production upgrades to 0.6.1

Two consumers upgraded production installs. A business-shaped consumer upgraded from 0.5.0 to 0.6.1 in production. It restored a production dump, captured 15 admin API responses on 0.5.0, migrated, served the same copy on 0.6.1 and diffed. The only differences were timestamps and time decay, and migrations 20 to 23 applied cleanly. Every session on that site arrives through `import beacon-log`, not the native collector. A personal-preset site on Vercel then upgraded from 0.5.1, set `preset=personal`, and checked the persist ceiling, links, goals and notifications in a real browser on production. What they hit:

| # | Friction | Status |
|---|---|---|
| U1 | `doctor --json` returns `ok: false` when run from a one-shot CLI container without the server's environment, because the admin-token check cannot see the serving process's config. | **Open.** Needs a way to mark the check as verified elsewhere, or to read the serving config. |
| U2 | Doctor fails "site key missing" for a site that never sends server events (its data comes from imports). | **Open.** Should be info or skip when a site has no server ingest. |
| U3 | The privacy upgrade notice in `migrate` and `doctor` ("persist=none now forces native analytics to be cookieless…") appears even for a site with no native collector traffic, which sent the operator into parity work to prove it had no effect. | **Open.** The notice should say when a site had no native sessions in the last 30 days, so the change has no effect there. |
| U4 | `site set` with a setting added in 0.6 fails with "unknown setting" until the CLI runs the new version. Deployments that pin the CLI image separately from the server hit this. | **Open.** One sentence in the upgrade notes: upgrade every image that runs the CLI before using new settings. |
| U5 | Run locally, `doctor` reads env-derived settings from the local shell. After `vercel env pull` (which writes sensitive values as empty strings) it reported production as unconfigured (no public URL, full IP storage, no goals, no notifications) when production had all of them. An agent following the recipe would "fix" settings that are not broken. Same family as U1. | **Open.** Doctor should say which values come from the local environment, or read the deployed collector's effective settings when `--url` is given. |
| U6 | An older global Vercel CLI refuses `engines.node: 26.x` in a local `vercel build`. | **Open.** One line in the Vercel recipe: use a current CLI (`npx vercel@latest build --prod`) for local build checks. |
