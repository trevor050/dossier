import type { Db } from '../db.js';
import { DEFAULT_CTA, DEFAULT_INTENT_PAGES } from './detect.js';
import { saveRule, type RuleRow } from './engine.js';
import { getSite, staffHosts } from '../sites.js';
import type { ActionSpec, RuleSpec } from './spec.js';

/**
 * Preset rule sets
 * ----------------
 * `visit-log` pings on every inbox message and on prospect and target-organization activity:
 *
 *   inbox-forms   every form submission with its text, never throttled; "EMAIL NOT DELIVERED"
 *                 headline when the site's email failed; team tests tagged "[staff test]",
 *                 the site's staff hosts (`staff_hosts`) tagged "[demo]" (both still sent).
 *   inbox-chats   one message per conversation per pass with its new lines, only when a
 *                 visitor (or pre-chat form) line is among them.
 *   leads         prospect and target-organization activity, one digest per subject at most
 *                 every 30 minutes, visits settled 90 s: link opened / used again, likely
 *                 and ambiguous visits, own-domain scans (urgent), sender checks (never
 *                 throttled), opt-outs, high-intent behavior; contact and visit-log chat
 *                 only ride along in a named subject's digest (the inbox rules already ping
 *                 every form and chat). Team traffic and the staff hosts are left out.
 *
 * Channels: Discord (full text, private) and ntfy (minimal on public ntfy.sh). URLs come
 * from DOSSIER_ALERT_DISCORD_URL, DOSSIER_ALERT_NTFY_URL and DOSSIER_ALERT_NTFY_TOKEN.
 * Presets are installed in SHADOW mode: they log what they would send until switched live.
 */

export const PRESETS = ['visit-log'] as const;
export type Preset = (typeof PRESETS)[number];

/** Earlier names of presets, still accepted when installing. */
const PRESET_ALIASES: Record<string, Preset> = { aentech: 'visit-log' };

/** The preset a name refers to (current name or an earlier one), or null. */
export function presetFor(name: unknown): Preset | null {
  if (typeof name !== 'string') return null;
  if ((PRESETS as readonly string[]).includes(name)) return name as Preset;
  return PRESET_ALIASES[name] ?? null;
}

const CHANNELS: ActionSpec[] = [
  { id: 'discord', type: 'discord', url_env: 'DOSSIER_ALERT_DISCORD_URL', detail: 'auto' },
  { id: 'ntfy', type: 'ntfy', url_env: 'DOSSIER_ALERT_NTFY_URL', token_env: 'DOSSIER_ALERT_NTFY_TOKEN', detail: 'auto' },
];

/** `staff` = the site's staff hosts (`staff_hosts` setting): tagged on inbox pings, dropped from lead digests. */
export function presetRules(preset: Preset, staff: readonly string[] = []): Array<{ id: string; name: string; spec: RuleSpec }> {
  if (preset !== 'visit-log') return [];
  const excluded = [...staff, 'localhost', '127.0.0.1'];
  const base = { quiet_seconds: 0, quiet_max_seconds: 600, dedupe_days: 8, backfill_minutes: 15, window_hours: 24 };
  return [
    {
      id: 'inbox-forms',
      name: 'Form submissions',
      spec: {
        ...base,
        triggers: [{ type: 'inbox_form' }],
        conditions: { staff: 'include', exclude_hosts: excluded, exclude_hosts_mode: 'tag' },
        actions: CHANNELS,
        throttle_minutes: 0,
        hold_seconds: 0,
      },
    },
    {
      id: 'inbox-chats',
      name: 'Chat conversations',
      spec: {
        ...base,
        triggers: [{ type: 'inbox_chat' }],
        conditions: { staff: 'include', exclude_hosts: excluded, exclude_hosts_mode: 'tag' },
        actions: CHANNELS,
        throttle_minutes: 0,
        hold_seconds: 0,
      },
    },
    {
      id: 'leads',
      name: 'Prospects and hot leads',
      spec: {
        ...base,
        triggers: [
          { type: 'link_first' },
          { type: 'link_return' },
          { type: 'prospect_likely' },
          { type: 'prospect_ambiguous' },
          { type: 'own_scan' },
          { type: 'sender_check' },
          { type: 'optout' },
          { type: 'intent', pages: DEFAULT_INTENT_PAGES, cta: DEFAULT_CTA },
          { type: 'contact', subjects: 'named' },
          { type: 'visit_chat', subjects: 'named' },
        ],
        conditions: { staff: 'exclude', exclude_hosts: excluded, exclude_hosts_mode: 'drop', min_confidence: 0.6 },
        actions: CHANNELS,
        throttle_minutes: 30,
        hold_seconds: 90,
      },
    },
  ];
}

/** Install (or reset) a preset's rules on a site. New rules start in shadow mode; existing ones keep their mode and switch. */
export async function installPreset(db: Db, siteId: string, preset: Preset): Promise<RuleRow[]> {
  const out: RuleRow[] = [];
  let position = 0;
  const site = await getSite(db, siteId);
  for (const r of presetRules(preset, site ? staffHosts(site.settings) : [])) out.push(await saveRule(db, siteId, { id: r.id, name: r.name, spec: r.spec, position: position++ }));
  return out;
}
