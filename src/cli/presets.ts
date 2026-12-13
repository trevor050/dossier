/**
 * Install presets
 * ---------------
 * A preset is a starting configuration for one shape of site. `dossier init --preset <p>` writes
 * it as config files; every value stays editable and every module stays overridable. Presets hold
 * no consumer vocabulary: goals, page groups, metrics and boards are the site's own and are filled
 * in by whoever installs (see skills/dossier/SKILL.md).
 */

import { MODULE_NAMES, presetFor, presetNames, presetSettings } from '../presets.js';

/** What the CLI says about a preset. Names, settings, modules and summary come from the preset definitions (src/presets.ts). */
export type PresetSpec = {
  summary: string;
  /** Site settings written to the site config file (`preset` itself plus its defaults). */
  settings: Record<string, unknown>;
  /** How events reach Dossier (from `settings.ingest`). */
  ingest: 'browser' | 'relay';
  /** Modules this preset turns on. */
  modules: string[];
  /** Whether the site's backend needs a server key (inbox forms, relay, metrics). */
  serverKey: boolean;
  /** Walkthrough for this preset, when there is one. */
  recipe?: string;
};

const RECIPES: Record<string, string> = {
  personal: 'docs/recipes/personal-site.md',
  business: 'docs/recipes/business-site.md',
  product: 'docs/recipes/product.md',
};

/** Preset names `dossier init --preset` accepts. */
export function installPresets(): readonly string[] {
  return presetNames();
}

/** The preset's settings and install guidance, or undefined for an unknown name. */
export function presetSpec(name: string): PresetSpec | undefined {
  const preset = presetFor(name);
  const settings = presetSettings(name);
  if (!preset || !settings) return undefined;
  const modules = MODULE_NAMES.filter((m) => preset.modules[m]);
  return {
    summary: preset.description,
    settings,
    ingest: settings.ingest === 'relay' ? 'relay' : 'browser',
    modules,
    serverKey: modules.some((m) => m === 'inbox' || m === 'relay' || m === 'metrics'),
    ...(Object.hasOwn(RECIPES, name) ? { recipe: RECIPES[name] } : {}),
  };
}

/**
 * Starter metrics module files for the product preset (dossier/metrics.json, dossier/boards.json).
 * Generic on purpose: the installer replaces them with the product's own facts.
 */
export function productStarters(schemaDir: string): { metrics: object; boards: object } {
  return {
    metrics: {
      $schema: `${schemaDir}/metrics.schema.json`,
      version: 1,
      metrics: {
        signups: { label: 'Signups', unit: 'count', kind: 'sum', grain: 'day', description: 'New accounts, counted by the backend when an account is created.' },
        active_users: { label: 'Active users', unit: 'count', kind: 'gauge', grain: 'day', description: 'Distinct signed-in users in the last 24 hours, sent once a day.' },
      },
      signal_kinds: { deploy: { label: 'Deploy', description: 'A release went out.' } },
    },
    boards: {
      $schema: `${schemaDir}/boards.schema.json`,
      version: 1,
      boards: [
        {
          // Built-in tab names (overview, site, pages ...) are reserved for board ids and labels.
          id: 'product',
          label: 'Product',
          panels: [
            { type: 'stat', metric: 'signups', title: 'Signups', compare: true },
            { type: 'line', metric: 'active_users', title: 'Active users', kinds: ['deploy'], span: 2 },
            { type: 'analytics', query: 'analytics.pulse', block: 'activity', title: 'Public site visits', span: 3 },
          ],
        },
      ],
    },
  };
}
