import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';

afterEach(() => vi.unstubAllEnvs());

describe('dashboard presentation configuration', () => {
  it('preserves special characters in a display name and the chosen range', async () => {
    const admin = createAdminHandler({ demo: true, dashboard: { name: 'A$&B "Lab"', defaultRange: 'today' } });
    const html = await (await admin(new Request('https://example.test/admin'))).text();
    expect(html).toContain('name="dossier-dashboard-name" content="A$&amp;B &quot;Lab&quot;"');
    expect(html).toContain('name="dossier-dashboard-range" content="today"');
  });

  it('supplies full defaults to both dashboard shells', async () => {
    for (const url of ['https://example.test/admin', 'https://example.test/admin?ui=classic']) {
      const html = await (await createAdminHandler({ demo: true })(new Request(url))).text();
      expect(html).toContain('name="dossier-dashboard-preset" content="full"');
      expect(html).toContain('name="dossier-dashboard-outreach" content="true"');
      expect(html).toContain('name="dossier-dashboard-inbox" content="true"');
    }
  });
  it('uses analytics defaults, environment flags, and explicit option overrides', async () => {
    vi.stubEnv('DOSSIER_DASHBOARD_PRESET', 'analytics');
    vi.stubEnv('DOSSIER_DASHBOARD_INBOX', '1');
    vi.stubEnv('DOSSIER_DASHBOARD_OUTREACH', '0');
    const admin = createAdminHandler({ demo: true, dashboard: { outreach: true } });
    for (const url of ['https://example.test/admin', 'https://example.test/admin?ui=classic']) {
      const html = await (await admin(new Request(url))).text();
      expect(html).toContain('name="dossier-dashboard-preset" content="analytics"');
      expect(html).toContain('name="dossier-dashboard-outreach" content="true"');
      expect(html).toContain('name="dossier-dashboard-inbox" content="true"');
    }
    vi.stubEnv('DOSSIER_DASHBOARD_INBOX', '');
    const html = await (await createAdminHandler({ demo: true })(new Request('https://example.test/admin'))).text();
    expect(html).toContain('name="dossier-dashboard-inbox" content="false"');
    expect(html).toContain('name="dossier-dashboard-outreach" content="false"');
  });
});
