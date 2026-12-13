import type { Db } from '../server/db.js';
import { loadSites } from '../server/sites.js';

export async function reportPrivacyUpgrade(db: Db, write: (message: string) => void): Promise<void> {
  for (const { id, settings } of await loadSites(db)) {
    if (settings.ingest === 'relay') continue;
    const changes: string[] = [];
    if (settings.persist === 'none') changes.push('persist=none now forces native analytics to be cookieless and disables replay');
    if (settings.persist === 'link') changes.push('persist=link now permits persistent native visits only through a registered link');
    if (settings.respect_privacy_signals !== false) {
      changes.push('GPC and DNT now drop native analytics and replay at the collector (opted-in chat still accepts messages)');
    }
    if (changes.length) write(`Dossier 0.6 privacy upgrade for site ${id}. ${changes.join('. ')}.`);
  }
}
