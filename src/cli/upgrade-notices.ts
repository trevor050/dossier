import type { Db } from '../server/db.js';
import { loadSites, type Site } from '../server/sites.js';

/** The 0.6 privacy behavior changes that apply to a site (empty for relay sites and when none apply). */
export function privacyUpgradeChanges(site: Pick<Site, 'settings'>): string[] {
  const { settings } = site;
  if (settings.ingest === 'relay') return [];
  const changes: string[] = [];
  if (settings.persist === 'none') changes.push('persist=none now forces native analytics to be cookieless and disables replay');
  if (settings.persist === 'link') changes.push('persist=link now permits persistent native visits only through a registered link');
  if (settings.respect_privacy_signals !== false) {
    changes.push('GPC and DNT now drop native analytics and replay at the collector (opted-in chat still accepts messages)');
  }
  return changes;
}

export async function reportPrivacyUpgrade(db: Db, write: (message: string) => void): Promise<void> {
  for (const site of await loadSites(db)) {
    const changes = privacyUpgradeChanges(site);
    if (changes.length) write(`Dossier 0.6 privacy upgrade for site ${site.id}. ${changes.join('. ')}.`);
  }
}
