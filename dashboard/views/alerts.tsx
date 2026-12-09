import { useState } from 'preact/hooks';
import type { DeliveryRow } from '../../src/server/alerts/engine.js';
import type { RuleSpec } from '../../src/server/alerts/spec.js';
import { ago, post, useApi } from '../lib.js';

/**
 * Settings → Alerts: the site's rules (enable, shadow or live, test-send to the log) and the
 * delivery log. Rule specs are edited through the API (`?api=alert_rule`); this panel only
 * toggles them, so a stray click can never send a half-written rule live.
 */

type AlertRule = {
  id: string;
  name: string;
  enabled: boolean;
  shadow: boolean;
  spec: RuleSpec;
  week: Record<string, number>;
  last: string | null;
};

type AlertsData = {
  mode: 'off' | 'shadow' | 'on';
  rules: AlertRule[];
  channels: Array<{ env: string; set: boolean }>;
  triggers: Array<{ type: string; label: string }>;
  presets: string[];
};

const STATUS_LABEL: Record<DeliveryRow['status'], string> = {
  pending: 'sending', sent: 'sent', failed: 'retrying', dead: 'failed', cancelled: 'cancelled', shadow: 'shadow', test: 'test',
};

export function AlertsPanel({ demo }: { demo: boolean }) {
  const { data, error, reload } = useApi<AlertsData>('alerts');
  const [mode, setMode] = useState<'all' | 'live' | 'shadow' | 'test'>('all');
  const log = useApi<{ deliveries: DeliveryRow[] }>('alert_deliveries', { limit: 40, mode: mode === 'all' ? undefined : mode });
  const [open, setOpen] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  if (error) return <p class="error">{error.message}</p>;
  if (!data) return <p class="muted">Loading…</p>;

  const act = async (route: string, body: Record<string, unknown>, done: string) => {
    try {
      await post(route, body);
      setMessage(done);
      reload();
      log.reload();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed');
    }
  };
  const label = (type: string) => data.triggers.find((t) => t.type === type)?.label ?? type;
  const set = new Map(data.channels.map((c) => [c.env, c.set]));

  return (
    <section class="block alerts">
      <div class="block-head">
        <h2>Alerts</h2>
        <span class="muted small">
          {data.mode === 'shadow'
            ? 'DOSSIER_ALERTS=shadow: every rule only logs what it would send.'
            : data.mode === 'off'
              ? 'DOSSIER_ALERTS=off: rules are not evaluated.'
              : 'Shadow rules log what they would send; live rules send.'}
        </span>
      </div>
      {!data.rules.length && (
        <p class="muted">
          No rules for this site yet.{' '}
          {data.presets.map((p) => (
            <button key={p} class="small" type="button" disabled={demo} onClick={() => act('alert_preset', { preset: p }, `Installed the ${p} rules in shadow mode.`)}>
              Add the {p} rules
            </button>
          ))}
        </p>
      )}
      {data.rules.length > 0 && (
        <div class="tw">
          <table class="t cards">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Channels</th>
                <th>Mode</th>
                <th class="num">Last 7 days</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.rules.map((r) => (
                <tr key={r.id} class={r.enabled ? '' : 'off'}>
                  <td class="title wrap">
                    <label class="rule-name">
                      <input type="checkbox" checked={r.enabled} disabled={demo} onChange={() => act('alert_rule', { id: r.id, enabled: !r.enabled }, `${r.name} ${r.enabled ? 'disabled' : 'enabled'}.`)} />
                      <b>{r.name}</b>
                    </label>
                    <span class="muted small rule-triggers">
                      {r.spec.triggers.map((t) => label(t.type) + (t.subjects === 'named' ? ' (with a named lead)' : '')).join(' · ')}
                      {r.spec.throttle_minutes ? ` · at most every ${r.spec.throttle_minutes} min per lead` : ''}
                    </span>
                  </td>
                  <td data-label="Channels" class="wrap">
                    {r.spec.actions.length
                      ? r.spec.actions.map((a) => (
                          <span key={a.id} class={`tag-soft ${set.get(a.url_env) ? '' : 'warn'}`} title={set.get(a.url_env) ? `${a.url_env} is set` : `${a.url_env} is not set`}>
                            {a.id}
                            {set.get(a.url_env) ? '' : ' (not set)'}{' '}
                          </span>
                        ))
                      : <span class="muted small">log only</span>}
                  </td>
                  <td data-label="Mode">
                    <div class="seg" role="group" aria-label={`${r.name} mode`}>
                      <button type="button" aria-pressed={r.shadow} disabled={demo || r.shadow} onClick={() => act('alert_rule', { id: r.id, shadow: true }, `${r.name}: shadow (logs only).`)}>
                        Shadow
                      </button>
                      <button
                        type="button"
                        aria-pressed={!r.shadow}
                        disabled={demo || !r.shadow || data.mode !== 'on'}
                        title={data.mode !== 'on' ? `DOSSIER_ALERTS=${data.mode} keeps every rule in shadow` : undefined}
                        onClick={() => confirm(`Send "${r.name}" alerts for real?`) && act('alert_rule', { id: r.id, shadow: false }, `${r.name}: live.`)}
                      >
                        Live
                      </button>
                    </div>
                  </td>
                  <td class="num" data-label="Last 7 days">
                    {Object.entries(r.week).map(([k, n]) => `${n} ${k}`).join(', ') || '–'}
                    {r.last && <div class="muted small">{ago(r.last)}</div>}
                  </td>
                  <td>
                    <button class="small" type="button" onClick={() => act('alert_test', { id: r.id }, `Logged a test message for ${r.name}. Nothing was sent.`)}>
                      Test
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {message && <p class="muted">{message}</p>}

      <div class="block-head deliveries-head">
        <h3>Deliveries</h3>
        <div class="seg" role="group" aria-label="Delivery mode">
          {(['all', 'live', 'shadow', 'test'] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
              {m === 'all' ? 'All' : m[0]!.toUpperCase() + m.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {log.data && !log.data.deliveries.length && <p class="empty">Nothing yet.</p>}
      <ul class="deliveries">
        {log.data?.deliveries.map((d) => (
          <li key={d.id} class={`d-${d.status}`}>
            <button type="button" class="d-row" aria-expanded={open === d.id} onClick={() => setOpen(open === d.id ? null : d.id)}>
              <span class="muted small">{ago(d.created_at)}</span>
              <span class={`tag-soft ${d.status === 'dead' || d.status === 'failed' ? 'warn' : ''}`}>{STATUS_LABEL[d.status]}</span>
              <span class="d-title">{d.title}</span>
              <span class="muted small">
                {d.rule_id} → {d.channel}
              </span>
            </button>
            {open === d.id && (
              <div class="d-body">
                <pre>{d.body}</pre>
                <p class="muted small">
                  {d.moment_keys.join(' · ')}
                  {d.attempts ? ` · ${d.attempts} attempt${d.attempts === 1 ? '' : 's'}` : ''}
                  {d.last_error ? ` · last error: ${d.last_error}` : ''}
                </p>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
