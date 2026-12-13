import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LEGACY_MODULES, MODULE_NAMES, PRESET_NAMES, PRESETS, parseModules, presetNames, presetSettings, resolveModules, trackerChunks, trackerSnippet, withPresetDefaults } from '../src/presets.js';
import { createAdminHandler, offModuleFor } from '../src/server/admin/handler.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, getSite, moduleOffMessage, updateSite, validateSetting } from '../src/server/sites.js';

describe('presets and modules', () => {
  it('a site without preset or modules is a 0.5.1 site: every module as before, relay from ingest', () => {
    expect(resolveModules({})).toEqual({ ...LEGACY_MODULES, relay: false });
    expect(resolveModules({ ingest: 'relay' }).relay).toBe(true);
    expect(resolveModules({ modules: { replay: false } })).toEqual({ ...LEGACY_MODULES, replay: false });
  });

  it('a preset sets the modules; `modules` overrides them; relay always follows ingest', () => {
    expect(resolveModules({ preset: 'personal' })).toEqual(Object.fromEntries(MODULE_NAMES.map((m) => [m, false])));
    expect(resolveModules({ preset: 'business', modules: { replay: true, alerts: false } })).toMatchObject({ outreach: true, inbox: true, alerts: false, replay: true });
    expect(resolveModules({ preset: 'product', ingest: 'relay' })).toMatchObject({ relay: true, embed: true, metrics: true, outreach: false });
    expect(resolveModules({ preset: 'product', ingest: 'browser', modules: { relay: true } }).relay).toBe(false);
  });

  it('gives installers the settings to write (preset plus its defaults), each one valid', () => {
    expect(presetNames()).toEqual(['personal', 'business', 'product', 'analytics']);
    expect(presetSettings('business')).toEqual({ preset: 'business', persist: 'none', ip_storage: 'truncated', chat_capture: true });
    expect(presetSettings('nope')).toBeUndefined();
    const copy = presetSettings('personal')!;
    copy.persist = 'none';
    expect(PRESETS.personal.settings.persist).toBe('link');
    for (const name of presetNames()) for (const [k, v] of Object.entries(presetSettings(name)!)) expect(() => validateSetting(k, v), `${name}.${k}`).not.toThrow();
  });

  it('validates the settings strictly on write', () => {
    expect(validateSetting('preset', 'business')).toEqual(['preset', 'business']);
    expect(() => validateSetting('preset', 'enterprise')).toThrow(/invalid value/);
    expect(validateSetting('modules', '{"replay":true}')).toEqual(['modules', { replay: true }]);
    expect(() => validateSetting('modules', '{"replays":true}')).toThrow(/invalid value/);
    expect(() => validateSetting('modules', '{"replay":"yes"}')).toThrow(/invalid value/);
    expect(parseModules({})).toBeUndefined();
  });

  it('preset settings are defaults: a stored setting always wins', () => {
    expect(withPresetDefaults({ preset: 'personal' })).toEqual({ preset: 'personal', persist: 'link', sections: 'headings' });
    expect(withPresetDefaults({ preset: 'personal', persist: 'none' })).toMatchObject({ persist: 'none' });
    expect(withPresetDefaults({ persist: 'cookie' })).toEqual({ persist: 'cookie' });
  });

  it('each preset names its tracker chunks and install snippet', () => {
    expect(PRESET_NAMES.map((p) => [p, trackerChunks(PRESETS[p].tracker)])).toEqual([
      ['personal', ['errors']],
      ['business', ['errors', 'forms', 'chat']],
      ['product', ['errors', 'vitals']],
      ['analytics', ['errors']],
    ]);
    expect(trackerSnippet('personal', 'https://d.example/api/collect')).toBe('<script defer src="https://d.example/api/collect" data-persist="link" data-sections="headings"></script>');
    expect(trackerSnippet('business')).toContain('data-forms data-chat-capture');
    expect(trackerSnippet('product')).toContain('transport:');
  });

  it('tells a command how to turn an off module on', () => {
    expect(moduleOffMessage({ id: 'folio', settings: { preset: 'personal' } }, 'inbox')).toBe(
      `the inbox module is off for site "folio" (preset personal). Turn it on with: dossier site set folio 'modules={"inbox":true}'`,
    );
    expect(moduleOffMessage({ id: 'x', settings: {} }, 'inbox')).toBeNull();
    expect(moduleOffMessage({ id: 'x', settings: {} }, 'relay')).toMatch(/ingest=relay/);
  });

  it('maps admin routes to the module that serves them', () => {
    const off = Object.fromEntries(MODULE_NAMES.map((m) => [m, false])) as Record<(typeof MODULE_NAMES)[number], boolean>;
    expect(offModuleFor('inbox', off)).toBe('inbox');
    expect(offModuleFor('prospect.set', off)).toBe('outreach');
    expect(offModuleFor('alert_rule', off)).toBe('alerts');
    expect(offModuleFor('replay', off)).toBe('replay');
    expect(offModuleFor('tasks', { ...off, inbox: true })).toBeNull();
    expect(offModuleFor('analytics.site', off)).toBeNull();
    expect(offModuleFor('inbox', { ...LEGACY_MODULES })).toBeNull();
  });
});

describe('dashboard flags per site (0.5.1 compatibility)', () => {
  let db: Db;
  const TOKEN = 'presets-admin-token-0123456789';
  const saved = { ...process.env };
  beforeAll(async () => {
    process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
    delete process.env.DOSSIER_AUTH;
    db = await createPgliteDb();
    await migrate(db);
    await createSite(db, { id: 'legacy', hosts: ['legacy.example'] });
    await createSite(db, { id: 'folio', hosts: ['folio.example'], settings: { preset: 'personal' } });
    await createSite(db, { id: 'trade', hosts: ['trade.example'], settings: { preset: 'business', modules: { inbox: false } } });
  });
  afterAll(async () => {
    process.env = saved;
    await db.close();
  });

  async function flags(site: string, options: Parameters<typeof createAdminHandler>[0] = {}) {
    const res = await createAdminHandler({ db, ...options })(new Request(`https://d.example/api/admin?site=${site}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
    const html = await res.text();
    const meta = (n: string) => new RegExp(`dossier-dashboard-${n}" content="([^"]*)"`).exec(html)?.[1];
    return [meta('preset'), meta('outreach'), meta('inbox')];
  }

  it('a site without a preset gets exactly the 0.5.1 flags', async () => {
    expect(await flags('legacy')).toEqual(['full', 'true', 'true']);
    expect(await flags('legacy', { dashboard: { preset: 'analytics' } })).toEqual(['analytics', 'false', 'false']);
    expect(await flags('legacy', { dashboard: { preset: 'analytics', inbox: true } })).toEqual(['analytics', 'false', 'true']);
  });

  it('a preset supplies the flags; explicit instance options win; an off module never shows', async () => {
    expect(await flags('folio')).toEqual(['analytics', 'false', 'false']);
    expect(await flags('folio', { dashboard: { preset: 'full', outreach: true } })).toEqual(['full', 'false', 'false']);
    expect(await flags('trade')).toEqual(['full', 'true', 'false']);
  });

  it('stores only what was written: preset defaults are not copied into the row', async () => {
    await updateSite(db, 'folio', { settings: { timezone: 'America/New_York' } });
    const { rows } = await db.query<{ settings: Record<string, unknown> }>(`SELECT settings FROM sites WHERE id = 'folio'`);
    expect(rows[0]!.settings).toEqual({ preset: 'personal', timezone: 'America/New_York' });
    expect((await getSite(db, 'folio'))!.settings).toMatchObject({ persist: 'link', sections: 'headings', timezone: 'America/New_York' });
  });
});
