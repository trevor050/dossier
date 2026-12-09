# AenTech cutover scorecard

The cutover gate for moving aeneastech.com from its homegrown pipeline to Dossier 0.4. Both systems run side by side on the same traffic. An element passes only when Dossier is at least on par, judged on real data in the side-by-side period (numbers agree within an explained tolerance; UI is as clear or clearer; nothing is missing). The lead decides; any "behind" keeps both running.

Status: `-` not built · `built` built, not compared · `behind` · `par` · `better`

| Area | Element | Old system (reference) | Dossier | Notes |
| --- | --- | --- | --- | --- |
| Collection | Page views, leave/engaged time, scroll, clicks | VisitBeacon + /api/hit | - | counts must agree daily |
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
| Alerts | Form/chat pings with text, "not emailed" warning | visits-alerts.py | - | |
| Alerts | Prospect alerts: likely visit, own-domain scan (urgent), /contacted check, return | visits-alerts.py | - | |
| Alerts | Per-channel delivery, throttle, mention safety, minimal mode | visits-alerts.py | - | |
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
| Ops | History import (Nov 15 onward) | visits.jsonl | - | |
