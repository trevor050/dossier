/**
 * Form funnel events: first interaction, submit attempts and submits the browser blocked
 * as invalid. Only form and field names are reported, never what was typed.
 *
 * Lazy tracker module (`forms: true`). The core listens for `focusin`, `submit` and `invalid`
 * (capture phase) from the start and hands each one over with the time it happened, so events
 * from before this module loaded are reported exactly as if it had been there.
 */
import type { Track } from './types.js';

/** One form-related DOM event as the core saw it: its type, target, time and the visitor's active ms at that moment. */
export type FormInput = (type: string, target: EventTarget | null, at: number, engagedMs: number) => void;

const FIELDS = 'input, textarea, select';
const NOT_FIELDS = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

function clean(v: string | null | undefined, max: number): string {
  return (v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** A stable name for a form: `data-dossier-form`, its id, its name, then its accessible label. */
export function formName(form: HTMLFormElement): string {
  // getAttribute, not form.id / form.name: a field named "id" or "name" shadows those properties.
  for (const attr of ['data-dossier-form', 'id', 'name', 'aria-label']) {
    const v = clean(form.getAttribute(attr), 60);
    if (v) return v;
  }
  return 'form';
}

/** A field's name for `form_invalid` (its name or id; never its value). */
function fieldName(el: Element): string | undefined {
  return clean(el.getAttribute('name') || el.getAttribute('id'), 60) || undefined;
}

/** The handler for form events; `form_start` carries the active time before the first field was focused. */
export function forms(track: Track): FormInput {
  const started = new WeakSet<HTMLFormElement>();
  const lastInvalid = new WeakMap<HTMLFormElement, number>();
  const formOf = (target: EventTarget | null): HTMLFormElement | null => {
    if (!(target instanceof Element)) return null;
    if (target instanceof HTMLFormElement) return target;
    const own = (target as HTMLInputElement).form;
    return own instanceof HTMLFormElement ? own : target.closest('form');
  };

  return (type, t, at, engagedMs) => {
    if (type === 'focusin') {
      if (!(t instanceof Element) || !t.matches(FIELDS)) return;
      if (NOT_FIELDS.has((t.getAttribute('type') ?? '').toLowerCase())) return;
      const form = formOf(t);
      if (!form || started.has(form)) return;
      started.add(form);
      track('form_start', { form: formName(form), engaged_ms: Math.round(engagedMs) }, at);
      return;
    }
    const form = formOf(t);
    if (!form) return;
    if (type === 'submit') {
      track('form_submit', { form: formName(form) }, at);
      return;
    }
    // `invalid` fires once per bad field; report the first per form and second.
    if (at - (lastInvalid.get(form) ?? 0) < 1000) return;
    lastInvalid.set(form, at);
    const field = t instanceof Element && t !== form ? fieldName(t) : undefined;
    track('form_invalid', field ? { form: formName(form), field } : { form: formName(form) }, at);
  };
}
