/** Human labels for clicks, without ever reading what a visitor typed. */

const CLICKABLE = 'a, button, [role="button"], [role="link"], [role="tab"], [role="menuitem"], summary, [data-track]';
// Any contenteditable value except "false" makes text editable ("", true, plaintext-only, and
// unknown values that inherit); an editable ancestor makes everything below it editable.
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
const FIELDS = 'input, textarea, select, option';
const PRIVATE = '[data-dossier-private]';
const NEVER = `${FIELDS}, ${EDITABLE}, ${PRIVATE}`;

/**
 * What a click was on, as a person would name it: the element's aria-label, else its
 * rendered text (block children separated by a space), whitespace collapsed and cut at 60 characters. Nothing is read when the
 * element is, contains or sits inside a form field, an editable region or a
 * [data-dossier-private] area, and nothing for clicks that are not on a link or control.
 */
export function clickLabel(target: Element): string | undefined {
  const el = target.closest(CLICKABLE);
  if (!el) return undefined;
  if (target.closest(NEVER) || el.closest(NEVER) || el.querySelector(NEVER)) return undefined;
  if ((el as HTMLElement).isContentEditable === true || (target as HTMLElement).isContentEditable === true) return undefined;
  if (el.ownerDocument?.designMode === 'on') return undefined;
  // innerText follows layout, so block children ("Our team" / "The people...") get a break
  // between them instead of being glued together like textContent does.
  const visible = (el as HTMLElement).innerText;
  const raw = el.getAttribute('aria-label')?.trim() || (typeof visible === 'string' && visible.trim() ? visible : el.textContent) || '';
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
}
