# Dossier thesis

This is the direction every version builds toward. Version designs (`docs/design/v0.*.md`) say what ships next; this page says why, and what must stay true.

## One tool shaped by many real sites

Dossier is grown, not designed up front. It is carved against real consumers, one at a time: a personal portfolio, a B2B services site doing outreach, a K-12 product with signed-in students, client sites, and more to come. For each one, an agent tailors Dossier to that site's actual questions using its real traffic. What turns out to be general goes back into Dossier; what is specific to that site stays in that site's configuration.

The goal is one tool that fits all of them closely, where each consumer gets exactly the analytics it needs and none of the parts it doesn't.

## What must stay true

**Every capability is opt-in, and invisible when off.** Outreach, inbox, relay ingest, embedding, custom metrics and boards, alerts and replay are modules. A site that does not use one gets no tab, no setup step, no extra tracker bytes, no extra queries and no extra routes for it. Growing the tool for one consumer must never make it heavier or more confusing for another.

**Domain knowledge lives in the consumer, not in Dossier.** Dossier provides mechanisms (collection paths, a metric registry, boards, presets, privacy modes). A consumer supplies its own vocabulary as data: which metrics, which boards, which goals, which pages matter. No consumer's names, events or assumptions appear in Dossier's code.

**Every real consumer stays green.** Each consumer is represented by a contract test (its configuration, its kind of traffic, the tabs it expects and the modules it does not use). Every change runs against all of them.

**Privacy is a mode the operator picks and Dossier enforces.** Dossier supports very different needs: following up on a link sent to one named person, cookieless visit analytics for anonymous visitors, aggregate-only metrics for audiences that must never be profiled. The operator chooses per site, and the server enforces the choice regardless of what a client or integration sends. Dossier never does cross-site tracking or tracking that survives clearing site data, and never evades a visitor's privacy signals.

**First-party and self-hosted.** Everything runs on the operator's own server and database. Third-party services are optional integrations, off by default.

## Built for agents to install

The intended install path is: the site owner hands Dossier to their coding agent. The agent inspects the site, picks a preset, wires collection, maps the site's own forms, events and backend facts to goals and metrics, writes the configuration, deploys and proves it works. It never needs to read Dossier's source.

That means:

- a shipped integration skill and `llms.txt` that lay out the decisions and commands step by step;
- JSON Schemas for every configuration file, so agents validate before they post;
- a CLI that is non-interactive, idempotent and machine-readable, with `init`, `doctor` and `verify`, and errors that say what to change;
- recipes per kind of site, written as walkthroughs an agent can follow end to end;
- a friction log from every agent-led integration. Each place an agent had to guess or read source becomes a fix before the next release.

Humans follow the same path. A tool an agent can install without help is a tool a person can too.

## How a carve works

1. Pick a real consumer and run Dossier against its real data.
2. Let an agent individualize it in the consumer's own repository: configuration, producers for its own metrics, boards for its own questions.
3. Find what was missing in Dossier and build it as a general mechanism, an opt-in module or a preset option, never as consumer-specific code.
4. Add the consumer's contract test and a recipe.
5. Fold the integration's friction log into docs, schemas, CLI checks and error messages.
6. Release, and upgrade every existing consumer.

The working checklist will live in `docs/design/carving.md` (added in 0.6).

## Where it goes next

Agents that install analytics are the first step. The next is agents that act on it: an interface (for example an MCP server) through which a site owner's agent reads the site's analytics, finds what to improve, proposes the change and checks afterward whether it helped. Dossier's deploy tracking and comparisons with the previous period are the start of that loop.
