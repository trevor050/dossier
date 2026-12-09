# AenTech cutover scorecard

The cutover gate for moving aeneastech.com from its homegrown pipeline to Dossier 0.4. Both systems run side by side on the same traffic. An element passes only when Dossier is at least on par, judged on real data in the side-by-side period (numbers agree within an explained tolerance; UI is as clear or clearer; nothing is missing). The lead decides; any "behind" keeps both running.

Status: `-` not built · `built` built, not compared · `behind` · `par` · `better`

| Area | Element | Old system (reference) | Dossier | Notes |
| --- | --- | --- | --- | --- |
| Collection | Page views, leave/engaged time, scroll, clicks | VisitBeacon + /api/hit | - | counts must agree daily; imported history agrees (below) |
| Collection | Web Vitals (LCP, INP, CLS=0, FCP, TTFB) | VisitBeacon | - | |
| Collection | JS errors, 404s (internal vs external referrer) | VisitBeacon | - | |
| Collection | Forms start/submit/invalid | VisitBeacon | - | |
| Collection | Section attention (deltas after tab returns) | VisitBeacon | - | |
| Collection | Chat funnel (click, ready, fail+reason, open, start, msgs) | LiveChat | - | |
| Collection | `?o=` token capture + URL strip (Next router safe) | VisitBeacon | - | |
| Collection | Cookieless for visitors, GPC respected | site | - | privacy page promises |
| Collection | Same-origin delivery under strict CSP | /api/hit | - | |
| Enrichment | Network org + ASN (local table), city/region/country | ip-org.ts | built | ASN on sessions + server events (all modes); Cloudflare location headers |
| Enrichment | Bot detection | UA regex | - | |
| Server | Contact success attribution (page, joined session) | contact route + join | - | |
| Server | Scanner lookups (incl. refused/limited) | logLookup | - | |
| Inbox | Every form stored even if email fails, delivery status | inbox-log | - | |
| Inbox | Chat transcripts per conversation + pre-chat form | inbox-log chat | - | |
| Inbox | Inbox UI: search, filters, staff-test hide, visit behind message, deep links | portal | - | |
| Team | `?isaentech` cookie, Access auto-sync, team networks per day | site + scripts | - | |
| Outreach | Manifest import, tokens, per-send records | outreach-links.py | built | |
| Outreach | Matching: token > own-domain scan > org > city; ambiguity; unconfirmed sends | aen_prospects.py | built | parity script zero-diff |
| Outreach | Rollups: ground truth vs inferred, small-n | aen_prospects.py | built | |
| Alerts | Form/chat pings with text, "not emailed" warning | visits-alerts.py | built | rules `inbox-forms`, `inbox-chats` (shadow on orange); same keys as the reference on all history (below) |
| Alerts | Prospect alerts: likely visit, own-domain scan (urgent), /contacted check, return | visits-alerts.py | built | rule `leads`; sender checks agree; prospect kinds untested on real data (no confirmed sends yet) |
| Alerts | Per-channel delivery, throttle, mention safety, minimal mode | visits-alerts.py | built | per-channel retries with backoff, delivery log incl. shadow; email (Resend) channel not ported |
| Dashboard | Overview: KPIs vs prior period, insights with n gates, trend | portal | built | Brief (sentences linking to evidence) + KPIs with deltas + trend; quality tiers |
| Dashboard | Prospects (score, confidence + evidence, timeline) | portal | built | |
| Dashboard | Campaigns (by arm/sender/domain/campaign/segment) | portal | built | |
| Dashboard | Accounts (orgs minus ISPs/hosting, target flag) | portal | built | |
| Dashboard | Acquisition, Content (+ drill-down), Behavior | portal | built | Sources, Attention (+ page drill), Flows, Actions, Visits as stories |
| Dashboard | Funnels (site, chat, scanner, forms) | portal | built | Actions tab; scanner via the actions explorer (server events) |
| Dashboard | Audience, Quality (vitals p75, errors, 404s, bots), Live | portal | built | Audience lives in Segments; vitals ratings need 10+ samples |
| Dashboard | Hot right now strip, sender checks | portal | built | |
| Dashboard | Brand (knight mark + wordmark), mobile 390px, state in URL | portal | built | brand_logo / brand_accent settings; hash state; filter sheet on phones |
| Ops | Access-only dashboard, data on orange, retention, backups | route + files | - | |
| Ops | History import (Nov 15 onward) | visits.jsonl | built | `dossier import aentech`, every 5 min on orange; numbers below |

## Side-by-side run on orange (from 2026-12-09)

Dossier runs on orange next to the portal, fed from the same archive: `dossier import aentech` reads `~/aen-visits/visits.jsonl` and `inbox.jsonl` (mounted read-only) every 5 minutes from its own cron line, and only rebuilds sessions with new lines. Compose project `dossier-sidebyside` in `~/dossier` (Postgres 17 + Dossier, loopback port 8790, secrets in `~/dossier/.env`). Nothing of the AenTech site, its containers, cron lines or scripts was changed. Bot retention on this instance is 90 days (the default 30 would prune the November history).

Check it any time (aggregates only):

```sh
ssh orange 'cd ~/dossier && set -a && . ./.env && set +a && docker run --rm --network host \
  -e REPORT=/r/report.html -e LEADS=/r/leads.json -e DOSSIER=http://127.0.0.1:8790/api/admin -e TOKEN=$DOSSIER_ADMIN_TOKEN \
  -v $HOME/aen-visits/public:/r:ro -v $HOME/dossier/app/scripts:/s:ro --entrypoint node dossier:sidebyside /s/aentech-parity.mjs'
```

`scripts/aentech-parity.mjs` aggregates the portal's own data blob the way its script does (aeneastech.com host, team excluded) and reads Dossier through the admin API.

### Headline numbers, 2026-12-09 09:05 UTC

History: 4,749 archive lines from 2026-11-15. aeneastech.com only, team traffic excluded in both. "All quality" is Dossier with the quality filter off (same population as the portal); "likely humans" is Dossier's default view.

| Metric | Range | Portal | Dossier, all quality | Dossier, likely humans | Portal, bots on | Dossier, bots on |
| --- | --- | --- | --- | --- | --- | --- |
| Visits | 7 days | 89 | 89 | 50 | 1,002 | 1,002 |
| People | 7 days | 71 | 70 | 35 | 841 | 840 |
| Page views | 7 days | 120 | 120 | 81 | 1,042 | 1,042 |
| Engaged visits (10 s+ or 2+ pages) | 7 days | 39 | 39 | 37 | 76 | 76 |
| Median engaged time | 7 days | 18.8 s | 18.9 s | 20.7 s | 9.6 s | 9.7 s |
| Bounce rate | 7 days | 56.2% | 56.2% | 26.0% | 92.4% | 92.4% |
| Conversions | 7 days | 2 | 2 | 2 | 2 | 2 |
| Visits | all time | 356 | 355 | 189 | 3,302 | 3,301 |
| People | all time | 293 | 289 | 144 | 2,547 | 2,537 |
| Page views | all time | 476 | 476 | 309 | 3,435 | 3,435 |
| Engaged visits | all time | 135 | 134 | 123 | 237 | 236 |
| Median engaged time | all time | 18.9 s | 18.9 s | 23.4 s | 7.7 s | 7.6 s |
| Bounce rate | all time | 62.1% | 62.3% | 34.9% | 92.8% | 92.9% |
| Conversions | all time | 10 | 10 | 10 | 10 | 10 |
| Web Vitals samples | all time | 8 | 8 | 5 | 20 | 20 |
| 404s, JS errors | all time | 0, 0 | 0, 0 | 0, 0 | 0, 0 | 0, 0 |

| Other element | Portal | Dossier |
| --- | --- | --- |
| Conversions by type, all time | contact 6, scanner search 2, phone 1, email 1 | contact 6, scan 2, tel 1, mailto 1 |
| Scanner, all time | domain searched in 2 visits, report viewed in 1; 7 lookups | funnel 2 → 1 → 0 (brief); 7 lookups (4 joined to a visit, 3 unattached) |
| Top pages (views), all time | / 238, /about 30, /contact 30, /packages 24, /services/ai-integration 20 | identical for every page in the top 12 (7 days and all time) |
| Sources (visits), 7 days | Direct 66, Email 11, Google 9, aentech.netlify.app 2 (Internal), Facebook 1 | Direct 66, Email 11, Google 9, aentech.netlify.app 2 (Referral), Facebook 1 |
| Inbox | 2 items, 1 team test (hidden by default) | 2 items, 1 team test (hidden by default) |
| Sender checks (/contacted visits), all time | 10 | 10 |
| Outreach | wave 1: 40 sends, none with `sent_at`; 0 prospects matched | same manifest imported: 40 sends, 7 arms, all planned; 0 prospects matched |

### Every difference, explained

- **Visits -1, engaged -1 (all time).** One tab stayed open across Eastern midnight. The portal counts a visit per Eastern day a tab was used; Dossier counts the session once (2 sessions span midnight; one had activity on its second day).
- **People -1 (7 days), -4 (all time), -10 with bots.** The portal adds up distinct network hashes per Eastern day. The hash rotates at UTC midnight (7 pm Eastern), so one hash covers parts of two Eastern days and the portal counts it twice when that network came back after 7 pm. Dossier counts each daily hash once. Counting Dossier's sessions the portal's way gives 292 + 1 (the midnight tab) = 293 and 2,546 + 1 = 2,547, exactly the portal's numbers.
- **Median engaged ±0.1 s.** The portal interpolates inside 1-second histogram buckets; Dossier takes the exact median.
- **Likely humans (Dossier's default) is about half the portal's number.** Dossier leaves out, all time, 92 visits from outside the US with no click or typing, 73 that reported no time and no interaction (a single page that never sent a leave event), and 1 from a hosting network with no interaction (7 days: 26, 12, 1). Every portal visit is still there with the quality filter on "All".
- **aentech.netlify.app is Internal in the portal, Referral in Dossier.** The portal hard-codes it (and `*.cloudflareaccess.com`) as an own domain. In Dossier, own hosts are the site's hosts; add it with `dossier site set aentech --add-host aentech.netlify.app` if it should count as internal (it would also let that origin send events).
- **Scanner lookups not tied to a visit.** Both systems join a lookup to a visit by the same rule (same network hash, within 30 minutes); 3 lookups had no matching visit in either. The portal still counts them under its lookup table, Dossier lists them as unattached server events.
- **Tabs with no page view.** 24 archive sessions (20 flagged as bots) have only leave or section lines. The portal never counts them as visits; the importer leaves them out too. Earlier, before this rule, they showed up in Dossier as visits with an invented landing page.
- **QA probes.** Sessions whose landing query contains `qa-test`, and lookups of the domain `qa-test`, are skipped by both (31 lines).

### What the real data showed about Dossier

- Fixed in this change: the outreach adapter read the network organization only from IPinfo/geo, never from `sessions.net_org` (the local ASN table's column), so the organization tier of matching could not fire on a site without IPinfo. Inbox messages had the same gap for their network organization.
- The archive has no city or region (the site's lines carry only the country), so Dossier's data check warns "none of the last 45 visits has a city". The portal's Region/City audience rows are "(unknown)" for the same reason. Cloudflare location headers are not reaching the site.
- Network organization and ASN are only on lines since about Dec 8 (when the site started logging them), so Accounts and the "Who" breakdown are mostly "unknown network" for older history. Not fixable for the past; new lines carry it.
- Section reading depth from sparse deltas: the beacon reports only the sections that gained time since the last hide, so a section's position is inferred from the lines it appears in. Reach can then grow further down the page (e.g. +50 on a later section). The portal has the same limitation. A DOM-order hint from the beacon would fix both.
- Nothing is matched to prospects yet because no wave-1 send has a `sent_at`. Fill it in the manifest (or the CRM) and re-run `dossier outreach import` on orange.

## Alerts side by side (from 2026-12-09)

Dossier's rules engine (`docs/alerts.md`) runs on the orange instance in **shadow mode only**: `DOSSIER_ALERTS=shadow` in its compose file (dossier and cli services), no `DOSSIER_ALERT_*` channel variables set, and the `aentech` preset installed with every rule in shadow. Each message it would send is composed and written to `alert_deliveries` with status `shadow`; nothing leaves the box. visits-alerts.py, its cron line, state and `alerts.env` are untouched.

### What visits-alerts.py alerts on

Visit-log moments, grouped into one digest per subject (a prospect, a target organization by network name, or one visit), at most one per subject every 30 minutes unless a moment is urgent or forced; a session must be 90 s old ("settled"); only events of the last 24 h are new; sent keys are kept 8 days; the first run marks everything older than 15 minutes as sent. Bots, the demo/staff host, team networks (opened the staff site that UTC day, `AEN_STAFF_NETWORK_ORGS`, staff lines) and mail-scanner sessions (3+ tokens from one network in 10 minutes, cloud/security vendors, sub-second single-page visits without interaction) never alert.

| Kind | Fires when | Key | Throttle |
| --- | --- | --- | --- |
| first | first settled use of an outreach token | `first:<token>` | digest |
| return | token used again on a later Eastern day | `return:<token>:<day>` | digest |
| likely | tokenless visit resolves to one prospect, confidence >= 0.6, confirmed send | `likely:<sid>:<pid>` | digest |
| ambiguous | visit (or a scan of a shared domain) fits 2+ prospects equally | `ambiguous:<sid>` | digest (urgent for scans) |
| verify | someone opens /contacted (plus "used the sender check" on its form) | `verify:<sid>` | never throttled |
| optout | a prospect clicks the "No thanks" mailto | `optout:<sid>` | digest |
| intent | prospect or target org: intent page view, tel/mailto click, call-to-action click, form start/submit, chat open, scanner use | `intent:<sid>:<what>` | digest |
| ownscan | a prospect's domain scanned after a confirmed send, resolved to that prospect | `ownscan:<sid>` / `ownscan:n:<net>:<domain>:<day>` | urgent |
| chat | a visit starts a chat | `chat:<sid>` | urgent; dropped unless the subject is a named lead (the inbox alert pings it) |
| contact | contact form server line | `contact:<ts>:<net>` | urgent; same drop rule |

Inbox moments: every form (one message each, never throttled; "EMAIL NOT DELIVERED" headline and ntfy priority 5 when the email failed; `[staff test]` / `[demo]` prefixes, still sent; a prospect line from email, email domain or place), and chat lines (one message per conversation per run with its new lines, only when a visitor or pre-chat form line is among them; "New chat" for the first one). Delivery is tracked per line and channel; a failed channel is retried alone next minute. Channels: ntfy (minimal text on public ntfy.sh), a Discord or Slack webhook (Discord: markdown and mention escaping, `allowed_mentions: {parse: []}`, 1,990-character pieces), email through Resend.

### Parity

| Element | visits-alerts.py | Dossier | Status |
| --- | --- | --- | --- |
| Every alert kind above, with the same dedupe key | yes | yes (`aen_` session ids) | par |
| Digest per subject, 30-min throttle, urgent/forced bypass, 90 s settle, 24 h window, 8-day dedupe, 15-min first-run backfill | yes | yes, per rule | par |
| Mail-scanner exclusion | yes | same three rules | par |
| Team exclusion | staff-site network that UTC day, as of the run | stored team flags (Access sign-ins, `?isaentech`, staff-site networks) | par (see differences) |
| Inbox form/chat messages, prefixes, "not delivered" headline | yes | yes | par |
| Prospect line on inbox messages | email, email domain, place match | email, email domain, joined visit's match | behind on place-only matches |
| Mention/markdown safety, control characters | visitor text in inbox messages | visitor text everywhere, digests too | better |
| Per-channel delivery, never duplicate a delivered channel | yes, retried every minute for 8 days | yes, backoff 1 to 30 min, 8 attempts, permanent 4xx stops | par |
| Minimal detail on public ntfy.sh | yes | yes (`detail: auto`) | par |
| Email channel (Resend) | yes | not ported (generic webhook instead) | behind if AenTech uses it |
| Delivery log, shadow mode, test sends, rules per site | no | yes | better |

### Comparison on the real archive (2026-11-15 to 2026-12-09 10:00 UTC)

Both sides were replayed every 15 minutes over the whole archive, each moment counted once: visits-alerts.py by `scripts/aentech-alerts-reference.py` (imports the script read-only, never sends or writes), Dossier by `dossier alerts detect --rules`. `scripts/aentech-alerts-compare.mjs` maps ids and diffs the keys.

```sh
ssh orange 'python3 -B - --from 2026-11-15T00:00:00Z --to 2026-12-09T10:00:00Z --step 15' < scripts/aentech-alerts-reference.py > ref.json
ssh orange 'cd ~/dossier && docker compose run --rm -T cli alerts detect --site aentech --from 2026-11-15T00:00:00Z --to 2026-12-09T10:00:00Z --step 15 --rules --json' > dossier.json
ssh orange 'cd ~/dossier && docker compose run --rm -T cli alerts log --site aentech --mode shadow --json' > shadow.json
node scripts/aentech-alerts-compare.mjs ref.json dossier.json shadow.json
```

| Alert kind | visits-alerts.py | Dossier | Same key |
| --- | --- | --- | --- |
| Form submission | 1 | 1 | 1 |
| Chat conversation | 1 | 1 | 1 |
| Sender check (/contacted) | 10 | 8 | 8 |
| Every other kind | 0 | 0 | - |

The reference's own state file (last 8 days) lists 3 visit keys and 2 inbox lines: the 2 inbox lines and 2 of the sender checks are the ones above; the third key is a contact line its first run marked as handled (bookkeeping, never sent; Dossier leaves it out too because it has no named lead).

**Every difference, explained**

- **2 sender checks only in the reference (2026-12-09 01:39 and 03:21 UTC).** Both came from a network that opened the staff site at 04:37 the same day. visits-alerts.py decides at run time, so it pinged on the team's own visits; the importer marks a network as team for its whole UTC day, so in this replay Dossier knew better in hindsight. Live, both would have pinged: a network only becomes team when it signs in. Not an improvement to claim.
- **No prospect, intent or scan alerts on either side.** No wave-1 send has a `sent_at` (no confirmed send means no match, by design in both), and network organizations are only on lines since Dec 8, with no target-organization traffic since. These kinds are covered by tests on synthetic data only; compare again after sends are confirmed.
- **Target organizations by name.** The reference matches its own word list (school, district, township, police, library, "state of new jersey" ...); Dossier uses the site's `target_words` (default list differs slightly: no "education"/"fire"/"village of", adds "public schools", "fire district" ...) plus the `k12`/`gov` segments. Set `target_words` on the aentech site to the reference list before cutover if exact parity matters. NJEDGE-style research and education networks get a per-visit subject in both.
- **Prospect matching** uses Dossier's attribution (the Prospects tab's rulings: strict tiers, inferred sends through a used link) instead of the reference's `Book.resolve`; they can differ on edge cases once sends are confirmed.

Unexplained differences: none.
