/**
 * Presets and modules
 * -------------------
 * A module is an opt-in capability. When it is off for a site, that site gets no dashboard tab,
 * no setup step, no tracker bytes, no hot-path queries, and the module's routes answer 404.
 *
 * A preset is a named bundle of module switches, site-setting defaults, dashboard flags and
 * tracker options for one common kind of site. A site opts in with the site setting `preset`;
 * every part stays overridable:
 *   - module switches: site setting `modules` (`{"replay": true}`), applied over the preset;
 *   - site settings: an explicit site setting always wins over the preset's default;
 *   - dashboard flags: explicit instance options (`AdminOptions.dashboard`, `DOSSIER_DASHBOARD_*`) win,
 *     and a tab whose module is off never shows;
 *   - tracker options: the preset's values are a starting point for the snippet (`trackerSnippet`).
 *
 * A site with neither `preset` nor `modules` is a legacy (0.5.1) site: every module behaves as it
 * did in 0.5.1 (`LEGACY_MODULES`).
 *
 * This file is dependency-free and stable API: the CLI (`dossier init --preset`), the server and
 * the docs read the same definitions. Add a preset or module here, never in a caller.
 */

/** Every opt-in module. `relay` follows the site setting `ingest`; `metrics` covers metrics, signals and boards. */
export const MODULE_NAMES = ['outreach', 'inbox', 'alerts', 'replay', 'relay', 'embed', 'metrics'] as const;
export type ModuleName = (typeof MODULE_NAMES)[number];
export type Modules = Record<ModuleName, boolean>;

export const PRESET_NAMES = ['personal', 'business', 'product', 'analytics'] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

/** Tracker options a preset turns on (a subset of the client's `DossierOptions`). */
export type PresetTracker = {
  persist?: 'localStorage' | 'cookie' | 'none' | 'link';
  sections?: string | false;
  forms?: boolean;
  vitals?: boolean;
  errors?: boolean;
  chatCapture?: boolean;
  /** The tracker posts through the host backend (`transport` + the relay SDK), not to the collector. */
  relay?: boolean;
};

/** The 0.5.1 dashboard presentation flags. */
export type PresetDashboard = { preset: 'full' | 'analytics'; outreach: boolean; inbox: boolean };

export type Preset = {
  name: PresetName;
  /** One line for CLI and docs. */
  description: string;
  modules: Modules;
  /** Site-setting defaults (raw setting values, as `dossier site set` takes them). Explicit site settings win. */
  settings: Readonly<Record<string, unknown>>;
  dashboard: PresetDashboard;
  tracker: PresetTracker;
  /** Ordered setup steps `dossier init` prints. Off modules contribute none. */
  setup: readonly string[];
};

const off: Modules = { outreach: false, inbox: false, alerts: false, replay: false, relay: false, embed: false, metrics: false };

/** What a site with no `preset` and no `modules` setting gets: everything as in 0.5.1. `relay` still follows `ingest`. */
export const LEGACY_MODULES: Readonly<Modules> = Object.freeze({ outreach: true, inbox: true, alerts: true, replay: true, relay: false, embed: true, metrics: true });

export const PRESETS: Readonly<Record<PresetName, Preset>> = Object.freeze({
  personal: {
    name: 'personal',
    description: 'A personal or portfolio site: named links you send to people, heading sections, notifications when a link is opened.',
    modules: { ...off },
    settings: { persist: 'link', sections: 'headings' },
    dashboard: { preset: 'analytics', outreach: false, inbox: false },
    tracker: { persist: 'link', sections: 'headings' },
    setup: ['Add the tracker script tag', 'Create named links (dossier links add)', 'Optional: set notify_url for link notifications'],
  },
  business: {
    name: 'business',
    description: 'A business site doing outreach: cookieless visit analytics, an inbox for forms and chat, outreach and CRM, alerts.',
    modules: { ...off, outreach: true, inbox: true, alerts: true },
    settings: { persist: 'none', ip_storage: 'truncated', chat_capture: true },
    dashboard: { preset: 'full', outreach: true, inbox: true },
    tracker: { persist: 'none', forms: true, chatCapture: true },
    setup: [
      'Add the tracker script tag',
      'Create a server key (dossier site key) and post form submissions to ?kind=message',
      'Import outreach sends (dossier outreach import or dossier crm sync)',
      'Install alert rules (dossier alerts preset visit-log)',
    ],
  },
  product: {
    name: 'product',
    description: 'A product with a backend and signed-in users: cookieless collection relayed through the host backend, the embed kit, metrics and boards.',
    modules: { ...off, relay: true, embed: true, metrics: true },
    settings: { ingest: 'relay', persist: 'none', ip_storage: 'none' },
    dashboard: { preset: 'analytics', outreach: false, inbox: false },
    tracker: { relay: true, vitals: true },
    setup: [
      'Create a server key (dossier site key) for the host backend',
      'Forward tracker bodies with the relay SDK (@trevor050/dossier/relay)',
      'Create a read token (dossier site token --read) and mount the embed (@trevor050/dossier/embed)',
      'Define metrics and boards',
    ],
  },
  analytics: {
    name: 'analytics',
    description: 'Visit analytics only: the 0.5.1 analytics dashboard, no outreach, inbox, alerts or replay.',
    modules: { ...off },
    settings: {},
    dashboard: { preset: 'analytics', outreach: false, inbox: false },
    tracker: {},
    setup: ['Add the tracker script tag'],
  },
} satisfies Record<PresetName, Preset>);

export function isPresetName(v: unknown): v is PresetName {
  return typeof v === 'string' && (PRESET_NAMES as readonly string[]).includes(v);
}

export function presetFor(name: unknown): Preset | undefined {
  return isPresetName(name) ? PRESETS[name] : undefined;
}

/** The preset names, in display order (`dossier init --preset` accepts these). */
export function presetNames(): readonly PresetName[] {
  return PRESET_NAMES;
}

/**
 * The site settings an install of this preset writes (a fresh copy): `preset` itself, which turns on
 * its modules and dashboard flags, plus its setting defaults spelled out so the config file shows them.
 * Undefined for an unknown name.
 */
export function presetSettings(name: string): Record<string, unknown> | undefined {
  const preset = presetFor(name);
  return preset ? { preset: preset.name, ...structuredClone(preset.settings) } : undefined;
}

/** Parse a `modules` override: a JSON object (or its string form) of module name to boolean. Unknown names are rejected. */
export function parseModules(v: unknown): Partial<Modules> | undefined {
  let raw = v;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Partial<Modules> = {};
  for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!(MODULE_NAMES as readonly string[]).includes(k) || typeof val !== 'boolean') return undefined;
    out[k as ModuleName] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Which modules are on for a site, from its stored settings: the preset (or the legacy set),
 * then the `modules` override. `relay` always equals `ingest === 'relay'`: relay is a property
 * of how the site collects, so it is switched with `ingest`, not with `modules`.
 */
export function resolveModules(settings: { preset?: unknown; modules?: unknown; ingest?: unknown }): Modules {
  const preset = presetFor(settings.preset);
  const base: Modules = preset ? { ...preset.modules } : { ...LEGACY_MODULES };
  const override = parseModules(settings.modules) ?? {};
  const out = { ...base, ...override };
  out.relay = settings.ingest === 'relay';
  return out;
}

/** The preset's setting defaults under the stored settings (stored values always win). */
export function withPresetDefaults<T extends Record<string, unknown>>(stored: T): T {
  const preset = presetFor(stored.preset);
  if (!preset) return stored;
  // Relay sites are always cookieless; a stored `ingest` decides whether the preset's relay applies.
  return { ...preset.settings, ...stored };
}

/**
 * Tracker modules (lazy chunks) a set of tracker options loads. The tracker uses the same rule,
 * and the size budget (`scripts/tracker-size.mjs`) measures exactly these per preset.
 * `chat` also loads on the first `chat()` call when `chatCapture` is off.
 */
export const TRACKER_CHUNKS = ['errors', 'forms', 'vitals', 'chat'] as const;
export type TrackerChunk = (typeof TRACKER_CHUNKS)[number];
/** Chunks requested only when first needed (`errors`: on the first error), not at page load. */
export const ON_DEMAND_CHUNKS: readonly TrackerChunk[] = ['errors'];
export function trackerChunks(t: PresetTracker): TrackerChunk[] {
  const out: TrackerChunk[] = [];
  if (t.errors !== false) out.push('errors');
  if (t.forms === true) out.push('forms');
  if (t.vitals === true) out.push('vitals');
  if (t.chatCapture === true) out.push('chat');
  return out;
}

/**
 * The install snippet for a preset: a script tag for browser presets, or the bundler
 * `initDossier` call with a host transport for relay presets. `endpoint` is the collector URL.
 */
export function trackerSnippet(name: PresetName, endpoint = '/api/collect'): string {
  const t = PRESETS[name].tracker;
  if (t.relay) {
    const opts = [
      '  transport: (body, meta) => fetch(\'/your-telemetry-endpoint\', { method: \'POST\', body, keepalive: meta.beacon }).then((r) => ({ ok: r.ok })),',
      ...(t.sections !== undefined ? [`  sections: ${JSON.stringify(t.sections)},`] : []),
      ...(t.forms ? ['  forms: true,'] : []),
      ...(t.vitals ? ['  vitals: true,'] : []),
      ...(t.errors === false ? ['  errors: false,'] : []),
    ];
    return [`import { initDossier } from '@trevor050/dossier/client';`, '', 'initDossier({', ...opts, '});'].join('\n');
  }
  const attrs: string[] = [];
  if (t.persist) attrs.push(`data-persist="${t.persist}"`);
  if (t.sections !== undefined) attrs.push(`data-sections="${t.sections === false ? 'false' : t.sections}"`);
  if (t.forms) attrs.push('data-forms');
  if (t.vitals) attrs.push('data-vitals');
  if (t.errors === false) attrs.push('data-errors="false"');
  if (t.chatCapture) attrs.push('data-chat-capture');
  return `<script defer src="${endpoint}"${attrs.map((a) => ` ${a}`).join('')}></script>`;
}
