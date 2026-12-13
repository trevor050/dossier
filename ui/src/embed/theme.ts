import type { DossierTheme } from './public';

/** The UI's own sans stack when the host has no font of its own (Geist is not bundled in the embed). */
const UI_SANS = 'ui-sans-serif, system-ui, sans-serif';
const TOKEN = /^(color|font|radius|shadow)-[a-z0-9-]+$/;

/** `paper` / `color-paper` / `--color-paper` -> `--color-paper`; null for anything that is not a token name. */
export function tokenProperty(key: string): string | null {
  const k = key.trim().replace(/^--/, '').toLowerCase();
  const name = /^(color|font|radius|shadow)-/.test(k) ? k : `color-${k}`;
  return TOKEN.test(name) ? `--${name}` : null;
}

/** The host's font family, unless it is only the browser default (serif), which the UI never uses. */
export function hostFont(family: string): string {
  const f = family.trim();
  return !f || /^(?:"?times new roman"?|times|serif|-webkit-standard)$/i.test(f) ? UI_SANS : f;
}

/** Applies mode and token overrides to the embed root. Returns the properties it set, to clear on the next call. */
export function applyTheme(root: HTMLElement, theme: DossierTheme, font: string, previous: string[] = []): string[] {
  for (const p of previous) root.style.removeProperty(p);
  root.dataset.theme = theme.mode === 'dark' ? 'dark' : 'light';
  const set: string[] = [];
  root.style.setProperty('--font-sans', font);
  set.push('--font-sans');
  for (const [key, value] of Object.entries(theme.tokens ?? {})) {
    const prop = tokenProperty(key);
    if (!prop || typeof value !== 'string' || !value.trim()) continue;
    // setProperty parses the value on its own, so a value cannot add declarations or rules.
    root.style.setProperty(prop, value.trim());
    if (!set.includes(prop)) set.push(prop);
  }
  return set;
}
