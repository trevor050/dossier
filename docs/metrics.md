# Metrics, signals and boards

Dossier can chart numbers that do not come from page views: signups counted by your billing service, API latency, LLM spend, queue depth, newsletter subscribers. Your backend pushes them with the site's server key, and the dashboard shows them on **boards** next to the built-in analytics.

The module is opt-in per site. A site without a metric registry, signal kinds or boards has no Boards tab, its metric routes answer 404, ingest refuses with 404, and the dashboard never downloads the board code.

Three things make up the module:

| | What it is | Set with |
| --- | --- | --- |
| **Metrics** | Aggregate numbers per hour or day, optionally split by a few dimensions. | `dossier metrics define` |
| **Signals** | Dated markers such as a deploy or a campaign, and conditions that open and resolve, such as an incident or a tripped cost guard. Drawn on charts and listed in panels. | `dossier signals define` (or the `signal_kinds` key of the metrics file) |
| **Boards** | Named layouts of panels, shown as tabs after the analytics sections. | `dossier boards set` |

Metrics are aggregates, not events about people. Do not push values keyed by a user, email or IP address. Dimension values are short identifiers (`plan=team`, `endpoint=sync`), and counts of people can be protected with a minimum group size (`k`, below).

Complete example configurations: [examples/metrics/saas-app](../examples/metrics/saas-app) and [examples/metrics/content-site](../examples/metrics/content-site). `npm run demo` includes a site with three boards (`?site=quillmark`).

## Quick start

```sh
npx dossier metrics define --site my-site --file metrics.json    # registry and signal kinds
npx dossier boards set --site my-site --file boards.json         # checked against the registry
npx dossier site key my-site                                      # the server key, once (dsk_...)

curl -sS https://dossier.example.com/api/collect?kind=metrics \
  -H "Authorization: Bearer $DOSSIER_SERVER_KEY" -H 'Content-Type: application/json' \
  --data '{"mode":"set","points":[{"metric":"signups","at":"2026-12-13","value":42,"contributors":42,"dims":{"plan":"team"}}]}'
```

Every command validates the whole file first and prints the path of the first problem (`metrics.signups.dims.plan.values[2]: ...`). `--dry-run` validates without saving. `dossier metrics show --site my-site` prints what is stored.

## Configuration documents

The registry, the signal kinds and the boards are each a versioned JSON document with an integer `version` (currently `1`):

| Setting | Document | Written with |
| --- | --- | --- |
| `metrics` | `{"version": 1, "metrics": {...}}` | `dossier metrics define` (file: `{"version": 1, "metrics": {...}, "signal_kinds": {...}}`) |
| `signal_kinds` | `{"version": 1, "kinds": {...}}` | `dossier signals define` (file: `{"version": 1, "signal_kinds": {...}}`) or the metrics file |
| `boards` | `{"version": 1, "boards": [...]}` | `dossier boards set` |

Writing is strict, through the CLI and through `dossier site set` alike: `version` is required, an unknown field is refused with its path and the nearest known name (`boards.boards[0].panels[2].metirc: unknown field (did you mean "metric"?)`), and a document of a newer version than this Dossier understands is refused. A typo fails loudly instead of being dropped.

Reading is lenient in one way: fields, panel types and versions this Dossier does not know are kept as stored. A document written by a newer Dossier survives being read, and re-saved alongside other settings, by an older one; the dashboard skips panel types it does not know. A document that is invalid in any other way reads as unset.

Each document is capped at 256 KiB and 8 levels of nesting. Board layout is flow only (`span`), never coordinates.

## The registry

```json
{
  "version": 1,
  "metrics": {
    "signups": {
      "label": "Signups",
      "unit": "count",
      "kind": "sum",
      "grain": "day",
      "timezone": "America/Chicago",
      "k": 5,
      "dims": {
        "plan": { "label": "Plan", "values": ["free", "team", "business"], "labels": { "free": "Free" } }
      },
      "description": "Completed signups."
    },
    "p95_latency_ms": { "label": "p95 latency", "unit": "ms", "kind": "gauge", "grain": "hour" }
  },
  "signal_kinds": {
    "deploy": { "label": "Deploy" },
    "incident": { "label": "Incident", "description": "Opened by on-call." }
  }
}
```

| Field | Values | Meaning |
| --- | --- | --- |
| name (key) | `a-z`, `0-9`, `_`; starts with a letter; up to 64 | The id producers send. |
| `label` | text | Shown in the dashboard and alerts. |
| `unit` | `count`, `usd`, `ms`, `percent`, `ratio`, `bytes` | Formatting only. `percent` values are 0 to 100. |
| `kind` | `sum`, `gauge` | `sum`: values add up over time (requests, spend). `gauge`: a level at a moment (queue depth, MRR). |
| `grain` | `hour`, `day` | Storage bucket. A point's `at` is truncated to it. Fixed once defined. |
| `timezone` | IANA zone | The zone buckets are cut in. Defaults to the site's time zone when the metric is first defined and is fixed afterwards. See [Time zones](#time-zones). |
| `dims` | up to 4 | Dimensions. With `values`, only those values are accepted (and colors follow that order). Without, a value is 1 to 64 characters of `a-z 0-9 _ . : -`. `labels` maps values to display text. |
| `k` | 0 to 1000, default 0 | Minimum number of contributors behind a published figure. Points must then carry `contributors`. Any unit. See [k-suppression](#k-suppression). |
| `description` | text | Shown under the metric in the registry route. |

Limits: 200 metrics, 4 dimensions per metric, 200 listed values per dimension, 100 signal kinds.

Changing the registry never rewrites stored points. Redefining a metric may change its label, dimensions, `k` and description, but not its `grain` or `timezone`: stored buckets were cut with them, so a change is refused and needs a new metric name. Removing a metric hides it; `dossier metrics delete <metric> --site my-site [--before ISO]` removes its points. If saved boards no longer match the new registry, `define` prints a warning for each affected panel; those panels show an error until the boards are set again.

## Sending metrics

`POST /api/collect?kind=metrics` with `Authorization: Bearer <server key>`. The key decides the site; `?site=` is optional and must match it (403 otherwise).

```json
{
  "mode": "set",
  "source": "billing",
  "points": [
    { "metric": "signups", "at": "2026-12-13T00:00:00-06:00", "value": 42, "contributors": 42, "dims": { "plan": "team" } },
    { "metric": "p95_latency_ms", "at": "2026-12-13T15:00:00Z", "value": 312 }
  ]
}
```

- `mode` is `set` (default) or `add`, for the whole request.
  - `set` stores the value for that cell (metric, bucket, dimension values) and source, replacing what that source sent before. Sending the same body twice gives the same result.
  - `add` adds to the stored value and needs an `Idempotency-Key` header (see below). Refused for metrics with `k`.
- `source` names the producer, 1 to 64 characters of `a-z 0-9 _ . : -`, default `default`. Each source owns its own part of every cell, and reads add the sources up. Two instances that each `set` their own count (`"source": "web-1"`, `"source": "web-2"`) never overwrite each other.
- `at` is an ISO 8601 date or epoch milliseconds, truncated to the metric's grain in the metric's time zone. Up to five minutes in the future and three years in the past.
- `value` is a finite number within ±10^15. Values are stored as exact decimals with six places, so sums of money do not drift.
- `contributors` is the number of distinct people (or accounts, or whatever the metric protects) behind the value: required for metrics with `k`, a whole number, at least 1 unless the value is 0. Optional elsewhere.
- Every point names every dimension of its metric. A point without `plan` is refused rather than stored as a separate "unknown" cell, so totals never double count.
- The request is all or nothing, in one transaction: one invalid point refuses the batch with `400 {"error":"points[3]: dims.plan must be one of free, team, business"}`.

Limits per request: 256 KB body, 1,000 points, 500 stored cells (dimension combinations times sources) per metric and bucket, 300 requests per minute per site. Answers: `200 {"ok":true,"site":"my-site","mode":"set","source":"billing","points":2}`, `400` invalid, `401` missing or unknown key, `403` key of another site, `404` the site has no registry, `413` body too large, `422` a reused `Idempotency-Key`, `429` rate limited.

Node:

```js
const res = await fetch('https://dossier.example.com/api/collect?kind=metrics', {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.DOSSIER_SERVER_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    mode: 'set',
    points: [{ metric: 'llm_cost_usd', at: new Date().toISOString(), value: 12.4, dims: { feature: 'assistant' } }],
  }),
});
if (!res.ok) throw new Error(`dossier ${res.status}: ${await res.text()}`);
```

### Idempotent producers

Prefer `set` with the full value of a bucket, recomputed from your own source of truth:

```js
// Every 5 minutes: today's signups per plan, from the billing database.
const rows = await db.query(`SELECT plan, count(*) AS n FROM accounts WHERE created_at >= $1 GROUP BY plan`, [startOfToday]);
const points = PLANS.map((plan) => ({ metric: 'signups', at: startOfToday.toISOString(), value: Number(rows.find((r) => r.plan === plan)?.n ?? 0), dims: { plan } }));
await send({ mode: 'set', points });
```

Retries, overlapping cron runs and replays after an outage then converge on the right number. Send zeros explicitly for quiet buckets and for dimension values that had none: a stale nonzero value is overwritten, and a quiet hour reads as 0 instead of as missing data (see below). Backfill the same way: one `set` per past bucket.

`add` suits stream processors that emit increments. Every `add` request carries an `Idempotency-Key` header, one per batch (1 to 128 characters of `A-Z a-z 0-9 _ . : -`), and a retry of the batch sends the same key:

| Request | Answer |
| --- | --- |
| `add` without the header | `400`, nothing stored |
| New key | Stored, `200` |
| Same key, same body | Nothing stored again, `200 {"ok":true,"points":0,"duplicate":true}` |
| Same key, different body | `422`, nothing stored |

Keys are kept for 7 days per site. `set` requests may send a key too; they are idempotent without one.

### Missing is not zero

A bucket has data when any point of the metric was stored for it. A bucket without data reads as `null` (a gap in charts, "No data" in tooltips and tables), for sum metrics as for gauges; a period without any data has no figure (`null`), not 0. Within a bucket that has data, a dimension value without a point counts as 0.

So a producer that dies shows as a gap rather than as a quiet day, and an alert rule "below 5 per hour" does not fire during the outage. Every metric reports `last_received_at` (the latest point from any source) in `metrics.registry`, `metrics.series` and `metrics.breakdown`, the dashboard says when the last point arrived when the latest bucket is empty, and a [`metric_stale`](#alerts-on-metrics) rule alerts when points stop.

### Time zones

Daily buckets depend on the time zone they are cut in. Each metric pins one: the site's time zone when the metric is first defined, or the `timezone` the registry names. It cannot change afterwards, so changing the site's time zone never shifts a metric's stored days: a daily metric keeps being bucketed and read in its own zone (`metrics.series` reports it as `tz`). Hourly metrics are re-bucketed into the site's current zone when read, which is exact for whole-hour offsets.

## Signals

`POST /api/collect?kind=signals`, same key:

```json
{ "kind": "deploy", "title": "Release 4.20", "at": "2026-12-13T14:05:00Z", "severity": "info", "link": "https://example.com/changelog", "key": "release-4.20" }
```

Or `{"signals": [ ... ]}` for up to 100, stored in one transaction. `kind` must be registered. `title` (up to 120 characters) is required. `at` defaults to now. `severity` is `info` (default), `warn` or `critical`. `link` is an http(s) URL. `count` (1 to 10^9) is optional for grouped occurrences. `key` makes a signal idempotent: sending the same kind and key again updates it instead of adding another. Answer: `200 {"ok":true,"site":"my-site","signals":[17]}` (ids).

### Conditions

A signal with `state` is a condition that stays open until the host resolves it, such as a cost guard that tripped or an incident:

```json
{ "kind": "cost_guard", "key": "llm-daily-budget", "state": "open", "severity": "warn", "title": "LLM spend above the daily budget" }
{ "kind": "cost_guard", "key": "llm-daily-budget", "state": "resolved" }
```

Dossier keeps one record per site, kind and key, with when it opened (`at`), when it resolved (`resolved_at`) and how often it re-opened (`reopens`):

| Sent | Record |
| --- | --- |
| `open`, no record | Opens at `at`. |
| `open`, already open | Keeps the opening time; takes the new title, severity, count and link. Repeating an open is harmless. |
| `open`, resolved | Re-opens at `at`, `reopens` + 1. |
| `resolved`, open | Resolves at `at` (never before it opened). Title and severity may be left out to keep the open ones. |
| `resolved`, no record | Stored as already resolved. |

`state` needs a `key`. Signals without `state` behave as plain markers. Open conditions are listed first in signals panels (with "Open" and how long ago they opened), resolved ones show how long they lasted, and charts draw both as bands from opening to resolution (to the end of the chart while open). `signals.list` returns conditions that overlap the period even if they opened before it, plus `open`, the number still open.

`dossier signals delete --site my-site [--kind deploy] [--before ISO]` removes them.

## Reading

Admin routes, behind the same authentication as the dashboard (`GET /api/admin?site=<id>&api=<route>`):

| Route | Parameters | Returns |
| --- | --- | --- |
| `metrics.registry` | | Metrics (with dimensions, labels, `timezone` and `last_received_at`) and signal kinds. |
| `metrics.series` | `metric`, `by?`, `agg?`, `range`, `compare=0?` | One value per display bucket: `keys`, `total`, `missing` (buckets without data), `series` (one per dimension value with `by`), `stat` (the period's figure and the previous period's), `previous`. |
| `metrics.breakdown` | `metric`, `by`, `agg?`, `range`, `compare=0?` | One row per dimension value for the whole period, with the previous period, a folded row for small groups, and the total. |
| `signals.list` | `range`, `kinds?` (comma separated), `limit?` | Signals in the period and conditions overlapping it, open conditions first, then newest first. Each has `key`, `state`, `resolved_at` and `reopens`. |
| `boards` | | The boards document (`version`, `boards`). The `sites` route also lists each site's boards (`id`, `label`) so the dashboard knows whether to show tabs. |

`range` is `today`, `7d`, `30d`, `90d` or `all`, like the analytics routes, in the site time zone (daily metrics: their own zone). Display buckets are days, or hours for `today` when the metric's grain is `hour` (a daily metric on `today` is one bucket). The previous period has the same length, immediately before.

How values combine:

- Within one bucket, cells are added across sources and across the dimensions that are not shown (`signups` per day = the sum over plans).
- **Sum metrics** add up over time. A bucket without data is a gap, not 0. The period figure is the total, or with `agg` the average display bucket with data (`avg`), the busiest one (`max`) or the latest (`last`).
- **Gauges** are never added over time. A display bucket and the period take `agg`: `last` (default, the latest stored value), `avg` or `max`. `agg=sum` on a gauge is refused (400).
- With `by`, the six largest values are series and the rest are folded into `Other`. Breakdowns show up to 20 rows.

## k-suppression

A metric with `k` (for example `"k": 5`) never publishes a figure that fewer than k people stand behind. "Figure" means one number in a response: one dimension value in one bucket, one breakdown row, a total. The count that matters is not the value but its **contributors**: $5,000 of spend from one person is as revealing as a signup count of 1. So every point of a k metric carries `contributors`, and suppression works on them.

How contributors combine:

- Within one bucket, contributors add up across dimension values and sources. Producers must make cells partition people: within one bucket, a person counts toward one cell.
- Across buckets they do not add up, because one person active in five hours is still one person. A figure built from several buckets counts the most contributors of any one of its buckets (sum metrics), or the fewest of any of its snapshots (gauges). These are the safe bounds: the true number of distinct people behind a sum is at least the busiest bucket's.

The rule, applied to each set of figures that add up to a published total (the dimension values of one bucket, the rows of a breakdown, the buckets of a period):

1. Every figure with fewer than k contributors is withheld. A figure of 0 with 0 contributors is shown: "nobody" reveals nobody.
2. If exactly one figure is withheld, or the people behind the withheld figures together are fewer than k, the shown figure with the fewest contributors is withheld too. Repeat until the withheld figures are two or more with at least k contributors together (or nothing is left).
3. Withheld figures are folded into one row, "Fewer than k each", shown with its count of values and its sum. If no such group can be formed, the folded value and the total are withheld as well.

Step 2 is what stops subtraction. Without it, a total of 40 with visible rows 20 and 17 gives away the hidden row (3). With it, a second row is withheld, so the reader knows only that two rows add up to 20, not how they split.

`add` is refused for k metrics: contributors are distinct counts and cannot be incremented. Send each cell's current value and contributors with `set`.

The guarantee holds within one response. Different views of the same data (a 7-day and an 8-day range, a breakdown and its series) can still be compared against each other to narrow a hidden value. If that matters for a metric, keep its dimensions coarse, raise k, or leave the dimension out. Alerts never fire on a figure below k.

## Boards

```json
{
  "version": 1,
  "boards": [
    {
      "id": "growth",
      "label": "Growth",
      "description": "Signups, usage and revenue.",
      "panels": [
        { "type": "stat", "metric": "signups" },
        { "type": "stacked", "metric": "signups", "by": "plan", "kinds": ["campaign"] }
      ]
    }
  ]
}
```

Up to 12 boards of up to 30 panels. A board `id` is 1 to 40 characters of `a-z 0-9 - _`. `dossier boards set` checks every panel against the registry and signal kinds, and `dossier boards clear --site my-site` removes them all (the Boards tabs disappear).

Panels fill a three-column grid in order (two columns on tablets, one on phones). Every panel takes these fields:

| Field | Meaning |
| --- | --- |
| `type` | One of the types below. |
| `title` | Heading. Defaults to the metric label (and "by" the dimension). |
| `note` | One short line under the heading. |
| `span` | Columns, 1 to 3. Defaults: `stat`, `breakdown`, `signals` and most `analytics` blocks 1; `line`, `bar`, `stacked`, `table` 2; the `activity` block 3. |

Metric panels (`stat`, `line`, `bar`, `stacked`, `table`, `breakdown`) also take:

| Field | Meaning |
| --- | --- |
| `metric` | Required. A registered metric. |
| `by` | A dimension of it. Required for `stacked` and `breakdown`; refused on `bar` and ignored by `stat`. |
| `agg` | Gauges: `last` (default), `avg` or `max`. Sum metrics: how the period figure is taken, `sum` (default), `avg`, `max` or `last`; buckets themselves always add up. |
| `compare` | `false` hides the previous period for this panel. The board's compare toggle hides it for all. |
| `thresholds` | `{"warn": 450, "critical": 800, "direction": "above"}` (or `"below"`). At least one of `warn` and `critical`; with `above`, `critical` must be above `warn`. Drawn as quiet dashed rules; the panel states "Within limits", "Warning" or "Critical" with a small colored dot. It also decides which direction of change counts as good. |
| `kinds` | Signal kinds drawn on the chart: markers for plain signals, bands for conditions. Default: none for `stat`, all for charts. |

The panel types:

| Type | Shows |
| --- | --- |
| `stat` | The period's figure (total for sums, `agg` for gauges), change against the previous period, a sparkline and the threshold state. |
| `line` | A line per bucket. With `by`, one line per value (top six plus Other), with a legend that carries each value's figure. Without `by`, the previous period as a dashed line. |
| `bar` | One bar per bucket, previous period dashed. |
| `stacked` | Bars per bucket split by `by`. Folded small groups are hatched, Other is gray. |
| `table` | The same series as rows (newest first), one column per value with `by`, then the total. The accessible companion to a chart. |
| `breakdown` | Ranked rows for the whole period with their change (or share of the total without compare), plus the folded row. |
| `signals` | Open conditions first, then the period's signals, newest first, filtered by `kinds`. Severity is a small colored mark and a word. |
| `analytics` | A block of the built-in analytics: `{"type": "analytics", "query": "analytics.pulse", "block": "activity"}`. Blocks of `analytics.pulse`: `activity`, `pages`, `sources`, `campaigns`, `places`, `devices`, `networks`, `engagement`, `hours`, `quality`. Blocks of `analytics.funnels`: `funnel`, `forms`. These follow the range like the Analytics view and link to the same visit lists. |

Charts use the dashboard's validated categorical palette in light and dark mode. Colors follow the dimension value (the order of its `values` list), not its rank, so a value keeps its color across ranges.

## Alerts on metrics

Three rule trigger types (see [alerts.md](alerts.md)) read the module. Each only queries when a rule uses it and the site has the module.

```json
{
  "triggers": [
    { "type": "metric", "metric": "p95_latency_ms", "op": "above", "value": 800, "window_minutes": 60, "agg": "max", "severity": "critical" },
    { "type": "metric", "metric": "llm_cost_usd", "by": "feature", "op": "above", "value": 500, "window_minutes": 1440, "severity": "warn" },
    { "type": "metric_stale", "metric": "signups", "minutes": 180, "severity": "warn" },
    { "type": "signal", "kinds": ["cost_guard", "incident"], "severity": "warn", "resolve": true }
  ],
  "actions": [{ "id": "ntfy", "type": "ntfy", "url_env": "DOSSIER_ALERT_NTFY_URL" }],
  "throttle_minutes": 120
}
```

`metric` fires when a metric crosses a value:

| Field | Meaning |
| --- | --- |
| `metric`, `by?` | With `by`, each dimension value is checked and throttled separately. |
| `op`, `value` | `above` or `below` the value. |
| `window_minutes` | 1 minute to 31 days, default 60, rounded up to at least one grain. Buckets that start inside the window are combined like a stat panel: sums add up, gauges take `agg` (default `last`). |
| `severity` | `info` (default), `warn` or `critical`. Critical skips the throttle. |

A window without any stored point has no figure and never fires, so `below` stays quiet while a producer is down (that is what `metric_stale` is for). A breach fires once per window period and is then throttled per subject (`metric:<name>[:<value>]`) like any other alert. Messages read "API errors totals 14 over the last 1 h, above 10" or "Queue depth is 150, above 100" and link to the boards. Figures below the metric's k never fire. Rules that name a metric the site no longer has stay quiet.

`metric_stale` fires when no point of `metric` arrived for `minutes` (5 minutes to 31 days), from any producer or only from `source`. It fires once per silence (keyed by the last receipt) and again only after points resumed and stopped again. A metric that never received a point has no silence to report. Subject: `metric:<name>:stale`.

`signal` fires for signals of `kinds` (default all) at or above `severity` (default all): once for each plain signal, and once each time a condition opens or re-opens; repeating an open never fires again. With `"resolve": true` it also fires when a condition resolves. Critical signals are urgent. Subject: `signal:<kind>:<key>`.
