/**
 * Install presets
 * ---------------
 * A preset is a starting configuration for one shape of site. `dossier init --preset <p>` writes
 * it as config files; every value stays editable and every module stays overridable. Presets hold
 * no consumer vocabulary: goals, page groups, metrics and boards are the site's own and are filled
 * in by whoever installs (see skills/dossier/SKILL.md).
 */

export const PRESETS = ['personal', 'business', 'product'] as const;
export type Preset = (typeof PRESETS)[number];

export type PresetSpec = {
  summary: string;
  /** Site settings written to the site config file. */
  settings: Record<string, unknown>;
  /** How events reach Dossier. */
  ingest: 'browser' | 'relay';
  /** Modules this preset turns on (informational; the settings above are what turn them on). */
  modules: string[];
  /** Whether the site's backend needs a server key (server events, inbox forms, relay, metrics). */
  serverKey: boolean;
  recipe: string;
};

export const PRESET_SPECS: Record<Preset, PresetSpec> = {
  personal: {
    summary: 'A personal or portfolio site: named links you send to people, heading sections, optional notifications.',
    settings: { persist: 'link', sections: 'headings' },
    ingest: 'browser',
    modules: ['links', 'notifications'],
    serverKey: false,
    recipe: 'docs/recipes/personal-site.md',
  },
  business: {
    summary: 'A business site: cookieless visit analytics, form submissions in the inbox, conversion goals; outreach and alerts optional.',
    settings: { persist: 'none', ip_storage: 'truncated' },
    ingest: 'browser',
    modules: ['inbox', 'goals'],
    serverKey: true,
    recipe: 'docs/recipes/business-site.md',
  },
  product: {
    summary:
      'A product with a backend and signed-in users: anonymous public-page visits relayed through the host backend (no stored IPs), aggregate metrics and boards from the backend, analytics embedded in the host app.',
    settings: { ingest: 'relay', persist: 'none', ip_storage: 'none' },
    ingest: 'relay',
    modules: ['relay', 'metrics', 'boards', 'embed'],
    serverKey: true,
    recipe: 'docs/recipes/product.md',
  },
};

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

export function isPreset(v: string | undefined): v is Preset {
  return (PRESETS as readonly string[]).includes(v ?? '');
}
