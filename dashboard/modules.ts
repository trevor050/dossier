import type { SiteInfo } from './registry.js';

/** Tabs that belong to a module (everything else is core site analytics). */
export const VIEW_MODULES: Readonly<Record<string, 'inbox' | 'outreach'>> = { inbox: 'inbox', prospects: 'outreach', campaigns: 'outreach', accounts: 'outreach' };

/**
 * Whether a tab may show: core tabs always; a module's tab only when the instance shows that module
 * (`flags`, from the dashboard options) and the module is on for the site (`site.modules`).
 */
export function allowedView(id: string, flags: { inbox: boolean; outreach: boolean }, site?: Pick<SiteInfo, 'modules'>): boolean {
  const module = VIEW_MODULES[id];
  if (!module) return true;
  return flags[module] && site?.modules?.[module] !== false;
}
