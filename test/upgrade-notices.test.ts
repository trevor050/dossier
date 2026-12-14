import { expect, it } from 'vitest';
import { reportPrivacyUpgrade } from '../src/cli/upgrade-notices.js';
import { createPgliteDb } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite } from '../src/server/sites.js';

it('prints one 0.6 privacy upgrade notice per affected native site', async () => {
  const db = await createPgliteDb();
  try {
    await migrate(db);
    await createSite(db, { id: 'cookieless', settings: { persist: 'none' } });
    await createSite(db, { id: 'linked', settings: { persist: 'link', respect_privacy_signals: false } });
    await createSite(db, { id: 'unchanged', settings: { persist: 'cookie', respect_privacy_signals: false } });
    await createSite(db, { id: 'relay', settings: { ingest: 'relay', persist: 'none' } });
    const notices: string[] = [];
    await reportPrivacyUpgrade(db, (line) => notices.push(line));
    expect(notices).toHaveLength(3);
    expect(notices).toEqual(expect.arrayContaining([
      expect.stringMatching(/site default\. GPC and DNT.*chat still accepts/),
      expect.stringMatching(/site cookieless\. persist=none.*GPC and DNT/),
      expect.stringMatching(/site linked\. persist=link.*registered link\.$/),
    ]));
  } finally {
    await db.close();
  }
});
