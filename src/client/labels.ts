/** Human labels for clicks, without ever reading what a visitor typed. */

const CLICKABLE = 'a, button, [role="button"], [role="link"], [role="tab"], [role="menuitem"], summary, [data-track]';
const NEVER_LABEL = 'input, textarea, select, option, [contenteditable=""], [contenteditable="true"], [data-dossier-private]';

/**
 * What a click was on, as a person would name it: the element's aria-label, else its
 * visible text, whitespace collapsed and cut at 60 characters. Never form fields or their
 * values, nothing inside [data-dossier-private], and nothing for clicks that are not on a
 * link or control.
 */
export function clickLabel(target: Element): string | undefined {
  const el = target.closest(CLICKABLE);
  if (!el || target.closest(NEVER_LABEL) || el.closest(NEVER_LABEL) || el.querySelector('input, textarea, select, [data-dossier-private]')) return undefined;
  const raw = el.getAttribute('aria-label') || el.textContent || '';
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
}
