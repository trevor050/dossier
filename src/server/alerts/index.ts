import type { Db } from '../db.js';
import { logError } from '../http.js';
import { log } from '../log.js';
import { onInboxMessage } from '../messages.js';
import type { Env, FetchFn } from './channels.js';
import { alertsMode, runAlerts } from './engine.js';

export { alertsMode, runAlerts, loadRules, saveRule, deleteRule, testRule, listDeliveries } from './engine.js';
export type { AlertsMode, RuleRow, DeliveryRow, RunSummary } from './engine.js';
export { installPreset, presetFor, presetRules, PRESETS } from './defaults.js';
export { detectMoments } from './detect.js';
export type { Moment } from './detect.js';
export { parseSpec, SpecError, TRIGGER_TYPES, TRIGGER_LABELS } from './spec.js';
export type { RuleSpec, TriggerSpec, ActionSpec, Conditions } from './spec.js';

export type AlertsRunner = { stop(): void; kick(): void };

/**
 * In-process sweeper for `dossier serve`: one pass every DOSSIER_ALERTS_INTERVAL seconds
 * (default 30), plus a pass two seconds after a new inbox message. Passes never overlap.
 * DOSSIER_ALERTS=off disables it; serverless deployments run `dossier alerts run` on a schedule.
 */
export function startAlerts(db: Db, opts: { env?: Env; fetch?: FetchFn; intervalMs?: number } = {}): AlertsRunner {
  const env = opts.env ?? process.env;
  if (alertsMode(env) === 'off') return { stop() {}, kick() {} };
  const interval = opts.intervalMs ?? Math.max(5, Math.min(3600, Number(env.DOSSIER_ALERTS_INTERVAL ?? 30) || 30)) * 1000;
  let running = false;
  let again = false;
  let stopped = false;
  let soon: ReturnType<typeof setTimeout> | undefined;
  const pass = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      const s = await runAlerts(db, { env, fetch: opts.fetch });
      const sent = s.sites.reduce((a, x) => a + x.rules.reduce((b, r) => b + r.messages, 0), 0);
      if (sent) log('info', 'alerts', { mode: s.mode, messages: sent, ms: s.ms });
    } catch (err) {
      logError('alerts', err);
    } finally {
      running = false;
      if (again && !stopped) {
        again = false;
        void pass();
      }
    }
  };
  const timer = setInterval(() => void pass(), interval);
  timer.unref();
  const first = setTimeout(() => void pass(), Math.min(interval, 10_000));
  first.unref();
  const kick = () => {
    if (stopped || soon) return;
    soon = setTimeout(() => {
      soon = undefined;
      void pass();
    }, 2000);
    soon.unref();
  };
  const off = onInboxMessage(() => kick());
  return {
    kick,
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(first);
      if (soon) clearTimeout(soon);
      off();
    },
  };
}
