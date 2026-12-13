// Lazy tracker module served at `<collector>?asset=vitals`; the script-tag tracker loads it only when the option is on.
import { vitals } from '../client/modules/vitals.js';

(window.__dossierModules ??= {}).vitals = { vitals };
