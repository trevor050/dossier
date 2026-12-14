/**
 * Design-token overrides. The embed takes them from its host (`theme.tokens`); the standalone
 * dashboard takes them from the site setting `theme`, which the server passes in the page as
 * `<meta name="dossier-theme">`. No imports: root tests load this file directly.
 */

export type ThemeTokens = Record<string, string>;
export type SiteTheme = { light?: ThemeTokens; dark?: ThemeTokens };

export const THEME_META = 'dossier-theme';
const TOKEN = /^(color|font|radius|shadow)-[a-z0-9-]+$/;

/** `paper` / `color-paper` / `--color-paper` -> `--color-paper`; null for anything that is not a token name. */
export function tokenProperty(key: string): string | null {
  const k = key.trim().replace(/^--/, '').toLowerCase();
  const name = /^(color|font|radius|shadow)-/.test(k) ? k : `color-${k}`;
  return TOKEN.test(name) ? `--${name}` : null;
}

/** The site theme from the page meta, or null when the site sets none (or the content is not a theme). */
export function readSiteTheme(doc: Document): SiteTheme | null {
  const raw = doc.querySelector<HTMLMetaElement>(`meta[name="${THEME_META}"]`)?.content;
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as SiteTheme) : null;
  } catch {
    return null;
  }
}

/**
 * Adds the site's overrides after the UI's own tokens, with the same selectors (styles.css), so
 * `light` wins in light mode and `dark` in dark mode, whether dark comes from the system or the
 * theme switch. Font, radius and shadow tokens set under `light` apply in both modes unless `dark`
 * sets them too. Values go through `setProperty`, which parses each one on its own: a value cannot
 * add declarations or rules.
 */
export function applySiteTheme(doc: Document, theme: SiteTheme | null): void {
  if (!theme) return;
  const style = doc.createElement('style');
  style.dataset.dossierTheme = '';
  doc.head.append(style);
  const sheet = style.sheet;
  if (!sheet) return;
  const fill = (rule: CSSStyleRule, tokens: ThemeTokens | undefined) => {
    for (const [key, value] of Object.entries(tokens ?? {})) {
      const prop = tokenProperty(key);
      if (prop && typeof value === 'string' && value.trim()) rule.style.setProperty(prop, value.trim());
    }
  };
  fill(sheet.cssRules[sheet.insertRule(':root {}', sheet.cssRules.length)] as CSSStyleRule, theme.light);
  if (!theme.dark) return;
  const media = sheet.cssRules[sheet.insertRule("@media (prefers-color-scheme: dark) { :root:not([data-theme='light']) {} }", sheet.cssRules.length)] as CSSMediaRule;
  fill(media.cssRules[0] as CSSStyleRule, theme.dark);
  fill(sheet.cssRules[sheet.insertRule(":root[data-theme='dark'] {}", sheet.cssRules.length)] as CSSStyleRule, theme.dark);
}
