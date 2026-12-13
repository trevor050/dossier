/**
 * `@trevor050/dossier/client`: the tracker for bundler installs. Optional modules are loaded
 * with literal dynamic imports, so the host's bundler splits each into its own chunk and a
 * module that is off is never downloaded.
 */
import { init, type Dossier, type DossierOptions, type ModuleLoader, type TrackerModules } from './core.js';

export { resolvePersist } from './core.js';
export type { ChatEvent, ChatEventName, Dossier, DossierOptions, Persist, ReplayOptions } from './core.js';
export { optIn, optOut, isOptedOut } from './privacy.js';

const load = ((name: keyof TrackerModules) => {
  switch (name) {
    case 'errors':
      return import('./modules/errors.js');
    case 'forms':
      return import('./modules/forms.js');
    case 'vitals':
      return import('./modules/vitals.js');
    case 'chat':
      return import('./modules/chat.js');
  }
}) as ModuleLoader;

/**
 * Start tracking. Returns a handle for custom events and section attribution.
 * Safe to call during SSR (returns a no-op) and never throws.
 */
export function initDossier(options: DossierOptions = {}): Dossier {
  return init(options, load);
}
