// Lazy tracker module served at `<collector>?asset=errors`; the script-tag tracker loads it only when the option is on.
import { errors } from '../client/modules/errors.js';

(window.__dossierModules ??= {}).errors = { errors };
