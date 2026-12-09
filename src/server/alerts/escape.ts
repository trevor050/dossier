/**
 * Text safety for alert channels
 * ------------------------------
 * Visitor-controlled text (form fields, chat lines, page paths, network names) ends up in
 * Discord, ntfy and webhooks. Every channel gets `clean` (no control or bidi-override
 * characters, no live @everyone/@here). Discord additionally gets `md` for visitor values:
 * markdown and `<@id>` / `<@&role>` / `<#channel>` mention syntax escaped, so a message can
 * neither format itself nor ping anyone. Discord requests also carry
 * `allowed_mentions: { parse: [] }` (belt and braces).
 */

const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f​-‏‪-‮⁦-⁩﻿]/g;
/** With [ and ] escaped, ( ) cannot form a masked link; < escaped kills mention syntax. */
const MD_RE = /([\\*_~`|>#[\]<])/g;
export const DISCORD_MAX = 1990;
export const NTFY_MAX = 3900;
const PORTAL_NOTE = '\n... (full text in the portal)';

/** No control or direction-override characters, and no live @everyone/@here anywhere. */
export function clean(text: unknown): string {
  return String(text ?? '')
    .replace(CTRL_RE, '')
    .replace(/@(everyone|here)\b/gi, '@​$1');
}

/** Visitor text for Discord: markdown and mention syntax escaped, then cleaned. */
export function md(text: unknown): string {
  return clean(String(text ?? '').replace(CTRL_RE, '').replace(MD_RE, '\\$1'));
}

/**
 * Composed text for Discord: every line markdown-escaped except a line that is exactly one of our
 * own http(s) links (escaping would break the link). Visitor values never stand alone on such a line.
 */
export function mdLines(text: string): string {
  return text
    .split('\n')
    .map((l) => (/^https?:\/\/[^\s<>]+$/.test(l) ? clean(l) : md(l)))
    .join('\n');
}

/** Slack: &, <, > are its control characters. */
export function slack(text: unknown): string {
  return clean(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Split on line breaks into pieces of at most `limit` characters; hard-split longer lines. */
export function chunks(text: string, limit = DISCORD_MAX): string[] {
  const out: string[] = [];
  let cur = '';
  for (let line of text.split('\n')) {
    while (line.length > limit) {
      let cut = limit;
      while (cut > 1 && line[cut - 1] === '\\') cut--; // don't strand an escape at the end of a piece
      const piece = line.slice(0, cut);
      line = line.slice(cut);
      if (cur) {
        out.push(cur);
        cur = '';
      }
      out.push(piece);
    }
    cur = cur ? `${cur}\n${line}` : line;
    if (cur.length > limit) {
      const at = cur.lastIndexOf('\n');
      out.push(cur.slice(0, at));
      cur = cur.slice(at + 1);
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** ntfy turns messages over ~4 KB into attachments: cut (on a UTF-8 boundary) with a pointer to the portal. */
export function ntfyCap(text: string): string {
  const raw = Buffer.from(text, 'utf8');
  if (raw.length <= NTFY_MAX) return text;
  const room = NTFY_MAX - Buffer.byteLength(PORTAL_NOTE);
  // Decoding a cut multi-byte sequence yields U+FFFD; drop it like Python's errors="ignore".
  return raw.subarray(0, room).toString('utf8').replace(/�+$/, '').trimEnd() + PORTAL_NOTE;
}

/** Fill `{{name}}` placeholders; unknown names become empty. Values are escaped by `x`. */
export function render(template: string, values: Record<string, string>, x: (v: string) => string = clean): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k: string) => x(values[k] ?? ''));
}
