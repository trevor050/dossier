import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, parseSiteSettings, updateSite, validateSetting } from '../src/server/sites.js';
import { checkSiteConfig, publishedSchemas, siteSettingsSchema } from '../src/schemas/index.js';
import { checkSetting } from '../src/schemas/site-settings.js';
import { validate } from '../src/schemas/validator.js';

let db: Db;
beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'parity' });
});
afterAll(async () => db.close());

describe('published schemas', () => {
  it('match the committed files in schemas/ (run npm run build:schemas after changing a schema)', () => {
    for (const [name, text] of Object.entries(publishedSchemas())) {
      expect(readFileSync(new URL(`../schemas/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n'), name).toBe(text);
    }
  });

  it('carry no Dossier-only annotations', () => {
    for (const text of Object.values(publishedSchemas())) expect(text).not.toMatch(/"x-/);
  });
});

/** Values the CLI (config file validation) and the server (site writes) must judge the same way. */
const CASES: Array<[string, unknown]> = [
  ['team', true],
  ['team', 'true'],
  ['team', 'yes'],
  ['ip_storage', 'truncated'],
  ['ip_storage', 'weird'],
  ['goals', 'contact_sent:Contact form sent,signup'],
  ['goals', '1bad:Label'],
  ['notify_url', 'https://ntfy.sh/topic, https://hooks.example/x'],
  ['notify_url', 'ftp://nope'],
  ['notify_return_hours', '12'],
  ['notify_return_hours', 100_000],
  ['bot_threshold', 0],
  ['link_threshold', 0.5],
  ['persist', 'none'],
  ['persist', 'session'],
  ['link_params', 'to,ref'],
  ['link_params', 'to ref'],
  ['opt_out_param', 'dossier'],
  ['sections', 'headings'],
  ['sections', '   '],
  ['brand_logo', 'https://cdn.example/logo.svg'],
  ['brand_logo', 'http://cdn.example/logo.svg'],
  ['brand_logo', 'data:image/png;base64,iVBORw0KGgo='],
  ['brand_accent', '#AABBCC'],
  ['brand_accent', 'red'],
  ['timezone', 'America/New_York'],
  ['timezone', 'Mars/Olympus'],
  ['funnels', [{ name: 'Pricing to contact', steps: [{ page: '/pricing' }, { label: 'Sent', event: 'contact_sent' }] }]],
  ['funnels', JSON.stringify([{ name: 'F', steps: [{ page: '/a' }, { event: 'b' }] }])],
  ['funnels', [{ name: 'One step', steps: [{ page: '/a' }] }]],
  ['funnels', [{ name: 'Both', steps: [{ page: '/a', event: 'x' }, { page: '/b' }] }]],
  ['funnels', [{ name: 'Typo', steps: [{ pgae: '/a' }, { page: '/b' }] }]],
  ['labels', { 'page:/pricing': 'Pricing' }],
  ['labels', { 'page:/pricing': '' }],
  ['page_groups', [{ label: 'Blog', match: '/blog/*' }]],
  ['page_groups', [{ label: 'Blog', match: 'blog/*' }]],
  ['home_countries', 'us, ca'],
  ['home_countries', 'USA'],
  ['network_allow', '64500, AS64501'],
  ['network_allow', '99999999999'],
  ['target_segments', 'k12,gov'],
  ['target_segments', 'k12,schools'],
  ['task_owners', { inbox: 'Sam' }],
  ['task_owners', { lunch: 'Sam' }],
  ['team_emails', { 'Sam@Example.com': 'Sam' }],
  ['team_emails', { sam: 'Sam' }],
  ['deploy_mapping', { ignore_titles: ['chore'], file_pages: [{ prefix: 'src/blog', page: '/blog/*' }] }],
  ['deploy_mapping', { file_pages: [{ prefix: 'src', page: 'blog' }] }],
  ['outreach_wait_business_days', 3],
  ['outreach_wait_business_days', 2.5],
  ['arm_segments', 'K12:school,TOWN:Town'],
  ['arm_segments', 'K12:district'],
  ['intent_pages', '/pricing=15,/contact=10,/services/*=5'],
  ['staff_hosts', 'Staff.Example.com'],
  ['acronyms', 'faq,crm'],
  ['bogus_key', 'x'],
];

describe('CLI and server validate site settings with the same rules', () => {
  it.each(CASES)('%s = %j', async (key, value) => {
    const cli = checkSiteConfig({ version: 1, site: 'parity', settings: { [key]: value } });
    let server: { ok: boolean; value?: unknown; message?: string };
    try {
      const site = await updateSite(db, 'parity', { settings: { [key]: value } });
      server = { ok: true, value: (site.settings as Record<string, unknown>)[key] };
      await updateSite(db, 'parity', { settings: { [key]: null } });
    } catch (err) {
      server = { ok: false, message: (err as Error).message };
    }
    expect(cli.ok, `cli: ${JSON.stringify(cli.errors)} server: ${server.message}`).toBe(server.ok);
    if (cli.ok && server.ok) expect(cli.value.settings![key]).toEqual(server.value);
    if (!cli.ok) expect(cli.errors.every((e) => e.path.startsWith(`/settings/${key}`))).toBe(true);
  });

  it('the published schema agrees with the server on every case without a custom format', () => {
    for (const [key, value] of CASES) {
      if (key === 'bogus_key' || key === 'timezone' || key === 'network_allow') continue;
      let normalizedInput = value;
      // The schema validates JSON values; the CLI's key=value strings are coerced first.
      const r = checkSetting(key, value, 'write');
      if (typeof value === 'string' && ['team', 'notify_return_hours', 'funnels'].includes(key)) continue;
      if (typeof normalizedInput === 'string') normalizedInput = normalizedInput.trim();
      const schemaOk = validate(siteSettingsSchema, { [key]: normalizedInput }).length === 0;
      expect(schemaOk, `${key}=${JSON.stringify(value)}`).toBe(r.ok);
    }
  });

  it('errors name the field, what is expected, and a near-miss key', () => {
    const r = checkSiteConfig({ version: 1, site: 'parity', settings: { timezne: 'UTC', funnels: [{ name: 'F', steps: [{ pgae: '/a' }, { page: '/b' }] }] } });
    expect(r.ok).toBe(false);
    const text = r.errors.map((e) => `${e.path}: ${e.message}`).join('\n');
    expect(text).toMatch(/\/settings\/timezne: unknown setting "timezne" \(did you mean "timezone"\?\)/);
    expect(text).toMatch(/\/settings\/funnels\/0\/steps\/0\/pgae: unknown field "pgae" \(did you mean "page"\?\)/);
    expect(() => validateSetting('persist', 'session')).toThrow(/must be one of "localStorage", "cookie", "none", "link"/);
    expect(() => validateSetting('timezon', 'UTC')).toThrow(/did you mean "timezone"/);
  });

  it('reads stored values from older versions leniently', () => {
    expect(parseSiteSettings({ labels: { 'page:/a': 'A', 'page:/b': '' }, goals: 'ok:Fine,1bad' })).toEqual({ labels: { 'page:/a': 'A' }, goals: 'ok:Fine' });
  });

  it('checks the config file shape', () => {
    expect(checkSiteConfig({ version: 2, site: 'x' }).ok).toBe(false);
    expect(checkSiteConfig({ version: 1, site: 'Bad Id' }).ok).toBe(false);
    expect(checkSiteConfig({ version: 1, site: 'x', hosts: ['a.example', 'a.example'] }).ok).toBe(false);
    expect(checkSiteConfig({ version: 1, site: 'x', hosts: ['*.example.com', 'localhost:3000'], extra: 1 }).errors.map((e) => e.path)).toEqual(['/extra']);
  });
});
