/**
 * Rewrites the app's compiled stylesheet for the embed's shadow root (build time, vite.embed.config.ts):
 *
 * - `:root`, `:host`, `html` and `body` selectors become `.dossier-embed` (the embed root), so tokens and
 *   base text styles land on the element that carries `data-theme`, and nothing styles the host element.
 * - `rem` becomes `px` (1rem = 16px) in declarations and at-rule preludes, because rem follows the HOST
 *   page's root font size. Selectors keep their escaped class names (`.top-\[1\.125rem\]`).
 * - Viewport width media queries become container queries on the embed root, so breakpoints follow the
 *   space the host gives the embed, not the window.
 * - Tailwind's `@property` fallback (custom property initial values for browsers without `@property`) is
 *   made unconditional: `@property` rules do not register inside a shadow root.
 */
export const EMBED_ROOT = '.dossier-embed';

const PROPERTY_FALLBACK = /^@supports\s*\(\(\(-webkit-hyphens:\s*none\)\)/;
const REM = /(^|[^\w.\\-])(-?)(\d*\.?\d+)rem\b/g;

export function remToPx(text: string): string {
  return text.replace(REM, (_, pre: string, sign: string, n: string) => `${pre}${sign}${trim(Number(n) * 16)}px`);
}

const trim = (n: number) => String(Math.round(n * 1000) / 1000);

function selector(prelude: string): string {
  return prelude.replace(/:root\b|:host\b(?![(-])/g, EMBED_ROOT).replace(/(^|[\s,>~+(])(html|body)(?=$|[\s,:[.>~+)])/g, `$1${EMBED_ROOT}`);
}

function atPrelude(prelude: string): string {
  const p = prelude.trim();
  if (PROPERTY_FALLBACK.test(p)) return '@supports (display:block)';
  if (/^@media\b/i.test(p) && /width/i.test(p)) {
    const m = /^@media\s+(not all and\s+)?\(\s*(min|max)-width\s*:\s*([\d.]+)(px|rem)\s*\)$/i.exec(p);
    if (!m) throw new Error(`scope-css: unsupported width media query "${p}"`);
    const px = m[4]!.toLowerCase() === 'rem' ? Number(m[3]) * 16 : Number(m[3]);
    const cond = `(${m[2]!.toLowerCase()}-width:${trim(px)}px)`;
    return `@container ${m[1] ? `not ${cond}` : cond}`;
  }
  return remToPx(prelude);
}

/** At-rules whose block holds declarations rather than rules. */
const DECL_AT = /^@(font-face|page|property|counter-style|font-feature-values)\b/i;

export function scopeCss(css: string): string {
  let out = '';
  let seg = '';
  // Block kinds: 'rules' (top level, @media, @layer, @supports ...) or 'decls' (style rule, @font-face ...).
  const stack: Array<'rules' | 'decls' | 'drop'> = [];
  const top = () => stack[stack.length - 1] ?? 'rules';
  const emit = (s: string) => {
    if (!stack.includes('drop')) out += s;
  };
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (c === '\\') {
      seg += c + (css[i + 1] ?? '');
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c) j += css[j] === '\\' ? 2 : 1;
      seg += css.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const j = end < 0 ? css.length : end + 2;
      if (css.startsWith('/*!', i)) emit(css.slice(i, j)); // license notices stay
      i = j - 1;
      continue;
    }
    if (c === '{') {
      const prelude = seg;
      seg = '';
      const at = prelude.trim().startsWith('@');
      if (at && /^@property\b/i.test(prelude.trim())) {
        stack.push('drop');
        continue;
      }
      emit(`${at ? atPrelude(prelude) : selector(prelude)}{`);
      stack.push(at && !DECL_AT.test(prelude.trim()) ? 'rules' : 'decls');
      continue;
    }
    if (c === ';' || c === '}') {
      if (top() === 'decls' || top() === 'drop') emit(remToPx(seg));
      else if (seg.trim()) emit(atPrelude(seg));
      seg = '';
      if (c === ';') emit(';');
      else {
        const was = stack.pop();
        if (was !== 'drop') emit('}');
      }
      continue;
    }
    seg += c;
  }
  if (seg.trim()) emit(seg);
  if (stack.length) throw new Error('scope-css: unbalanced braces');
  if (!out.includes('@supports (display:block)')) throw new Error('scope-css: Tailwind @property fallback not found');
  return out;
}
