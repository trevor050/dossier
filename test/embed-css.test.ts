// The build-time rewrite of the UI's stylesheet for the embed's shadow root (ui/src/embed/scope-css.ts).
import { describe, expect, it } from 'vitest';
import { remToPx, scopeCss } from '../ui/src/embed/scope-css.js';

const FALLBACK = '@layer properties{@supports (((-webkit-hyphens:none)) and (not (margin-trim:block))) or ((-moz-orient:inline) and (not (color:rgb(from red r g b)))){*,:before,:after{--tw-shadow:0 0 #0000}}}';
const scope = (css: string) => scopeCss(FALLBACK + css).slice(scopeCss(FALLBACK).length);

describe('scopeCss', () => {
  it('moves :root, :host, html and body rules onto the embed root', () => {
    expect(scope(':root,:host{--a:1}html,body{margin:0}body{color:red}:root[data-theme=dark]{--a:2}')).toBe(
      '.dossier-embed,.dossier-embed{--a:1}.dossier-embed,.dossier-embed{margin:0}.dossier-embed{color:red}.dossier-embed[data-theme=dark]{--a:2}',
    );
    expect(scope('@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--a:3}}')).toBe('@media (prefers-color-scheme:dark){.dossier-embed:not([data-theme=light]){--a:3}}');
    expect(scope('.html-x,.tbody{a:b}:host(.x){a:b}')).toBe('.html-x,.tbody{a:b}:host(.x){a:b}');
  });

  it('converts rem in values and at-rule preludes but never in escaped class names', () => {
    expect(scope('.top-\\[1\\.125rem\\]{top:1.125rem}.b{margin:-.5rem 2rem;width:calc(100% - 1rem)}')).toBe('.top-\\[1\\.125rem\\]{top:18px}.b{margin:-8px 32px;width:calc(100% - 16px)}');
    expect(remToPx('font:0.875rem/1.5 x;--spacing:.25rem')).toBe('font:14px/1.5 x;--spacing:4px');
  });

  it('turns viewport width queries into container queries on the embed root', () => {
    expect(scope('@media (min-width:48rem){.md\\:flex{display:flex}}@media not all and (min-width:40rem){.max-sm\\:x{a:b}}')).toBe(
      '@container (min-width:768px){.md\\:flex{display:flex}}@container not (min-width:640px){.max-sm\\:x{a:b}}',
    );
    expect(scope('@media (hover:hover){a:hover{b:c}}@media (pointer:coarse){.x{h:2.5rem}}')).toBe('@media (hover:hover){a:hover{b:c}}@media (pointer:coarse){.x{h:40px}}');
    expect(() => scope('@media (min-width:40rem) and (orientation:portrait){.x{a:b}}')).toThrow(/unsupported width media query/);
  });

  it('makes the @property fallback unconditional and drops @property rules', () => {
    const out = scopeCss(`${FALLBACK}@property --tw-shadow{syntax:"*";inherits:false;initial-value:0 0 #0000}.x{content:"a{b}c"}`);
    expect(out).toBe('@layer properties{@supports (display:block){*,:before,:after{--tw-shadow:0 0 #0000}}}.x{content:"a{b}c"}');
    expect(() => scopeCss('.x{a:b}')).toThrow(/fallback not found/);
  });

  it('keeps license comments and drops others', () => {
    expect(scopeCss(`/*! keep */${FALLBACK}/* drop */.x{a:b}`)).toBe(`/*! keep */${scopeCss(FALLBACK)}.x{a:b}`);
  });
});
