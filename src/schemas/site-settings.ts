import type { SiteSettings } from '../server/sites.js';
import { parseBoardsDoc, parseMetricsDoc, parseSignalKindsDoc, readDoc, type ParseMode } from '../server/metrics/registry.js';
import { boardsSettingSchema, metricsSettingSchema, signalKindsSettingSchema } from './metrics.js';
import { FORMATS, formatErrors, validate, type JsonSchema, type SchemaError } from './validator.js';
import { MODULE_NAMES, PRESET_NAMES, parseModules } from '../presets.js';

/**
 * Site settings, described once
 * -----------------------------
 * Each per-site setting is a JSON Schema plus, where needed, a normalizer (trim, case, canonical
 * list form). This table is the only definition of what a valid setting is: the server reads and
 * writes settings through `checkSetting`, the CLI validates config files with the same function, and
 * `schemas/site-settings.schema.json` is generated from it (`npm run build:schemas`).
 *
 * Input handling, in order:
 *   1. Coercion: a string given for a number, boolean, object or array setting (as `dossier site set
 *      key=value` passes it) is parsed as that type.
 *   2. Strings are trimmed.
 *   3. The value is validated against the setting's schema.
 *   4. The normalizer produces the stored form.
 * On read (`mode: 'read'`) a setting whose stored value fails validation is treated as unset.
 */

export type SettingMode = 'write' | 'read';

export type SettingDef = {
  schema: JsonSchema;
  /** Canonical stored form of a valid value. */
  normalize?: (v: never) => unknown;
  /** Read only: tolerate stored values written by older versions (drop bad entries instead of the whole setting). */
  repair?: (v: unknown) => unknown;
  /**
   * Settings whose rules live in their own module (versioned documents with cross-references):
   * returns the parsed value, `undefined` when invalid on read, and throws with a message on write.
   */
  parse?: (v: unknown, mode: SettingMode) => unknown;
};

/** A versioned metrics-module document: strict on write (throws with the path), read leniently (invalid = unset). */
const doc = (parse: (v: unknown, mode: ParseMode) => unknown) => (v: unknown, mode: SettingMode) => (mode === 'write' ? parse(v, 'write') : readDoc(parse)(v));

const GOAL_NAME = '[A-Za-z][A-Za-z0-9_.-]{0,63}';
const PATH = '/\\S{0,200}';
const EVENT_NAME = '[A-Za-z][A-Za-z0-9_:.-]{0,63}';
const nonBlank = (maxLength: number, description: string): JsonSchema => ({ type: 'string', minLength: 1, maxLength, description });
const csv = (item: string, max: number) => `^${item}(\\s*,\\s*${item}){0,${max - 1}}$`;
const lower = (v: string) => v.toLowerCase();

export const WHO_SEGMENTS = ['k12', 'gov', 'higher-ed', 'business', 'isp', 'mobile', 'hosting', 'unknown'] as const;
export const TASK_OWNER_KINDS = ['outreach', 'inbox', 'site', 'reply', 'scan', 'came_back', 'org_cluster', 'send_due', 'sender_check', 'site_fix', 'opportunity'] as const;
const ci = (word: string) => [...word].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join('');

/** One path rule: starts with `/`, no query, fragment, percent-escapes or backslashes, no `.`/`..` segments, `**` only as a whole segment. */
const PATH_RULE: JsonSchema = {
  type: 'string',
  maxLength: 500,
  pattern: '^/[^?#%\\\\]*$',
  allOf: [
    { not: { pattern: '(^|/)\\.{1,2}(/|;|$)' }, 'x-not-hint': 'no "." or ".." segments' },
    { not: { pattern: '[^/]\\*\\*|\\*\\*[^/;]' }, 'x-not-hint': '"**" must be a whole segment (use "*" inside a segment)' },
  ],
};
const PATH_RULES: JsonSchema = { type: 'array', maxItems: 100, items: PATH_RULE };

const funnelStep: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: { type: 'string', minLength: 1, maxLength: 60, description: 'Shown in the funnel. Default: the page or event.' },
    page: { type: 'string', pattern: `^${PATH}$`, description: 'An exact path, or a prefix ending in `*`.' },
    event: { type: 'string', pattern: `^${EVENT_NAME}$`, description: 'An event type (browser or server event).' },
  },
  oneOf: [{ required: ['page'] }, { required: ['event'] }],
  'x-oneof-hint': 'a step needs exactly one of "page" or "event"',
};

/**
 * The React dashboard's design tokens (ui/src/styles.css `:root`; a test keeps the two in sync).
 * Color tokens are named without their `color-` prefix, as the embed's `theme.tokens` takes them.
 */
export const THEME_COLOR_TOKENS = [
  'paper', 'paper-2', 'paper-3', 'cotton', 'ink', 'ink-2', 'muted', 'faint', 'rule', 'rule-2',
  'accent', 'accent-2', 'accent-wash', 'focus', 'primary', 'primary-ink', 'good', 'warn', 'bad',
  'bar', 'bar-soft', 'viz-quick', 'viz-read', 'viz-onward', 'viz-converted', 'viz-conv',
  'viz-1', 'viz-2', 'viz-3', 'viz-4', 'viz-5', 'viz-6', 'viz-7', 'viz-8',
  'header', 'badge', 'badge-ink', 'scrim',
] as const;
export const THEME_OTHER_TOKENS = ['font-sans', 'font-mono', 'radius-card', 'radius-input', 'shadow-pop', 'shadow-seg', 'shadow-input'] as const;
export const THEME_TOKENS: readonly string[] = [...THEME_COLOR_TOKENS, ...THEME_OTHER_TOKENS];

const themeTokens = (description: string): JsonSchema => ({
  type: 'object',
  minProperties: 1,
  propertyNames: { enum: [...THEME_TOKENS, ...THEME_COLOR_TOKENS.map((t) => `color-${t}`)] },
  additionalProperties: {
    type: 'string',
    minLength: 1,
    maxLength: 200,
    pattern: '^[^;{}<>\\\\]+$',
    'x-pattern-hint': 'a CSS value without ; { } < > or backslashes',
  },
  description,
});
const themeName = (key: string) => key.replace(/^color-/, '');
const normalizeTheme = (v: Record<string, Record<string, string>>) =>
  Object.fromEntries(Object.entries(v).map(([mode, tokens]) => [mode, Object.fromEntries(Object.entries(tokens).map(([k, value]) => [themeName(k), value]))]));

export const SETTING_DEFS: { [K in keyof SiteSettings]-?: SettingDef } = {
  preset: {
    schema: {
      enum: [...PRESET_NAMES],
      description: 'Named bundle of modules, setting defaults, dashboard flags and tracker options (src/presets.ts). Explicit settings win over its defaults. Unset = 0.5.1 behavior (every module as before).',
    },
  },
  modules: {
    schema: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: Object.fromEntries(MODULE_NAMES.map((m) => [m, { type: 'boolean' }])),
      description: 'Module switches over the preset (or over the 0.5.1 set without a preset). `relay` follows `ingest`.',
      examples: [{ replay: true, alerts: false }],
    },
    parse: (v) => parseModules(v),
  },
  team: { schema: { type: 'boolean', description: 'Mark every network that loads this site as a team network for the UTC day (a staff or demo copy of a site).' } },
  ingest: {
    schema: {
      enum: ['browser', 'relay'],
      description:
        '`relay`: events arrive only through the site backend with the relay SDK (`?kind=relay`, server key); browser collect, replay and chat are refused and no IP is stored. Default `browser`.',
    },
  },
  paths: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { allow: PATH_RULES, deny: PATH_RULES },
      description:
        'Path policy for every ingest kind: `deny` wins; with `allow`, anything not allowed is dropped. `*` matches within a segment, `**` any number of segments. A robots.txt-style prefix `/p` is written `/p*` plus `/p*/**`.',
      examples: [{ allow: ['/', '/pricing', '/blog/**'], deny: ['/app/**'] }],
    },
  },
  relay_messages: { schema: { type: 'boolean', description: 'Relay sites: accept inbox messages (`?kind=message`) with personal fields. Default false.' } },
  respect_privacy_signals: { schema: { type: 'boolean', description: 'Honor Global Privacy Control and Do Not Track: such browsers send nothing. Default true.' } },
  metrics: { schema: metricsSettingSchema, parse: doc(parseMetricsDoc) },
  signal_kinds: { schema: signalKindsSettingSchema, parse: doc(parseSignalKindsDoc) },
  boards: { schema: boardsSettingSchema, parse: doc((v, mode) => parseBoardsDoc(v, mode)) },
  ip_storage: {
    schema: { enum: ['full', 'truncated', 'none'], description: 'How much of each IP address is stored. Cookieless visits never store more than `truncated`. Env fallback: DOSSIER_IP_STORAGE.' },
  },
  goals: {
    schema: {
      type: 'string',
      maxLength: 2000,
      pattern: `^${GOAL_NAME}\\s*(:[^,]*)?(\\s*,\\s*${GOAL_NAME}\\s*(:[^,]*)?)*$`,
      'x-pattern-hint': '`name:Label,other` (names: a letter, then letters, digits, `_ . -`)',
      description: 'Conversion goals: event names counted as conversions, `name:Label,other`. Env fallback: DOSSIER_GOALS.',
      examples: ['contact_sent:Contact form sent,signup:Signed up'],
    },
    repair: (v) => (typeof v === 'string' ? v.split(',').filter((p) => new RegExp(`^\\s*${GOAL_NAME}\\s*(:.*)?$`).test(p)).join(',') : v),
  },
  notify_url: {
    schema: {
      type: 'string',
      maxLength: 2000,
      pattern: '^[Hh][Tt][Tt][Pp][Ss]?://[^\\s,]+([\\s,]+[Hh][Tt][Tt][Pp][Ss]?://[^\\s,]+)*$',
      'x-pattern-hint': 'one or more http(s) URLs separated by commas or spaces',
      description: 'Webhook URL(s) for "link opened" notifications (ntfy, Discord, Slack or JSON). Treated as a secret.',
    },
  },
  notify_format: { schema: { enum: ['json', 'ntfy', 'discord', 'slack'], description: 'Payload format for notify_url. Default: detected from the URL.' } },
  notify_return_hours: { schema: { type: 'number', minimum: 0, maximum: 24 * 365, description: 'Hours before a returning visitor triggers a "came back" notification.' } },
  bot_threshold: { schema: { type: 'number', minimum: 1, maximum: 100, description: 'Bot score at or above which a session is a bot.' } },
  link_threshold: { schema: { type: 'number', minimum: 0.05, maximum: 1, description: 'Confidence needed to attribute a visitor to a named link.' } },
  persist: {
    schema: {
      enum: ['localStorage', 'cookie', 'none', 'link'],
      description: 'What the tracker may store in the browser: `none` = cookieless, `link` = only visitors who arrived through a named link.',
    },
  },
  link_params: { schema: { type: 'string', pattern: '^[A-Za-z0-9_,-]{1,100}$', description: 'Query parameters that carry a link tag (default `to`).' } },
  opt_out_param: { schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,40}$', description: 'Query parameter that opts a browser out (default `dossier`, as in `?dossier=off`).' } },
  sections: { schema: nonBlank(200, "Section tracking: a CSS selector, `headings`, or `false`.") },
  brand_logo: {
    schema: {
      type: 'string',
      anyOf: [
        { pattern: '^data:image/(png|jpeg|gif|webp|svg\\+xml);base64,[A-Za-z0-9+/=]+$', maxLength: 140_000 },
        { pattern: '^[Hh][Tt][Tt][Pp][Ss]://[^\\s"\'<>]{4,2000}$' },
      ],
      'x-anyof-hint': 'must be an https URL or a data:image/...;base64 URL (at most 100 KB)',
      description: 'Dashboard logo: an https URL or a data:image URL (max 100 KB).',
    },
  },
  brand_accent: { schema: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$', description: 'Dashboard accent color, `#rrggbb`.' }, normalize: lower },
  brand_accent_2: { schema: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$', description: 'Secondary chart color, `#rrggbb`.' }, normalize: lower },
  theme: {
    schema: {
      type: 'object',
      minProperties: 1,
      additionalProperties: false,
      properties: {
        light: themeTokens('Token overrides in light mode. Font, radius and shadow tokens set here apply in dark mode too unless `dark` sets them.'),
        dark: themeTokens('Token overrides in dark mode.'),
      },
      description: 'React dashboard colors, fonts and shapes: design-token overrides per mode (docs/setup.md#theming).',
      examples: [{ light: { accent: '#b4532a', 'viz-1': '#b4532a' }, dark: { accent: '#e07a4f' } }],
    },
    normalize: normalizeTheme,
  },
  timezone: {
    schema: {
      type: 'string',
      pattern: '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$',
      format: 'iana-timezone',
      description: 'IANA time zone for day boundaries and times in the dashboard (default UTC).',
      examples: ['America/New_York'],
    },
  },
  task_owners: {
    schema: {
      type: 'object',
      minProperties: 1,
      propertyNames: { enum: TASK_OWNER_KINDS },
      additionalProperties: nonBlank(80, 'Teammate name.'),
      description: 'Suggested task assignee by task kind or group.',
    },
  },
  team_members: {
    schema: {
      type: 'string',
      maxLength: 1000,
      pattern: '^[^,\\s][^,]{0,79}(,\\s*[^,\\s][^,]{0,79})*$',
      'x-pattern-hint': 'comma-separated names of at most 80 characters',
      description: 'Teammate names, comma separated.',
    },
  },
  team_emails: {
    schema: {
      type: 'object',
      minProperties: 1,
      maxProperties: 50,
      propertyNames: { type: 'string', pattern: '@', maxLength: 254 },
      additionalProperties: nonBlank(80, 'Teammate name.'),
      description: 'Sign-in email (Cloudflare Access) to teammate name.',
    },
    normalize: (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([e, n]) => [e.toLowerCase(), n.trim()])),
  },
  attio_next_step_attribute: { schema: { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,99}$', description: 'Outreach CRM: Attio attribute slug for the next step.' } },
  attio_waiting_on_attribute: { schema: { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,99}$', description: 'Outreach CRM: Attio attribute slug for who the deal waits on.' } },
  outreach_wait_business_days: { schema: { type: 'integer', minimum: 1, maximum: 60, description: 'Outreach: business days before a reply is overdue.' } },
  deploy_mapping: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ignore_titles: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 100 } },
        ignore_files: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 200 } },
        file_pages: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'object',
            required: ['prefix', 'page'],
            additionalProperties: false,
            properties: { prefix: { type: 'string', maxLength: 200 }, page: { type: 'string', pattern: '^/|^site-wide$' } },
          },
        },
      },
      description: 'How deploys map to pages: titles and files to ignore, file prefixes to pages.',
    },
  },
  funnels: {
    schema: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: {
        type: 'object',
        required: ['name', 'steps'],
        additionalProperties: false,
        properties: { name: nonBlank(60, 'Funnel name.'), steps: { type: 'array', minItems: 2, maxItems: 10, items: funnelStep } },
      },
      description: 'Funnels for the Funnels view: ordered steps, each a page (exact or prefix*) or an event.',
      examples: [[{ name: 'Pricing to contact', steps: [{ label: 'Pricing', page: '/pricing' }, { label: 'Sent', event: 'contact_sent' }] }]],
    },
    normalize: (v: Array<{ name: string; steps: Array<{ label?: string; page?: string; event?: string }> }>) =>
      v.map((f) => ({
        name: f.name.trim(),
        steps: f.steps.map((s) => ({ label: s.label?.trim() || (s.page ?? s.event)!, ...(s.page ? { page: s.page } : { event: s.event }) })),
      })),
  },
  sender_check_page: { schema: { type: 'string', pattern: '^/[A-Za-z0-9_./-]{0,199}$', description: 'Outreach: the page recipients open to check an email really came from you.' } },
  intent_pages: {
    schema: {
      type: 'string',
      maxLength: 1000,
      pattern: '^/[^,=\\s]*(=\\d{1,3})?(\\s*,\\s*/[^,=\\s]*(=\\d{1,3})?)*$',
      'x-pattern-hint': '`/pricing=15,/contact=10,/services/*=5`',
      description: 'Outreach: lead score page weights.',
    },
  },
  campaign_pages: {
    schema: { type: 'string', maxLength: 1000, pattern: '^/[^,\\s]*(\\s*,\\s*/[^,\\s]*)*$', description: 'Outreach: pages only campaign recipients are expected to open, comma separated.' },
  },
  own_domains: { schema: { type: 'string', maxLength: 1000, pattern: '^[A-Za-z0-9.,\\s-]+$', description: "Outreach: the sender's own domains, comma separated." }, normalize: lower },
  non_cold_arms: { schema: { type: 'string', minLength: 1, maxLength: 1000, pattern: '^[^\\n\\r]+$', description: 'Outreach: arms that are not cold outreach, comma separated; `-` = none.' } },
  home_region: {
    schema: { type: 'string', pattern: '^[A-Za-z]{2}(:[^:,]{1,60}(\\|[^:|,]{1,60})*)?$', 'x-pattern-hint': '`US:VT|Vermont` (country:regions)', description: 'Outreach: home region, `US:VT|Vermont`.' },
  },
  arm_segments: {
    schema: {
      type: 'string',
      maxLength: 1000,
      pattern: csv(`[^:,\\s]+\\s*:\\s*(${ci('school')}|${ci('town')}|${ci('business')})`, 1000),
      'x-pattern-hint': '`K12:school,TOWN:town,SMB:business`',
      description: "Outreach: arm-name prefixes that set a prospect's segment.",
    },
  },
  k12_networks: { schema: { type: 'string', minLength: 1, maxLength: 1000, pattern: '^[^\\n\\r]+$', description: 'Outreach: names of shared K-12 networks, comma separated.' } },
  target_words: { schema: nonBlank(1000, 'Outreach: extra words that mark a network organization as a target account, comma separated.') },
  conversion_events: {
    schema: { type: 'string', pattern: '^[A-Za-z0-9_:.,\\s-]{1,500}$', description: 'Outreach: event names that count as a contact conversion, comma separated.' },
  },
  labels: {
    schema: {
      type: 'object',
      minProperties: 1,
      maxProperties: 500,
      propertyNames: { type: 'string', maxLength: 200 },
      additionalProperties: { type: 'string', minLength: 1, maxLength: 80 },
      description: 'Human labels for codes in the dashboard: keys `page:/path`, `event:type`, `section:key`, `value:raw`, `source:<code>`.',
      examples: [{ 'page:/pricing': 'Pricing', 'event:contact_sent': 'Contact form sent' }],
    },
    normalize: (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, l]) => [k, l.trim()])),
    repair: (v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).filter(([k, l]) => k.length <= 200 && typeof l === 'string' && l.trim() && l.length <= 80))
        : v,
  },
  page_groups: {
    schema: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: {
        type: 'object',
        required: ['label', 'match'],
        additionalProperties: false,
        properties: { label: nonBlank(60, 'Group name.'), match: { type: 'string', pattern: `^${PATH}$`, description: 'An exact path, or a prefix ending in `*`.' } },
      },
      description: 'Content groups: pages matching `match` count as `label`.',
      examples: [[{ label: 'Blog', match: '/blog/*' }]],
    },
    normalize: (v: Array<{ label: string; match: string }>) => v.map((g) => ({ label: g.label.trim(), match: g.match })),
  },
  target_segments: {
    schema: { type: 'string', pattern: csv(`(${WHO_SEGMENTS.join('|')})`, 8), description: `Network segments that count as target organizations: ${WHO_SEGMENTS.join(', ')}.` },
    normalize: (v: string) => v.split(',').map((x) => x.trim()).join(','),
  },
  home_countries: {
    schema: { type: 'string', pattern: csv('[A-Za-z]{2}', 50), description: 'ISO country codes the site serves, `US,CA`.' },
    normalize: (v: string) => v.split(',').map((x) => x.trim().toUpperCase()).join(','),
  },
  network_allow: {
    schema: { type: 'string', pattern: csv('([Aa][Ss])?[1-9]\\d{0,9}', 200), format: 'asn-list', description: "ASNs of the site's own audience networks, `64500,AS64501`." },
    normalize: (v: string) => v.split(',').map((x) => x.trim().replace(/^AS/i, '')).join(','),
  },
  chat_capture: { schema: { type: 'boolean', description: 'Store chat text sent by the tracker (`?kind=chat`) in the inbox. Default off.' } },
  staff_hosts: { schema: { type: 'string', maxLength: 1000, pattern: '^[A-Za-z0-9.:,\\s-]+$', description: 'Hosts only the team opens (a staff or demo copy), comma separated.' }, normalize: lower },
  acronyms: { schema: { type: 'string', maxLength: 1000, pattern: '^[A-Za-z0-9,\\s-]+$', description: 'Extra words the dashboard writes in capitals, comma separated.' }, normalize: lower },
};

/** ASN lists: each number in 1..2^32-1 (the pattern alone allows 10 digits). */
FORMATS['asn-list'] = (s) => s.split(',').every((x) => Number(x.trim().replace(/^AS/i, '')) <= 0xffffffff);

export const SETTING_KEYS = Object.keys(SETTING_DEFS) as Array<keyof SiteSettings>;

function coerce(schema: JsonSchema, v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('string') || !types.length) return v;
  const s = v.trim();
  if (types.includes('boolean') && (s === 'true' || s === 'false')) return s === 'true';
  if ((types.includes('number') || types.includes('integer')) && s !== '' && Number.isFinite(Number(s))) return Number(s);
  if (types.includes('object') || types.includes('array')) {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

export type SettingCheck = { ok: true; value: unknown } | { ok: false; errors: SchemaError[] };

/**
 * Validate one setting value and return its stored form. `null` and `''` are handled by callers
 * (they mean "remove"). Unknown keys fail with the list of known ones.
 */
export function checkSetting(key: string, raw: unknown, mode: SettingMode = 'write'): SettingCheck {
  const def = (SETTING_DEFS as Record<string, SettingDef>)[key];
  if (!def) return { ok: false, errors: [{ path: `/${key}`, message: `unknown setting "${key}"` }] };
  if (def.parse) {
    try {
      const value = def.parse(raw, mode);
      return value === undefined ? { ok: false, errors: [{ path: `/${key}`, message: 'invalid value' }] } : { ok: true, value };
    } catch (err) {
      return { ok: false, errors: [{ path: `/${key}`, message: err instanceof Error ? err.message : String(err) }] };
    }
  }
  let v = coerce(def.schema, raw);
  if (typeof v === 'string') v = v.trim();
  if (mode === 'read' && def.repair) v = def.repair(v);
  const errors = validate(def.schema, v).map((e) => ({ path: `/${key}${e.path}`, message: e.message }));
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: def.normalize ? def.normalize(v as never) : v };
}

/** Validate a whole settings object (every key). */
export function checkSettings(settings: Record<string, unknown>, mode: SettingMode = 'write'): { value: Record<string, unknown>; errors: SchemaError[] } {
  const value: Record<string, unknown> = {};
  const errors: SchemaError[] = [];
  for (const [k, v] of Object.entries(settings)) {
    if (v === null) {
      value[k] = null;
      continue;
    }
    const r = checkSetting(k, v, mode);
    if (r.ok) value[k] = r.value;
    else errors.push(...r.errors);
  }
  return { value, errors };
}

/** The message `dossier site set` and the admin API show for an invalid setting. */
export function settingErrorMessage(key: string, errors: SchemaError[]): string {
  const def = (SETTING_DEFS as Record<string, SettingDef>)[key];
  const hint = def?.schema.description ? `\n  ${key}: ${def.schema.description}` : '';
  return `invalid value for ${key}:\n${formatErrors(errors, '  ')}${hint}`;
}
