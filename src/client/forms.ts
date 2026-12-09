/**
 * Form funnel events: first interaction, submit attempts and submits the browser blocked
 * as invalid. Only form and field names are reported, never what was typed.
 */

export type FormReport = (type: 'form_start' | 'form_submit' | 'form_invalid', data: Record<string, unknown>) => void;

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

/**
 * Listen for form activity on `doc`. `engagedMs` returns the visitor's active time so far,
 * reported with `form_start` ("how long they read before starting"). Returns a cleanup.
 */
export function watchForms(doc: Document, report: FormReport, engagedMs: () => number): () => void {
  const started = new WeakSet<HTMLFormElement>();
  const lastInvalid = new WeakMap<HTMLFormElement, number>();
  const formOf = (target: EventTarget | null): HTMLFormElement | null => {
    if (!(target instanceof Element)) return null;
    if (target instanceof HTMLFormElement) return target;
    const own = (target as HTMLInputElement).form;
    return own instanceof HTMLFormElement ? own : target.closest('form');
  };

  const onFocus = (e: Event) => {
    const t = e.target;
    if (!(t instanceof Element) || !t.matches(FIELDS)) return;
    if (NOT_FIELDS.has((t.getAttribute('type') ?? '').toLowerCase())) return;
    const form = formOf(t);
    if (!form || started.has(form)) return;
    started.add(form);
    report('form_start', { form: formName(form), engaged_ms: Math.round(engagedMs()) });
  };
  const onSubmit = (e: Event) => {
    const form = formOf(e.target);
    if (form) report('form_submit', { form: formName(form) });
  };
  // `invalid` fires once per bad field; report the first per form and second.
  const onInvalid = (e: Event) => {
    const form = formOf(e.target);
    if (!form) return;
    const now = Date.now();
    if (now - (lastInvalid.get(form) ?? 0) < 1000) return;
    lastInvalid.set(form, now);
    const field = e.target instanceof Element && e.target !== form ? fieldName(e.target) : undefined;
    report('form_invalid', field ? { form: formName(form), field } : { form: formName(form) });
  };

  const opts = { capture: true, passive: true };
  doc.addEventListener('focusin', onFocus, opts);
  doc.addEventListener('submit', onSubmit, opts);
  doc.addEventListener('invalid', onInvalid, opts);
  return () => {
    doc.removeEventListener('focusin', onFocus, opts);
    doc.removeEventListener('submit', onSubmit, opts);
    doc.removeEventListener('invalid', onInvalid, opts);
  };
}
