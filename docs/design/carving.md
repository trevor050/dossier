# Carving Dossier for a new consumer

The working checklist for the loop in [`thesis.md`](thesis.md): tailor Dossier to one real site, then give the general part back without making Dossier heavier for anyone else. Written for the agent doing the carve as much as for a person.

## Before you start

- Read `thesis.md` and the current version's design doc.
- Identify the consumer's shape and the closest preset (`personal`, `business`, `product`). If none fits, that is a finding, not a reason to fork.
- Find the consumer's real questions. Ask the owner, read their existing analytics, dashboards, admin pages and backend data. Write them down as a list of questions, not features ("which pages bring district buyers to the pilot form", not "add a funnel tab").

## 1. Individualize in the consumer's repository

- Install Dossier with the closest preset, following the recipe for that shape (`docs/recipes/`), using the CLI and schemas, not Dossier's source.
- Everything domain-specific lives in the consumer's repository: site settings, goals, page groups, metric registry, boards, signal kinds, and any producer code that computes the consumer's own numbers.
- Keep a **friction log** from the first minute: every time you read Dossier source instead of docs, guessed an API or behavior, hit an unclear error, or worked around something. One line each: what you were doing, what was missing, what would have made it obvious.
- Run it against real traffic or real data. A carve that has only seen synthetic data is not finished.

## 2. Find what Dossier itself is missing

Sort every gap into one of these:

| Gap | Where it goes |
| --- | --- |
| The consumer's vocabulary (metric names, boards, goals, pipeline stages) | The consumer's configuration. Never Dossier code. |
| A mechanism Dossier lacks (a collection path, a panel type, an auth mode, a privacy mode) | Dossier, as a general mechanism behind an opt-in module or a preset option |
| A missing doc, schema, check, error message or CLI flag | Dossier's agent kit (docs, schemas, `doctor`, `verify`, errors) |
| A bug | Dossier, with a test |

If a mechanism only makes sense with one consumer's names in it, it is not general yet. Redesign it until the names move into configuration.

## 3. Build it back, invisible when off

- New capabilities are modules. Off by default (unless a preset turns them on): no dashboard tab, no setup step, no tracker bytes, no extra queries on hot paths, routes answer 404.
- Tracker features load as lazy chunks fetched only when their option is on.
- Configuration is a versioned document with a JSON Schema: strict on write, unknown fields preserved on read.
- Privacy guarantees are enforced on the server, regardless of what a client or integration sends, and tested by scanning storage and logs.
- Docs for the module say what it stores per privacy mode.

## 4. Prove nobody else got worse

- Add a contract test for the new consumer in `test/consumers/`: its configuration, its kind of traffic, the tabs it expects, the modules it does not use.
- Every existing consumer's contract test still passes.
- The tracker size for every preset is within budget, and unchanged for presets that don't enable the new module.

## 5. Close the friction log

Every entry becomes one of: a docs fix, a better error, a schema, a `doctor` or `verify` check, a CLI flag, or a recipe step. Entries that are really the consumer's own problem are noted as such. The log is done when an agent following the recipe would not hit the same entry again.

## 6. Release and upgrade everyone

- CHANGELOG, README and the recipe for the consumer's shape are updated.
- Release, then upgrade every existing consumer (each consumer's owner or agent does its own upgrade) and confirm their contract tests still match reality.
