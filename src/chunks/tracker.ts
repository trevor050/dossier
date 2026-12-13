/**
 * Entry for the drop-in <script> tag served by the collector:
 *
 *   <script defer src="/api/collect" data-replay="0.25"></script>
 *
 * The collector URL is taken from the script's own src. Options come from data attributes.
 * Imports the core, not `client/index.ts`: an IIFE bundle would inline that file's dynamic
 * imports. Optional modules load as `<collector>?asset=<name>` chunks (`src/chunks/<name>.ts`).
 */
import { init, loadScript, type Dossier, type DossierOptions, type ModuleLoader } from '../client/core.js';
import { optIn, optOut } from '../client/privacy.js';
import { withQuery } from '../client/util.js';
import { VERSION } from '../version.js';

declare global {
  interface Window {
    dossier?: Dossier & { optIn: typeof optIn };
  }
}

const load: ModuleLoader = (name, endpoint) => {
  const ready = () => window.__dossierModules?.[name];
  const loaded = ready();
  if (loaded) return Promise.resolve(loaded);
  return loadScript(withQuery(endpoint, { asset: name, v: VERSION })).then(() => ready() ?? Promise.reject(new Error(name)));
};

const initDossier = (options: DossierOptions = {}) => init(options, load);

const el = document.currentScript as HTMLScriptElement | null;
if (el && !window.dossier) {
  const d = el.dataset;
  const endpoint = new URL(el.src, location.href);
  endpoint.search = '';
  const opts: DossierOptions = {
    endpoint: endpoint.origin === location.origin ? endpoint.pathname : endpoint.toString(),
  };
  if (d.replay) opts.replay = Math.max(0, Math.min(1, Number(d.replay) || 0));
  if (d.fingerprint === 'true' || d.fingerprint === '') opts.fingerprint = true;
  if (d.sections) opts.sections = d.sections === 'false' ? false : d.sections;
  const csv = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
  const on = (v: string | undefined) => v === 'true' || v === '';
  if (d.linkParams ?? d.linkParam) opts.linkParams = csv((d.linkParams ?? d.linkParam)!);
  if (d.optOutParams) opts.optOutParams = csv(d.optOutParams);
  if (d.optOutCookie) opts.optOutCookie = d.optOutCookie;
  if (d.respectPrivacySignals === 'false') opts.respectPrivacySignals = false;
  if (d.persist === 'cookie' || d.persist === 'none' || d.persist === 'link') opts.persist = d.persist;
  if (on(d.vitals)) opts.vitals = true;
  if (d.errors === 'false') opts.errors = false;
  if (on(d.forms)) opts.forms = true;
  if (on(d.chatCapture)) opts.chatCapture = true;
  window.dossier = Object.assign(initDossier(opts), { optIn });
} else if (!window.dossier) {
  window.dossier = Object.assign(initDossier(), { optIn, optOut });
}
