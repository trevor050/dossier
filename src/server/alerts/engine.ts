import { randomBytes } from 'node:crypto';
import { dashboardBase } from '../notify.js';
import { inTransaction, type Db } from '../db.js';
import { logError } from '../http.js';
import { log } from '../log.js';
import { loadSites, moduleOn, type Site } from '../sites.js';
import { backoffMs, buildPayload, MAX_ATTEMPTS, sendPayload, type Env, type FetchFn, type Payload } from './channels.js';
import { applyTemplate, composeChat, composeDigest, composeForm, tagsOf, type Message } from './compose.js';
import { detectMoments, LIKELY_DEFAULT, type DetectContext, type Moment } from './detect.js';
import { composeMetric, currentSignalKeys, metricConditions, METRIC_TRIGGERS, metricMoments } from '../metrics/alerts.js';
import { metricsOn } from '../metrics/ingest.js';
import { configKey, INBOX_TRIGGERS, pageMatches, parseSpec, SpecError, type Conditions, type RuleSpec, type TriggerSpec } from './spec.js';

/**
 * Alert engine
 * ------------
 * One pass per site: detect moments (detect.ts), then for every enabled rule:
 *
 *   1. keep the moments of its triggers that pass its conditions and have settled
 *      (`hold_seconds` after their visit started);
 *   2. first evaluation of a rule: moments older than `backfill_minutes` are recorded as
 *      handled without a message (no history flood when a rule is created);
 *   3. drop moments the rule already handled (alert_moments, kept `dedupe_days`; signal
 *      moments claimed under an earlier build's key form count too). Metric conditions (`metric`, `metric_stale`) hold now
 *      rather than happen once: their state is kept per rule in `metric_alert_state` until the
 *      condition ends, dated by the rule's first observation and never backfilled;
 *   4. group the rest per subject; a subject messaged within `throttle_minutes` waits
 *      (its moments go out with the next digest) unless a moment is urgent or forced;
 *      `quiet_seconds` holds a subject until it has been quiet that long (at most
 *      `quiet_max_seconds`);
 *   5. claim the moment keys atomically (INSERT ... ON CONFLICT DO NOTHING RETURNING), so
 *      two runners never both send, compose ONE message from the claimed moments, and log
 *      one delivery row per action with the exact request bodies (never the URL or token).
 *
 * Shadow rules (and every rule while DOSSIER_ALERTS=shadow) stop at the log: status
 * `shadow`, nothing sent. Live deliveries are sent right away; a failed channel is retried
 * alone with backoff (1, 2, 4 ... 30 minutes, 8 attempts) from its stored payload, and a
 * channel that succeeded is never sent again.
 */

export type AlertsMode = 'off' | 'shadow' | 'on';

/** DOSSIER_ALERTS: off (no evaluation), shadow (log only, whatever the rules say), on (default: each rule's own mode). */
export function alertsMode(env: Env = process.env): AlertsMode {
  const v = (env.DOSSIER_ALERTS ?? '').trim().toLowerCase();
  return v === 'off' || v === '0' || v === 'false' ? 'off' : v === 'shadow' ? 'shadow' : 'on';
}

export type RuleRow = {
  site_id: string;
  id: string;
  name: string;
  enabled: boolean;
  shadow: boolean;
  spec: RuleSpec;
  position: number;
  started_at: string | null;
  updated_at: string;
};

type RawRule = Omit<RuleRow, 'spec' | 'started_at' | 'updated_at'> & { spec: unknown; started_at: Date | string | null; updated_at: Date | string };

const iso = (t: Date | string | number | null) => (t === null ? null : new Date(t).toISOString());

/** Rules of one site (or all), in order. A stored spec that no longer validates is skipped with a log line. */
export async function loadRules(db: Db, siteId?: string): Promise<RuleRow[]> {
  const { rows } = await db.query<RawRule>(
    `SELECT site_id, id, name, enabled, shadow, spec, position, started_at, updated_at FROM alert_rules
      WHERE ($1::text IS NULL OR site_id = $1) ORDER BY site_id, position, id`,
    [siteId ?? null],
  );
  const out: RuleRow[] = [];
  for (const r of rows) {
    try {
      out.push({ ...r, spec: parseSpec(r.spec), started_at: iso(r.started_at), updated_at: iso(r.updated_at)! });
    } catch (err) {
      log('warn', 'alert rule skipped: invalid spec', { site: r.site_id, rule: r.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

export type RuleInput = { id: string; name?: string; enabled?: boolean; shadow?: boolean; spec?: unknown; position?: number };

/** Create or update a rule. A spec change restarts its backfill (`started_at` reset) only when triggers change. */
export async function saveRule(db: Db, siteId: string, input: RuleInput): Promise<RuleRow> {
  const existing = (await loadRules(db, siteId)).find((r) => r.id === input.id);
  const spec = input.spec !== undefined ? parseSpec(input.spec) : existing?.spec;
  if (!spec) throw new SpecError('spec is required for a new rule');
  const name = (input.name ?? existing?.name ?? input.id).trim().slice(0, 80) || input.id;
  const triggersChanged = existing && JSON.stringify(existing.spec.triggers) !== JSON.stringify(spec.triggers);
  await db.query(
    `INSERT INTO alert_rules (site_id, id, name, enabled, shadow, spec, position)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (site_id, id) DO UPDATE SET name = EXCLUDED.name, enabled = EXCLUDED.enabled, shadow = EXCLUDED.shadow,
       spec = EXCLUDED.spec, position = EXCLUDED.position, updated_at = NOW(),
       started_at = CASE WHEN $8::boolean THEN NULL ELSE alert_rules.started_at END`,
    [
      siteId, input.id, name, input.enabled ?? existing?.enabled ?? true, input.shadow ?? existing?.shadow ?? true, JSON.stringify(spec),
      input.position ?? existing?.position ?? 0, triggersChanged === true,
    ],
  );
  return (await loadRules(db, siteId)).find((r) => r.id === input.id)!;
}

export async function deleteRule(db: Db, siteId: string, id: string): Promise<boolean> {
  const { rows } = await db.query(`DELETE FROM alert_rules WHERE site_id = $1 AND id = $2 RETURNING id`, [siteId, id]);
  await db.query(`DELETE FROM alert_moments WHERE site_id = $1 AND rule_id = $2`, [siteId, id]);
  await db.query(`DELETE FROM alert_subjects WHERE site_id = $1 AND rule_id = $2`, [siteId, id]);
  return rows.length > 0;
}

// ---- conditions --------------------------------------------------------------------------

export function passes(c: Conditions, m: Moment): boolean {
  const inbox = INBOX_TRIGGERS.has(m.trigger);
  const staff = c.staff ?? (inbox ? 'include' : 'exclude');
  if (staff === 'exclude' && m.facts.staff) return false;
  if (staff === 'only' && !m.facts.staff) return false;
  const host = m.facts.host;
  if (c.hosts?.length && (!host || !c.hosts.includes(host))) return false;
  if (c.exclude_hosts?.length && host && c.exclude_hosts.includes(host) && (c.exclude_hosts_mode ?? 'drop') === 'drop') return false;
  if (c.quality?.length && !inbox && m.facts.tier && !c.quality.includes(m.facts.tier)) return false;
  if (c.segments?.length && !inbox && (!m.facts.who || !c.segments.includes(m.facts.who))) return false;
  if (c.verified !== undefined && inbox && m.facts.verified !== c.verified) return false;
  if (m.trigger === 'prospect_likely' && (m.facts.confidence ?? 0) < (c.min_confidence ?? LIKELY_DEFAULT)) return false;
  if (c.pages?.length && !pageMatches(c.pages, m.facts.page)) return false;
  return true;
}

/** The moments a rule would consider now (before dedupe and throttle). */
export function ruleMoments(rule: RuleRow, moments: readonly Moment[], now: number): Moment[] {
  const spec = rule.spec;
  const triggerFor = (m: Moment): TriggerSpec | undefined =>
    spec.triggers.find((t) => t.type === m.trigger && (m.config === undefined || m.config === configKey(t)));
  const windowStart = now - spec.window_hours * 3_600_000;
  const out: Moment[] = [];
  const seen = new Set<string>();
  for (const m of moments) {
    const t = triggerFor(m);
    // Metric conditions hold now (dated `now` here, by the rule's first observation in runRule).
    if (!t || (!isCondition(m) && m.at < windowStart) || m.at > now + 60_000 || seen.has(m.key)) continue;
    seen.add(m.key);
    if (t.subjects === 'named' && !m.named) continue;
    if (!passes(spec.conditions, m)) continue;
    // Metric thresholds and staleness share moments across rules with the same trigger; each rule's own severity decides urgency.
    const own = t.type === 'metric' || t.type === 'metric_stale' ? t.severity === 'critical' : m.urgent;
    const urgent = t.urgent ?? (t.subjects === 'named' ? false : own);
    out.push({ ...m, urgent, force: t.force ?? (t.subjects === 'named' ? false : m.force || urgent) });
  }
  return out;
}

const CONDITIONS = new Set(['metric', 'metric_stale']);
const isCondition = (m: Moment) => CONDITIONS.has(m.trigger);
const conditionTriggers = (spec: RuleSpec) => spec.triggers.filter((t) => CONDITIONS.has(t.type));

/**
 * The rule's state of its metric conditions. Rows of conditions that ended (a trigger that evaluated
 * without producing the key, or a trigger the rule no longer has) are removed; the conditions held
 * now are recorded (first observation = now) and returned with that date and whether the rule has
 * handled them. A trigger whose evaluation failed keeps its rows.
 */
async function conditionState(db: Db, siteId: string, rule: RuleRow, conds: Moment[], evaluated: ReadonlySet<string>, now: number): Promise<Map<string, { first: number; handled: boolean }>> {
  const configs = conditionTriggers(rule.spec).map(configKey);
  await db.query(
    `DELETE FROM metric_alert_state WHERE site_id = $1 AND rule_id = $2
        AND (config <> ALL($3::text[]) OR (config = ANY($4::text[]) AND moment_key <> ALL($5::text[])))`,
    [siteId, rule.id, configs, configs.filter((c) => evaluated.has(c)), conds.map((m) => m.key)],
  );
  const out = new Map<string, { first: number; handled: boolean }>();
  if (!conds.length) return out;
  const at = new Date(now).toISOString();
  const { rows } = await db.query<{ moment_key: string; first_seen_at: Date | string; handled_at: Date | string | null }>(
    `INSERT INTO metric_alert_state (site_id, rule_id, moment_key, config, first_seen_at, last_seen_at)
     SELECT $1, $2, k, c, $5::timestamptz, $5::timestamptz FROM unnest($3::text[], $4::text[]) AS u(k, c)
     ON CONFLICT (site_id, rule_id, moment_key) DO UPDATE SET last_seen_at = GREATEST(metric_alert_state.last_seen_at, EXCLUDED.last_seen_at)
     RETURNING moment_key, first_seen_at, handled_at`,
    [siteId, rule.id, conds.map((m) => m.key), conds.map((m) => m.config ?? ''), at],
  );
  for (const r of rows) out.set(r.moment_key, { first: Math.min(new Date(r.first_seen_at).getTime(), now), handled: r.handled_at !== null });
  return out;
}

/** Mark metric conditions handled by the rule (claimed, recorded or found handled); they stay handled until they end. */
async function handleConditions(db: Db, siteId: string, ruleId: string, ms: Moment[], now: number): Promise<void> {
  const keys = ms.filter(isCondition).map((m) => m.key);
  if (!keys.length) return;
  await db.query(
    `UPDATE metric_alert_state SET handled_at = $4::timestamptz WHERE site_id = $1 AND rule_id = $2 AND moment_key = ANY($3::text[]) AND handled_at IS NULL`,
    [siteId, ruleId, keys, new Date(now).toISOString()],
  );
}

const settled = (m: Moment, spec: RuleSpec, now: number) => m.sessionStart === null || m.sessionStart <= now - spec.hold_seconds * 1000;

// ---- composing a group ----------------------------------------------------------------------

export type EngineOptions = {
  now?: number;
  env?: Env;
  fetch?: FetchFn;
  mode?: AlertsMode;
  /** Dashboard URL for links (default from DOSSIER_PUBLIC_URL). */
  dashboard?: string;
  siteId?: string;
};

function composeGroup(subject: string, ms: Moment[], ctx: DetectContext, rule: RuleRow, dashboard: string): Message | null {
  const c = rule.spec.conditions;
  const tags = tagsOf(ms, c.exclude_hosts_mode === 'tag' ? (c.exclude_hosts ?? []) : []);
  let msg: Message | null;
  if (METRIC_TRIGGERS.has(ms[0]!.trigger)) msg = composeMetric(subject, ms, ctx, { dashboard, tags });
  else if (ms[0]!.trigger === 'inbox_form') msg = composeForm(ms[0]!.message!, ctx, { dashboard, tags });
  else if (ms[0]!.trigger === 'inbox_chat') {
    const lines = ms.map((m) => m.message!);
    // Greetings and our own replies alone don't ping.
    if (!lines.some((l) => l.from === 'visitor' || l.from === 'form')) return null;
    const thread = subject.slice('chat:'.length);
    const all = ctx.threads.get(thread) ?? lines;
    const lead = all.find((l) => l.from === 'visitor' || l.from === 'form');
    msg = composeChat(thread, lines, lead ? lines.some((l) => l.id === lead.id) : false, ctx, { dashboard, tags });
  } else msg = composeDigest(subject, ms, ctx, { dashboard, tags });
  if (msg && rule.spec.template) {
    const lead = ms[0]!;
    msg = applyTemplate(msg, rule.spec.template, { who: subject, what: lead.label, site: ctx.site.name || ctx.site.id });
  }
  return msg && { ...msg, urgent: ms.some((m) => m.urgent) };
}

function groups(rule: RuleRow, ms: Moment[]): Map<string, Moment[]> {
  const out = new Map<string, Moment[]>();
  for (const m of ms) {
    // Forms are one message each; chats one per conversation; visit moments one digest per subject.
    const g = `${INBOX_TRIGGERS.has(m.trigger) ? m.trigger : 'visit'}|${m.subject}`;
    out.set(g, [...(out.get(g) ?? []), m]);
  }
  void rule;
  return out;
}

const newGroupId = () => `ag_${randomBytes(9).toString('base64url')}`;

/**
 * The keys among `ms` the rule already handled. Signal moments claimed by an earlier build carry
 * the producer's raw key where the hash now is: those claims are read back in today's form.
 */
async function handledMoments(db: Db, siteId: string, ruleId: string, ms: Moment[]): Promise<Set<string>> {
  if (!ms.length) return new Set();
  const keys = ms.map((m) => m.key);
  const { rows } = await db.query<{ key: string }>(
    `SELECT key FROM alert_moments WHERE site_id = $1 AND rule_id = $2 AND key = ANY($3::text[])`, [siteId, ruleId, keys],
  );
  const found = new Set(rows.map((r) => r.key));
  const open = ms.filter((m) => m.trigger === 'signal' && !found.has(m.key));
  if (open.length) {
    const tags = [...new Set(open.map((m) => m.key.split(':', 2).join(':') + ':'))];
    const legacy = await db.query<{ key: string }>(
      `SELECT key FROM alert_moments WHERE site_id = $1 AND rule_id = $2 AND key LIKE ANY($3::text[]) AND key <> ALL($4::text[])`,
      [siteId, ruleId, tags.map((t) => `${t}%`), keys],
    );
    for (const r of legacy.rows) for (const k of currentSignalKeys(r.key)) found.add(k);
  }
  return new Set(keys.filter((k) => found.has(k)));
}

/** Record moments as handled; returns the keys this call claimed (others were claimed concurrently). */
async function claim(db: Db, siteId: string, ruleId: string, ms: Moment[], how: string, group: string | null): Promise<Set<string>> {
  if (!ms.length) return new Set();
  const { rows } = await db.query<{ key: string }>(
    `INSERT INTO alert_moments (site_id, rule_id, key, at, how, delivery_group)
     SELECT $1, $2, k, to_timestamp(a / 1000.0), $5, $6 FROM unnest($3::text[], $4::float8[]) AS u(k, a)
     ON CONFLICT DO NOTHING RETURNING key`,
    [siteId, ruleId, ms.map((m) => m.key), ms.map((m) => m.at), how, group],
  );
  return new Set(rows.map((r) => r.key));
}

export type DeliveryRow = {
  id: number;
  site_id: string;
  rule_id: string;
  delivery_group: string;
  subject: string | null;
  kind: string | null;
  title: string;
  body: string;
  moment_keys: string[];
  channel: string;
  channel_type: string;
  payload: Payload | null;
  mode: 'live' | 'shadow' | 'test';
  status: 'pending' | 'sent' | 'failed' | 'dead' | 'cancelled' | 'shadow' | 'test';
  urgent: boolean;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
};

async function logDeliveries(
  db: Db, site: Site, rule: RuleRow, group: string, subject: string, msg: Message, keys: string[], mode: 'live' | 'shadow' | 'test', env: Env, now: number,
): Promise<number[]> {
  const actions = rule.spec.actions.length ? rule.spec.actions : [null];
  const ids: number[] = [];
  for (const a of actions) {
    const payload = a ? buildPayload(a, msg, env) : null;
    const body = payload?.detail === 'minimal' ? msg.minimal : msg.full;
    const status = mode === 'live' ? (a ? 'pending' : 'sent') : mode;
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO alert_deliveries (site_id, rule_id, delivery_group, subject, kind, title, body, moment_keys, channel, channel_type, payload, mode, status, urgent, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11::jsonb, $12, $13, $14, $15) RETURNING id`,
      [
        site.id, rule.id, group, subject, msg.kind, msg.title, body, keys, a?.id ?? 'log', a?.type ?? 'log', payload ? JSON.stringify(payload) : null, mode, status,
        msg.urgent, status === 'pending' ? new Date(now).toISOString() : null,
      ],
    );
    ids.push(Number(rows[0]!.id));
  }
  return ids;
}

// ---- one rule ----------------------------------------------------------------------------------

export type RuleRunResult = { rule: string; messages: number; moments: number; backfilled: number; throttled: number; waiting: number };

async function runRule(
  db: Db, site: Site, rule: RuleRow, moments: Moment[], ctx: DetectContext,
  o: Required<Pick<EngineOptions, 'now' | 'env' | 'mode' | 'dashboard'>> & { fetch: FetchFn; evaluated: ReadonlySet<string> },
): Promise<RuleRunResult> {
  const { now } = o;
  const spec = rule.spec;
  const res: RuleRunResult = { rule: rule.id, messages: 0, moments: 0, backfilled: 0, throttled: 0, waiting: 0 };
  let ms = ruleMoments(rule, moments, now);

  if (metricsOn(site) && conditionTriggers(spec).length) {
    const state = await conditionState(db, site.id, rule, ms.filter(isCondition), o.evaluated, now);
    ms = ms.flatMap((m) => {
      if (!isCondition(m)) return [m];
      const st = state.get(m.key);
      return st && !st.handled ? [{ ...m, at: st.first }] : [];
    });
  }

  if (!rule.started_at) {
    // First evaluation: events before the backfill window count as already handled. Metric
    // conditions hold now, so they are never backfilled: a new rule reports what it observes.
    const cutoff = now - spec.backfill_minutes * 60_000;
    const old = ms.filter((m) => m.at < cutoff && !isCondition(m));
    res.backfilled = (await claim(db, site.id, rule.id, old, 'backfill', null)).size;
    await db.query(`UPDATE alert_rules SET started_at = $3::timestamptz WHERE site_id = $1 AND id = $2 AND started_at IS NULL`, [site.id, rule.id, new Date(now).toISOString()]);
    ms = ms.filter((m) => m.at >= cutoff || isCondition(m));
  }

  const ready = ms.filter((m) => settled(m, spec, now));
  const done = await handledMoments(db, site.id, rule.id, ready);
  await handleConditions(db, site.id, rule.id, ready.filter((m) => done.has(m.key)), now);
  const pending = ready.filter((m) => !done.has(m.key));
  if (!pending.length) return res;

  const mode: 'live' | 'shadow' = rule.shadow || o.mode === 'shadow' ? 'shadow' : 'live';
  const live: number[] = [];

  for (const [, group] of [...groups(rule, pending)].sort(([a], [b]) => a.localeCompare(b))) {
    const subject = group[0]!.subject;
    const force = group.some((m) => m.force);
    if (spec.quiet_seconds > 0) {
      const newest = Math.max(...group.map((m) => m.at));
      const oldest = Math.min(...group.map((m) => m.at));
      if (now - newest < spec.quiet_seconds * 1000 && now - oldest < spec.quiet_max_seconds * 1000) {
        res.waiting += group.length;
        continue;
      }
    }
    // Throttle check, claim, delivery rows and subject state commit together (a crash loses nothing
    // half-done), serialized per rule and subject so two runners never both pass the throttle.
    const out = await inTransaction(db, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`dossier-alerts|${site.id}|${rule.id}|${subject}`]);
      const { rows } = await tx.query<{ last_at: Date | string }>(
        `SELECT last_at FROM alert_subjects WHERE site_id = $1 AND rule_id = $2 AND subject = $3`, [site.id, rule.id, subject],
      );
      const prev = rows[0] ? +new Date(rows[0].last_at) : undefined;
      if (spec.throttle_minutes > 0 && prev !== undefined && now - prev < spec.throttle_minutes * 60_000 && !force) return { throttled: true as const };
      const gid = newGroupId();
      const claimed = await claim(tx, site.id, rule.id, group, mode, gid);
      // Claimed here or by a concurrent runner: either way the rule has handled these conditions.
      await handleConditions(tx, site.id, rule.id, group, now);
      const mine = group.filter((m) => claimed.has(m.key));
      if (!mine.length) return null;
      const msg = composeGroup(subject, mine, ctx, rule, o.dashboard);
      if (!msg) {
        await tx.query(`UPDATE alert_moments SET how = 'skipped', delivery_group = NULL WHERE site_id = $1 AND rule_id = $2 AND delivery_group = $3`, [site.id, rule.id, gid]);
        return null;
      }
      const ids = await logDeliveries(tx, site, rule, gid, subject, msg, mine.map((m) => m.key), mode, o.env, o.now);
      await tx.query(
        `INSERT INTO alert_subjects (site_id, rule_id, subject, last_at) VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (site_id, rule_id, subject) DO UPDATE SET last_at = EXCLUDED.last_at`,
        [site.id, rule.id, subject, new Date(now).toISOString()],
      );
      return { ids, moments: mine.length };
    });
    if (!out) continue;
    if ('throttled' in out) {
      res.throttled += group.length; // stays pending: goes out with the subject's next digest
      continue;
    }
    res.messages++;
    res.moments += out.moments;
    if (mode === 'live') live.push(...out.ids);
  }
  // Sent after the commit: a delivery row exists (and is retried) even if sending crashes.
  const rules = new Map<string, RuleRow | null>();
  for (const id of live) await attempt(db, id, now, o.env, o.fetch, o.mode, rules);
  return res;
}

// ---- sending and retries ------------------------------------------------------------------------

/**
 * Send one pending/failed live delivery if it is due. Claimed with a lease so concurrent runners
 * never both send. The owning rule is read again at send time: a rule switched to shadow (or a
 * global DOSSIER_ALERTS=shadow) turns the queued delivery into a shadow log entry, a disabled or
 * deleted rule cancels it.
 */
async function attempt(db: Db, id: number, now: number, env: Env, fetchFn: FetchFn, mode: AlertsMode, cache: Map<string, RuleRow | null>): Promise<void> {
  const lease = new Date(now + 5 * 60_000).toISOString();
  const { rows } = await db.query<{ id: number; site_id: string; rule_id: string; channel: string; payload: Payload | null; attempts: number }>(
    `UPDATE alert_deliveries SET next_attempt_at = $3::timestamptz
      WHERE id = $1 AND status IN ('pending', 'failed') AND mode = 'live' AND (next_attempt_at IS NULL OR next_attempt_at <= $2::timestamptz)
      RETURNING id, site_id, rule_id, channel, payload, attempts`,
    [id, new Date(now).toISOString(), lease],
  );
  const d = rows[0];
  if (!d) return;
  const key = `${d.site_id}|${d.rule_id}`;
  if (!cache.has(key)) cache.set(key, (await loadRules(db, d.site_id)).find((r) => r.id === d.rule_id) ?? null);
  const rule = cache.get(key) ?? null;
  if (!rule || !rule.enabled) {
    await db.query(`UPDATE alert_deliveries SET status = 'cancelled', next_attempt_at = NULL, last_error = $2 WHERE id = $1`, [
      id, rule ? 'rule disabled before sending' : 'rule deleted before sending',
    ]);
    return;
  }
  if (rule.shadow || mode !== 'on') {
    await db.query(`UPDATE alert_deliveries SET status = 'shadow', mode = 'shadow', next_attempt_at = NULL WHERE id = $1`, [id]);
    return;
  }
  const action = rule.spec.actions.find((a) => a.id === d.channel);
  if (!action || !d.payload) {
    await db.query(`UPDATE alert_deliveries SET status = 'dead', last_error = $2, next_attempt_at = NULL WHERE id = $1`, [id, 'action no longer exists']);
    return;
  }
  const result = await sendPayload(action, d.payload, env, fetchFn);
  const attempts = d.attempts + 1;
  if (result.ok) {
    await db.query(
      `UPDATE alert_deliveries SET status = 'sent', attempts = $2, delivered_at = NOW(), next_attempt_at = NULL, last_error = NULL,
              payload = jsonb_set(payload, '{done}', to_jsonb(jsonb_array_length(payload->'bodies'))) WHERE id = $1`,
      [id, attempts],
    );
    return;
  }
  const dead = result.permanent || attempts >= MAX_ATTEMPTS;
  const next = dead ? null : new Date(now + Math.max(backoffMs(attempts), result.retryAfterMs ?? 0)).toISOString();
  await db.query(
    `UPDATE alert_deliveries SET status = $2, attempts = $3, next_attempt_at = $4::timestamptz, last_error = $5,
            payload = jsonb_set(payload, '{done}', to_jsonb($6::int)) WHERE id = $1`,
    [id, dead ? 'dead' : 'failed', attempts, next, result.error, result.done],
  );
  log('warn', 'alert delivery failed', { site: d.site_id, rule: d.rule_id, channel: d.channel, attempts, error: result.error, retry: !dead });
}

/** Due retries of one site (or every site). */
/** Due retries of the given sites (those with the alerts module on): a site turned off sends nothing more. */
async function retryDue(db: Db, now: number, env: Env, fetchFn: FetchFn, mode: AlertsMode, siteIds: string[]): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM alert_deliveries
      WHERE status IN ('pending', 'failed') AND mode = 'live' AND next_attempt_at <= $1::timestamptz AND site_id = ANY($2::text[])
      ORDER BY id LIMIT 50`,
    [new Date(now).toISOString(), siteIds],
  );
  const cache = new Map<string, RuleRow | null>();
  for (const r of rows) await attempt(db, Number(r.id), now, env, fetchFn, mode, cache);
  return rows.length;
}

/** Forget handled moments past each rule's dedupe window, old subjects, and deliveries after DOSSIER_ALERT_LOG_DAYS (default 30). */
async function prune(db: Db, now: number, env: Env): Promise<void> {
  const at = new Date(now).toISOString();
  await db.query(
    `DELETE FROM alert_moments m WHERE NOT EXISTS (
       SELECT 1 FROM alert_rules r WHERE r.site_id = m.site_id AND r.id = m.rule_id
          AND m.at >= $1::timestamptz - make_interval(days => COALESCE((r.spec->>'dedupe_days')::int, 8)))`,
    [at],
  );
  await db.query(`DELETE FROM alert_subjects WHERE last_at < $1::timestamptz - interval '8 days'`, [at]);
  const days = Math.max(1, Math.min(3650, Number(env.DOSSIER_ALERT_LOG_DAYS ?? 30) || 30));
  await db.query(`DELETE FROM alert_deliveries WHERE created_at < $1::timestamptz - make_interval(days => $2::int)`, [at, days]);
}

// ---- passes -----------------------------------------------------------------------------------------

export type RunSummary = { mode: AlertsMode; sites: Array<{ site: string; moments: number; rules: RuleRunResult[] }>; retried: number; ms: number };

function dashboardFor(env: Env, override?: string): string {
  if (override !== undefined) return override;
  const pub = (env.DOSSIER_PUBLIC_URL ?? '').trim();
  return pub ? dashboardBase(pub, pub) : '';
}

/** One evaluation pass over every site with enabled rules (or `siteId`), then due retries and pruning. */
export async function runAlerts(db: Db, opts: EngineOptions = {}): Promise<RunSummary> {
  const started = performance.now();
  const env = opts.env ?? process.env;
  const mode = opts.mode ?? alertsMode(env);
  const now = opts.now ?? Date.now();
  const fetchFn = opts.fetch ?? (globalThis.fetch as unknown as FetchFn);
  const summary: RunSummary = { mode, sites: [], retried: 0, ms: 0 };
  if (mode === 'off') return summary;
  // Sites with the alerts module off are never evaluated (their rules stay stored). With no such
  // site in scope, nothing of the alert tables is read at all.
  const sites = (await loadSites(db)).filter((s) => moduleOn(s, 'alerts') && (!opts.siteId || s.id === opts.siteId));
  if (!sites.length) {
    summary.ms = Math.round(performance.now() - started);
    return summary;
  }
  const all = await loadRules(db, opts.siteId);
  for (const site of sites) {
    const rules = all.filter((r) => r.site_id === site.id && r.enabled);
    if (!rules.length) continue;
    try {
      const triggers = rules.flatMap((r) => r.spec.triggers);
      const windowHours = Math.max(...rules.map((r) => r.spec.window_hours));
      const { moments, ctx } = await detectMoments(db, site, { now, windowHours, triggers });
      const metric = await metricConditions(db, site, triggers, now, { windowHours });
      moments.push(...metric.moments);
      const results: RuleRunResult[] = [];
      for (const rule of rules) {
        // One failing rule is logged and skipped; the site's other rules still run.
        try {
          results.push(await runRule(db, site, rule, moments, ctx, { now, env, mode, fetch: fetchFn, dashboard: dashboardFor(env, opts.dashboard), evaluated: metric.evaluated }));
        } catch (err) {
          logError(`alerts:${site.id}:${rule.id}`, err);
        }
      }
      summary.sites.push({ site: site.id, moments: moments.length, rules: results });
    } catch (err) {
      logError(`alerts:${site.id}`, err);
    }
  }
  summary.retried = await retryDue(db, now, env, fetchFn, mode, sites.map((s) => s.id));
  await prune(db, now, env);
  summary.ms = Math.round(performance.now() - started);
  return summary;
}

/**
 * Compose what a rule would send right now for its most recent matching subject (ignoring
 * dedupe, throttle and settle time) and log it with status `test`. Nothing is sent.
 */
export async function testRule(db: Db, site: Site, ruleId: string, opts: EngineOptions = {}): Promise<{ deliveries: DeliveryRow[]; sample: boolean }> {
  const rule = (await loadRules(db, site.id)).find((r) => r.id === ruleId);
  if (!rule) throw new SpecError(`unknown rule ${ruleId}`);
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const { moments, ctx } = await detectMoments(db, site, { now, windowHours: rule.spec.window_hours, triggers: rule.spec.triggers });
  moments.push(...(await metricMoments(db, site, rule.spec.triggers, now, { windowHours: rule.spec.window_hours })));
  const ms = ruleMoments(rule, moments, now).sort((a, b) => b.at - a.at);
  const dashboard = dashboardFor(env, opts.dashboard);
  let msg: Message | null = null;
  let subject = 'test';
  let keys: string[] = [];
  if (ms.length) {
    const lead = ms[0]!;
    const group = [...groups(rule, ms).values()].find((g) => g.includes(lead))!;
    subject = lead.subject;
    keys = group.map((m) => m.key);
    msg = composeGroup(subject, group, ctx, rule, dashboard);
  }
  const sample = !msg;
  if (!msg) {
    msg = {
      title: `Test alert: ${rule.name}`, full: `Test alert from rule "${rule.name}" on ${site.name || site.id}. Nothing in the last ${rule.spec.window_hours} h matched it yet.`,
      discord: '', minimal: `Test alert: ${rule.name}`, link: dashboard, urgent: false, kind: 'event',
    };
    msg.discord = `**Test alert: ${rule.name}**\n${msg.full}`;
  }
  const ids = await logDeliveries(db, site, rule, newGroupId(), subject, { ...msg, title: `[test] ${msg.title}` }, keys, 'test', env, Date.now());
  const { rows } = await db.query<DeliveryRow>(`SELECT * FROM alert_deliveries WHERE id = ANY($1::bigint[]) ORDER BY id`, [ids]);
  return { deliveries: rows.map(toDelivery), sample };
}

export function toDelivery(r: Record<string, unknown>): DeliveryRow {
  return {
    ...(r as unknown as DeliveryRow),
    id: Number(r.id),
    created_at: iso(r.created_at as string)!,
    delivered_at: iso((r.delivered_at as string | null) ?? null),
    next_attempt_at: iso((r.next_attempt_at as string | null) ?? null),
  };
}

export async function listDeliveries(db: Db, siteId: string, opts: { rule?: string | null; limit?: number; mode?: string | null } = {}): Promise<DeliveryRow[]> {
  const { rows } = await db.query(
    `SELECT * FROM alert_deliveries WHERE site_id = $1 AND ($2::text IS NULL OR rule_id = $2) AND ($3::text IS NULL OR mode = $3)
      ORDER BY created_at DESC, id DESC LIMIT $4`,
    [siteId, opts.rule ?? null, opts.mode ?? null, Math.max(1, Math.min(500, opts.limit ?? 50))],
  );
  return rows.map(toDelivery);
}
