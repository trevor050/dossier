import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import type { Env } from './channels.js';
import { PRESETS, installPreset, type Preset } from './defaults.js';
import { alertsMode, deleteRule, listDeliveries, loadRules, saveRule, testRule } from './engine.js';
import { RULE_ID_RE, SpecError, TRIGGER_LABELS, TRIGGER_TYPES } from './spec.js';

/**
 * Admin routes for alerts (scoped to `?site=`):
 *
 *   GET  ?api=alerts                    rules, global mode, which channel variables are set, trigger catalog
 *   GET  ?api=alert_deliveries&rule=&mode=&limit=   delivery log, newest first
 *   POST ?api=alert_rule                {id, name?, enabled?, shadow?, spec?, position?} or {id, delete: true}
 *   POST ?api=alert_test                {id}: compose what the rule would send now, log it as a test (nothing is sent)
 *   POST ?api=alert_preset              {preset: 'aentech'}: install a preset rule set (shadow mode)
 */

export const ALERT_GET_ROUTES = ['alerts', 'alert_deliveries'];
export const ALERT_POST_ROUTES = ['alert_rule', 'alert_test', 'alert_preset'];
/** Routes that change configuration (disabled in demo mode). */
export const ALERT_WRITE_ROUTES = ['alert_rule', 'alert_preset'];

export class AlertInputError extends Error {}

export async function alertsGet(db: Db, site: Site, route: string, url: URL, env: Env = process.env): Promise<unknown> {
  if (route === 'alerts') {
    const rules = await loadRules(db, site.id);
    const { rows } = await db.query<{ rule_id: string; status: string; n: number; last: Date | string }>(
      `SELECT rule_id, status, count(*)::int AS n, max(created_at) AS last FROM alert_deliveries
        WHERE site_id = $1 AND created_at > NOW() - interval '7 days' GROUP BY rule_id, status`,
      [site.id],
    );
    const vars = new Set(rules.flatMap((r) => r.spec.actions.flatMap((a) => [a.url_env, ...(a.token_env ? [a.token_env] : [])])));
    return {
      mode: alertsMode(env),
      rules: rules.map((r) => ({
        id: r.id, name: r.name, enabled: r.enabled, shadow: r.shadow, spec: r.spec, position: r.position, started_at: r.started_at, updated_at: r.updated_at,
        week: Object.fromEntries(rows.filter((x) => x.rule_id === r.id).map((x) => [x.status, x.n])),
        last: rows.filter((x) => x.rule_id === r.id).map((x) => new Date(x.last).toISOString()).sort().pop() ?? null,
      })),
      // Only whether each variable is set: values never leave the server.
      channels: [...vars].sort().map((name) => ({ env: name, set: Boolean(env[name]) })),
      triggers: TRIGGER_TYPES.map((t) => ({ type: t, label: TRIGGER_LABELS[t] })),
      presets: PRESETS,
    };
  }
  if (route === 'alert_deliveries') {
    const mode = url.searchParams.get('mode');
    return {
      deliveries: await listDeliveries(db, site.id, {
        rule: url.searchParams.get('rule') || null,
        mode: mode === 'live' || mode === 'shadow' || mode === 'test' ? mode : null,
        limit: Number(url.searchParams.get('limit')) || 50,
      }),
    };
  }
  return null;
}

export async function alertsPost(db: Db, site: Site, route: string, body: Record<string, unknown>, env: Env = process.env): Promise<unknown> {
  try {
    if (route === 'alert_rule') {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!RULE_ID_RE.test(id)) throw new AlertInputError('id must be a short slug (a-z, 0-9, - and _)');
      if (body.delete === true) return (await deleteRule(db, site.id, id)) ? { ok: true } : null;
      const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
      const rule = await saveRule(db, site.id, {
        id,
        name: typeof body.name === 'string' ? body.name : undefined,
        enabled: bool(body.enabled),
        shadow: bool(body.shadow),
        spec: body.spec,
        position: typeof body.position === 'number' && Number.isInteger(body.position) ? body.position : undefined,
      });
      return { rule };
    }
    if (route === 'alert_test') {
      const id = typeof body.id === 'string' ? body.id : '';
      return await testRule(db, site, id, { env });
    }
    if (route === 'alert_preset') {
      const preset = body.preset;
      if (!(PRESETS as readonly unknown[]).includes(preset)) throw new AlertInputError(`preset must be one of ${PRESETS.join(', ')}`);
      return { rules: await installPreset(db, site.id, preset as Preset) };
    }
    return null;
  } catch (err) {
    if (err instanceof SpecError) throw new AlertInputError(err.message);
    throw err;
  }
}
