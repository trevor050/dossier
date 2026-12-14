# Presets and modules

Dossier serves very different sites: a personal portfolio that sends named links, a business site doing outreach, a product with a backend and signed-in users. Each uses a different part of Dossier. Modules keep the parts a site does not use out of its way, and presets turn on the right modules in one setting.

## Modules

| Module | What it covers | When it is off |
| --- | --- | --- |
| `outreach` | Outreach sends, CRM import and sync, prospects, campaigns, accounts, the Today task list ([outreach.md](outreach.md)) | Outreach tabs hidden (Today too, when the inbox is off as well); outreach admin routes answer 404; site analytics never reads outreach tables |
| `inbox` | Form messages (`?kind=message`), captured chat lines (`?kind=chat`), the Inbox tab ([inbox.md](inbox.md)) | Inbox tab hidden; inbox routes and both ingest kinds answer 404 |
| `alerts` | Alert rules and deliveries ([alerts.md](alerts.md)) | Rules stay stored but are never evaluated; alert routes answer 404 |
| `replay` | Session replay chunks (`?kind=replay`) and the recorder script ([privacy.md](privacy.md)) | Replay route, replay ingest and the recorder asset answer 404; session lists do not look for replays |
| `relay` | Collection through the host backend (`?kind=relay`). Follows the site setting `ingest` ([relay.md](relay.md)) | Browser collection as usual |
| `embed` | Read tokens (`dsr_`) for embedding hosts ([embed.md](embed.md)) | Read-token requests for the site answer 404 |
| `metrics` | Host metrics, signals and boards ([metrics.md](metrics.md)). On with the `product` preset or `modules`; a site with no preset and no `modules` (0.5.1) gets it once it defines metrics, signal kinds or boards | Metric and signal ingest, the metric routes and `dossier metrics define` / `signals define` / `boards set` answer 404 or refuse; no Boards tab |

"Off" means invisible: no dashboard tab, no setup step, no tracker bytes, no queries on the module's tables on hot paths, and its routes answer 404 rather than empty data. Database tables are shared and still created by `dossier migrate`. Background retention skips a module's tables when no site of the instance has it on; an explicit `dossier prune` still clears rows left from when it was on.

Tracker features are lazy too: form tracking, Web Vitals, error capture and chat hooks load as separate chunks only when their option is on, so a preset that does not use them ships none of their code. Error capture is on by default but its chunk is requested on the first error, so page loads without errors never fetch it; events from before a chunk loads are buffered and reported with their original time. Script-tag installs fetch chunks from the collector (`?asset=errors.js`), bundler installs through dynamic `import()`.

`npm run size` reports the gzipped tracker per preset (CI fails when a preset exceeds its budget):

| Preset | Core + every chunk it may load | First load (without on-demand chunks) | Budget |
| --- | --- | --- | --- |
| `personal`, `analytics` | 9,849 B | 8,838 B | 10,300 B |
| `business` | 11,260 B | 10,249 B | 11,750 B |
| `product` | 10,772 B | 9,761 B | 11,250 B |

For comparison, the 0.5.1 tracker was a single 10,313 B script with every feature inline.

## Presets

| Preset | For | Modules | Site-setting defaults | Dashboard | Tracker |
| --- | --- | --- | --- | --- | --- |
| `personal` | A personal or portfolio site: named links sent to people, heading sections, link notifications | none | `persist=link`, `sections=headings` | `analytics` | `data-persist="link" data-sections="headings"` |
| `business` | A business site doing outreach | `outreach`, `inbox`, `alerts` | `persist=none`, `ip_storage=truncated`, `chat_capture=true` | `full` with Outreach and Inbox | `data-persist="none" data-forms data-chat-capture` |
| `product` | A product with a backend and signed-in users | `relay`, `embed`, `metrics` | `ingest=relay`, `persist=none`, `ip_storage=none` | `analytics` | `initDossier({ transport, vitals: true })` through the relay SDK |
| `analytics` | Visit analytics only (the 0.5.1 analytics dashboard) | none | none | `analytics` | defaults |

`dossier presets` prints the same table; `dossier presets <name> --json` prints one preset with its install snippet, for scripts and agents.

## Choosing and overriding

Apply a preset to a site:

```bash
dossier site set my-site preset=business
```

Every part of a preset stays overridable:

- **Modules:** `modules` switches individual modules over the preset. It is a JSON object of module names to booleans; unknown names are refused.

  ```bash
  dossier site set my-site 'modules={"replay":true,"alerts":false}'
  ```

  `relay` is the exception: it always follows the site setting `ingest` (`ingest=relay` or `ingest=browser`).
- **Site settings:** a preset's site settings are defaults. A setting stored on the site always wins, and removing it (`dossier site set my-site persist=`) returns to the preset's value. Preset values are never copied into the stored settings, so changing a preset later changes every default it supplies.
- **Dashboard:** explicit instance options (`createAdminHandler({ dashboard })`, `DOSSIER_DASHBOARD_PRESET`, `DOSSIER_DASHBOARD_OUTREACH`, `DOSSIER_DASHBOARD_INBOX`) win over the site's preset. A tab whose module is off for the site never shows, whatever the instance options say.
- **Tracker:** the preset's tracker options are the starting snippet. Change attributes or options freely; the server still enforces the site's privacy settings (`persist`, `respect_privacy_signals`, `ingest`).

`dossier site list` shows each site's preset and the state of every module.

## Sites without a preset

A site with neither `preset` nor `modules` behaves exactly as in 0.5.1: every module is available, the dashboard follows the instance options (`full` by default), and `relay` follows `ingest`. Upgrading changes nothing until you set a preset. To turn one thing off on such a site, set only `modules` (for example `modules={"replay":false}`).

## For tools: the presets module

`@trevor050/dossier/presets` (`src/presets.ts`) is the single definition the server, the CLI and the docs read. It is dependency-free:

| Export | Purpose |
| --- | --- |
| `PRESET_NAMES`, `PRESETS`, `presetFor(name)` | The presets: `{ name, description, modules, settings, dashboard, tracker, setup }` |
| `presetNames()`, `presetSettings(name)` | Names in display order, and the settings an install writes (`preset` plus its defaults) |
| `MODULE_NAMES`, `LEGACY_MODULES` | The modules, and the 0.5.1 set for sites without a preset |
| `resolveModules(settings)` | Modules on for a site's stored settings (preset, then `modules`, relay from `ingest`) |
| `parseModules(value)` | Validate a `modules` value (object or JSON string) |
| `withPresetDefaults(settings)` | Stored settings over the preset's defaults |
| `trackerChunks(tracker)` | Tracker chunks a set of tracker options may load (the size budget measures exactly these) |
| `ON_DEMAND_CHUNKS` | Chunks requested only when first needed (`errors`), left out of the first-load figure |
| `trackerSnippet(name, endpoint?)` | The install snippet for a preset |

`dossier init --preset <name>` builds on these definitions. For end-to-end walkthroughs, see [docs/recipes/](recipes/) (`personal-site.md`, `business-site.md`, `product.md`) and [privacy.md](privacy.md) for what each mode stores.
