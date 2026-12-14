# Alerts

Dossier can ping Discord, ntfy or any webhook when something worth a human's attention happens on a site: a form submission, a chat, a prospect opening their email link, someone checking that your cold email is real, a target organization reading your pricing page, or a backend metric breaching a threshold.

Alerts are **rules** per site. A rule says which moments it cares about (triggers), which of those count (conditions), where the message goes (actions), and how often it may speak (dedupe, throttle, aggregation). Every message a rule composes is written to a delivery log, including the ones it does not send.

## Turning it on

```sh
# A preset rule set (installed in shadow mode: it logs, it does not send)
npx dossier alerts preset visit-log --site my-site
npx dossier alerts list --site my-site

# Where messages go: environment variables, never the database
DOSSIER_ALERT_DISCORD_URL=https://discord.com/api/webhooks/...
DOSSIER_ALERT_NTFY_URL=https://ntfy.sh/<topic>
DOSSIER_ALERT_NTFY_TOKEN=tk_...            # optional, for protected topics

# Watch the log for a while (dashboard: Settings, Alerts), then go live per rule
npx dossier alerts set leads --live --site my-site
```

`dossier serve` evaluates the rules every 30 seconds (`DOSSIER_ALERTS_INTERVAL`) and two seconds after a new inbox message. On serverless hosts, run `npx dossier alerts run` from a scheduler (every minute is a good default).

`DOSSIER_ALERTS` sets the instance-wide mode:

| Value | Effect |
| --- | --- |
| `on` (default) | Each rule's own mode: shadow rules log, live rules send. |
| `shadow` | Every rule only logs, whatever its own mode says. Use it on staging or a side-by-side instance. |
| `off` | Rules are not evaluated. |

## Triggers

| Trigger | Fires when | Key (deduped per rule) |
| --- | --- | --- |
| `inbox_form` | A form submission is stored | `msg:<message id>` |
| `inbox_chat` | Chat lines are stored (batched per conversation; a batch with only your own replies stays quiet) | `msg:<line id>` |
| `link_first` | A prospect's tracked link is used for the first time | `first:<link code>` |
| `link_return` | The link is used again on a later day (site time zone) | `return:<link code>:<day>` |
| `prospect_likely` | A visit without a link matches one prospect (Dossier's attribution, the Prospects tab's) | `likely:<sid>:<prospect>` |
| `prospect_ambiguous` | A visit fits two or more prospects equally (credits nobody) | `ambiguous:<sid>` |
| `own_scan` | A prospect's own domain is scanned after a confirmed send (urgent) | `ownscan:<sid>` |
| `sender_check` | Someone opens the `sender_check_page` (never throttled) | `verify:<sid>` |
| `optout` | A prospect clicks an opt-out ("No thanks") | `optout:<sid>` |
| `intent` | A prospect or target organization views an intent page, clicks to call or email, clicks a call to action, starts or submits a form, opens chat or runs a scan | `intent:<sid>:<what>` |
| `visit_chat` | A visit starts a chat conversation (visit log) | `chat:<sid>` |
| `contact` | A contact conversion server event (site setting `conversion_events`) | `contact:<ts>:<network>` |
| `server_event` | Any event of the listed types (`quote_*`) with the listed fields (`tier=enterprise`) | `event:<type>:<ts>:<sid>` |
| `target_first_visit` | First visit from a target organization's network | `target:<org>` |
| `account_return` | A target organization comes back on a new day | `account:<org>:<day>` |
| `metric`, `metric_stale`, `signal` | A registered metric crosses a threshold, a producer goes silent, or a signal fires (requires the `metrics` module; see [metrics.md](metrics.md)) | per rule and episode/signal |

Moments are grouped by **subject**: a prospect (`p:`), a target organization (`org:`), one visit (`sess:`), a network without a visit (`net:`), one form, one chat conversation. One message per subject per pass. Prospects are recognized by their link, by the network their link was used from that day, or by a match; target organizations by the site's `target_words` and `target_segments`. Mail security scanners (three links opened from one network within ten minutes, cloud networks, sub-second single-page visits) never count.

Trigger options: `force` (skip the throttle), `urgent` (skip the throttle, ntfy priority 5), `subjects: "named"` (only moments about a prospect or target organization, which then ride along in that subject's digest), `pages` and `cta` (intent), `events` and `props` (server events).

## Conditions

| Condition | Meaning |
| --- | --- |
| `hosts` / `exclude_hosts` | Only / never these site hosts. `exclude_hosts_mode: "tag"` keeps them with a `[demo]` prefix. |
| `staff` | Team traffic: `exclude` (default for visit triggers), `include` (default for the inbox; tagged `[staff test]`), `only`. |
| `quality` | Visit quality tiers that count, e.g. `["light", "engaged", "converted"]`. |
| `segments` | Network segments that count, e.g. `["k12", "gov"]`. |
| `verified` | Inbox: `true` = only lines your backend posted with the server key; `false` = only browser-captured lines. |
| `min_confidence` | Likely prospect visits: minimum match confidence (default 0.6). |
| `pages` | The moment's page must match (`/pricing`, `/services/*`). |

## Actions

```json
{ "id": "discord", "type": "discord", "url_env": "DOSSIER_ALERT_DISCORD_URL", "detail": "auto" }
{ "id": "ntfy", "type": "ntfy", "url_env": "DOSSIER_ALERT_NTFY_URL", "token_env": "DOSSIER_ALERT_NTFY_TOKEN" }
{ "id": "crm", "type": "webhook", "url_env": "DOSSIER_ALERT_CRM_URL" }
```

Actions name environment variables (they must start with `DOSSIER_ALERT_`). The URL, topic and token are read only when sending; they never enter the database, the delivery log or error messages. A `webhook` pointed at Discord or Slack gets that service's format; anything else gets JSON `{title, text, urgent, kind, link}`.

`detail`: `full`, `minimal` (no names, organizations, networks or places), or `auto` (minimal on the public ntfy.sh server, where anyone who guesses the topic can read it; full elsewhere).

**Safety.** Visitor text (form fields, chat lines, page paths, network names) is cleaned of control and direction-override characters everywhere, `@everyone` and `@here` are neutralized everywhere, and in Discord markdown and mention syntax (`<@id>`, `<@&role>`, `<#channel>`, masked links) are escaped; Discord requests also carry `allowed_mentions: {"parse": []}`.

## Dedupe, throttle, aggregation, retries

- **Dedupe.** A rule handles each moment key once. Keys are claimed atomically before anything is sent, so two processes never both send. Keys are remembered `dedupe_days` (default 8). Metric breaches and silences (`metric`, `metric_stale`) are conditions: a rule remembers handling one for as long as it holds, however long that is (see docs/metrics.md).
- **Settle.** Visit moments wait `hold_seconds` (default 90) after the visit started, so a digest sees the whole visit.
- **Throttle.** One message per subject per `throttle_minutes` (default 30). Moments that arrive in between are kept and go out with the subject's next message. Urgent and forced moments skip it.
- **Quiet aggregation.** With `quiet_seconds`, a subject waits until it has been quiet that long (at most `quiet_max_seconds`) and then goes out as one message.
- **Backfill.** A new rule records moments older than `backfill_minutes` (default 15) as handled without sending: no history flood. Metric breaches and silences hold now and are never backfilled: a new rule sends the ones it observes.
- **Retries.** Each channel is its own delivery. A failed one is retried alone after 1, 2, 4 ... 30 minutes (8 attempts; a 4xx other than 408/429 stops at once); one that succeeded is never sent again. Long Discord messages are split into pieces and a retry continues after the delivered ones. A retry checks the rule as it is at that moment: switched to shadow (or `DOSSIER_ALERTS=shadow`) turns it into a shadow entry, disabled or deleted cancels it. Stored errors are a fixed class (`HTTP 502`, `timeout`, `network error`) plus a short snippet with every part of the URL, topic and token removed.
- **Concurrency.** The throttle check, the claim, the delivery rows and the subject's last-message time are written in one transaction, serialized per rule and subject (a Postgres advisory lock), so several processes never send two digests for one subject and a crash in between loses nothing.

## Delivery log, test sends, API

Every message is logged per channel in `alert_deliveries` with its title, text and request bodies: `sent`, `retrying`, `failed`, `cancelled` (rule disabled before it went out), `shadow` (composed, not sent) or `test`. **Test** (dashboard) or `dossier alerts test <rule>` composes what the rule would send now for its most recent subject and logs it as a test; it never sends. The log is kept `DOSSIER_ALERT_LOG_DAYS` (default 30).

```
GET  ?api=alerts                       rules, global mode, which channel variables are set (never their values)
GET  ?api=alert_deliveries&rule=&mode=&limit=
POST ?api=alert_rule                   {id, name?, enabled?, shadow?, spec?, position?} or {id, delete: true}
POST ?api=alert_test                   {id}
POST ?api=alert_preset                 {preset: "visit-log"}
```

A rule spec:

```json
{
  "triggers": [{ "type": "sender_check" }, { "type": "intent", "pages": ["/pricing", "/services/*"] }],
  "conditions": { "staff": "exclude", "quality": ["light", "engaged", "converted"] },
  "actions": [{ "id": "discord", "type": "discord", "url_env": "DOSSIER_ALERT_DISCORD_URL" }],
  "throttle_minutes": 30,
  "hold_seconds": 90,
  "template": { "title": "Hot lead on {{site}}", "body": "{{details}}" }
}
```

Template placeholders: `{{title}}`, `{{details}}` (the composed text), `{{what}}`, `{{who}}`, `{{link}}`, `{{site}}`. Values are escaped per channel.

## The `visit-log` preset

A starting rule set for a site with an inbox and outreach: `inbox-forms` (every form with its text, "EMAIL NOT DELIVERED" headline when the site's email failed, team tests and forms from `staff_hosts` tagged but sent), `inbox-chats` (one message per conversation per pass), and `leads` (every prospect and target-organization trigger above, 30-minute digests, sender checks never throttled, own-domain scans urgent; contact and visit-log chat only ride along in a named lead's digest because the inbox rules already ping every form and chat). Team traffic and the site's `staff_hosts` are left out of `leads`.

## CLI

```
dossier alerts list | preset <name> | set <rule> [--enable|--disable] [--live|--shadow]
               run [--now ISO] | test <rule> | log [--rule R] [--mode M] [--json]
               detect [--now ISO] | detect --from ISO --to ISO [--step 10] [--rules] [--json]
```

`detect` lists moments without touching any state; with `--from/--to` it replays passes and reports each moment once (with `--rules`, only what the enabled rules would pick). Use it to compare rules against another alerting system over the same period.
