// Lazy tracker module served at `<collector>?asset=forms`; the script-tag tracker loads it only when the option is on.
import { forms } from '../client/modules/forms.js';

(window.__dossierModules ??= {}).forms = { forms };
