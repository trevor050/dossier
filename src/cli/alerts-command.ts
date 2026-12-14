import { openDb } from './common.js';
import { databaseUrl, type Db } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { installPreset, presetFor, PRESETS } from '../server/alerts/defaults.js';
import { detectMoments } from '../server/alerts/detect.js';
import { listDeliveries, loadRules, ruleMoments, runAlerts, saveRule, testRule } from '../server/alerts/engine.js';
import { getSite, moduleOffMessage } from '../server/sites.js';

const HELP = `Usage: dossier alerts <command> --site <id>

  list                      Rules with their mode (live / shadow) and triggers.
  preset visit-log          Install a preset rule set (new rules start in shadow mode).
  set <rule> [--enable|--disable] [--live|--shadow]
                            Toggle a rule. --live sends for real (unless DOSSIER_ALERTS=shadow).
  run [--now ISO]           One evaluation pass for every site with rules (cron on serverless hosts;
                            \`dossier serve\` runs it every DOSSIER_ALERTS_INTERVAL seconds by itself).
  test <rule>               Compose what the rule would send now and log it as a test. Sends nothing.
  log [--rule R] [--mode live|shadow|test] [--since ISO] [--limit N] [--json]
                            The delivery log, oldest first.
  detect [--now ISO] [--hours 24] [--json]
                            Every moment in the window, ignoring rules and state (for comparisons).
  detect --from ISO --to ISO [--step 10] [--rules] [--json]
                            Replay passes every --step minutes: each moment once, when first seen.
                            --rules: only what the site's enabled rules would pick (conditions,
                            settle time), per rule. Reads only; nothing is recorded or sent.

Rule specs (triggers, conditions, actions) are edited through the admin API (?api=alert_rule)
or the dashboard (Settings, Alerts). Channel URLs and tokens are read from DOSSIER_ALERT_*
environment variables named in each action. See docs/alerts.md.`;

function parse(argv: string[]) {
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];
  const flags = new Set(['enable', 'disable', 'live', 'shadow', 'json', 'rules']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (flags.has(name) || next === undefined || next.startsWith('--')) opts[name] = true;
      else {
        opts[name] = next;
        i++;
      }
    } else positional.push(a);
  }
  return { opts, positional, str: (n: string) => (typeof opts[n] === 'string' ? (opts[n] as string) : undefined) };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const time = (v: string | undefined) => {
  if (!v) return undefined;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) fail(`invalid time: ${v}`);
  return t;
};

export async function alertsCommand(argv: string[]): Promise<void> {
  const { opts, positional, str } = parse(argv);
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || opts.help) {
    console.log(HELP);
    return;
  }
  const url = databaseUrl();
  if (!url) fail('Set DATABASE_URL.');
  const db: Db = await openDb(url);
  try {
    await assertSchemaReady(db);
    if (cmd === 'run') {
      const s = await runAlerts(db, { now: time(str('now')), siteId: str('site') });
      console.log(JSON.stringify(s));
      return;
    }
    const siteId = str('site') ?? 'default';
    const site = await getSite(db, siteId);
    if (!site) fail(`unknown site ${siteId}`);
    const off = moduleOffMessage(site, 'alerts');
    if (off) fail(off);
    switch (cmd) {
      case 'list': {
        const rules = await loadRules(db, siteId);
        if (!rules.length) console.log(`No rules on ${siteId}. Try: dossier alerts preset visit-log --site ${siteId}`);
        for (const r of rules) {
          console.log(
            `${r.enabled ? (r.shadow ? 'shadow' : 'LIVE  ') : 'off   '}  ${r.id.padEnd(16)} ${r.name}\n` +
              `        triggers: ${r.spec.triggers.map((t) => t.type + (t.subjects === 'named' ? ' (named only)' : '')).join(', ')}\n` +
              `        channels: ${r.spec.actions.map((a) => `${a.id} (${a.type}, ${a.url_env}${process.env[a.url_env] ? '' : ' not set'})`).join(', ') || 'none (log only)'}` +
              `  throttle ${r.spec.throttle_minutes} min, hold ${r.spec.hold_seconds} s`,
          );
        }
        return;
      }
      case 'preset': {
        const preset = presetFor(positional[1]);
        if (!preset) fail(`preset must be one of ${PRESETS.join(', ')}`);
        const rules = await installPreset(db, siteId, preset);
        console.log(`Installed ${rules.length} rules on ${siteId}: ${rules.map((r) => `${r.id} (${r.shadow ? 'shadow' : 'live'})`).join(', ')}`);
        return;
      }
      case 'set': {
        const id = positional[1];
        if (!id) fail('Usage: dossier alerts set <rule> [--enable|--disable] [--live|--shadow] --site <id>');
        const rule = await saveRule(db, siteId, {
          id,
          enabled: opts.enable ? true : opts.disable ? false : undefined,
          shadow: opts.live ? false : opts.shadow ? true : undefined,
        });
        console.log(`${rule.id}: ${rule.enabled ? 'enabled' : 'disabled'}, ${rule.shadow ? 'shadow (logs only)' : 'live'}`);
        return;
      }
      case 'test': {
        const id = positional[1];
        if (!id) fail('Usage: dossier alerts test <rule> --site <id>');
        const r = await testRule(db, site, id);
        for (const d of r.deliveries) console.log(`--- ${d.channel} (${d.channel_type})\n${d.title}\n${d.body}\n`);
        return;
      }
      case 'log': {
        const since = time(str('since'));
        const rows = (await listDeliveries(db, siteId, { rule: str('rule') ?? null, mode: str('mode') ?? null, limit: Number(str('limit')) || 200 }))
          .filter((d) => !since || Date.parse(d.created_at) >= since)
          .reverse();
        if (opts.json) {
          console.log(JSON.stringify(rows.map(({ payload: _payload, ...d }) => d)));
          return;
        }
        for (const d of rows) {
          console.log(`${d.created_at}  ${d.status.padEnd(7)} ${d.rule_id}/${d.channel}  ${d.title}  [${d.moment_keys.join(' ')}]${d.last_error ? `  error: ${d.last_error}` : ''}`);
        }
        return;
      }
      case 'detect': {
        const from = time(str('from'));
        const to = time(str('to'));
        type Row = { rule?: string; key: string; trigger: string; kind: string; at: string; first_seen: string; subject: string; staff: boolean; host: string | null; label: string };
        const rows = new Map<string, Row>();
        const rules = opts.rules ? (await loadRules(db, siteId)).filter((r) => r.enabled) : null;
        const step = Math.max(1, Number(str('step')) || 10) * 60_000;
        const passes = from !== undefined && to !== undefined ? Math.floor((to - from) / step) + 1 : 1;
        if (passes > 20_000) fail('too many passes: raise --step');
        for (let i = 0; i < passes; i++) {
          const now = from !== undefined ? from + i * step : (time(str('now')) ?? Date.now());
          const { moments } = await detectMoments(db, site, { now, windowHours: Number(str('hours')) || 24, triggers: rules?.flatMap((r) => r.spec.triggers) });
          const add = (m: (typeof moments)[number], rule?: string) => {
            const id = `${rule ?? ''}|${m.key}`;
            if (rows.has(id) || m.at > now) return;
            rows.set(id, {
              ...(rule ? { rule } : {}), key: m.key, trigger: m.trigger, kind: m.kind, at: new Date(m.at).toISOString(), first_seen: new Date(now).toISOString(),
              subject: m.subject, staff: m.facts.staff, host: m.facts.host, label: m.label,
            });
          };
          if (!rules) for (const m of moments) add(m);
          else for (const r of rules) for (const m of ruleMoments(r, moments, now)) if (m.sessionStart === null || m.sessionStart <= now - r.spec.hold_seconds * 1000) add(m, r.id);
        }
        const out = [...rows.values()].sort((a, b) => a.at.localeCompare(b.at));
        if (opts.json) console.log(JSON.stringify(out));
        else for (const r of out) console.log(`${r.at}  ${(r.rule ? `${r.rule}/` : '') + r.kind}  ${r.key}  ${r.subject}${r.staff ? ' (team)' : ''}  ${r.label}`);
        return;
      }
      default:
        fail(HELP);
    }
  } finally {
    await db.close();
  }
}
