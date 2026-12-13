// Lazy tracker module served at `<collector>?asset=chat`; the script-tag tracker loads it only when the option is on.
import { chat } from '../client/modules/chat.js';

(window.__dossierModules ??= {}).chat = { chat };
