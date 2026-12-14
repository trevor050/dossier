import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { scopeCss } from './src/embed/scope-css.ts';

// `@trevor050/dossier/embed`: an ES module library (React bundled) written to the package's dist/embed/.
// Usage: vite build -c vite.embed.config.ts [--outDir <dir>]
const empty = fileURLToPath(new URL('./src/embed/empty.css', import.meta.url));

/** Rewrites the inlined stylesheet for a shadow root (see scope-css.ts). */
function shadowCss(): Plugin {
  return {
    name: 'dossier-shadow-css',
    enforce: 'post',
    transform(code, id) {
      if (!/embed\.css\?inline$/.test(id)) return null;
      const m = /^export default (".*");?\s*$/s.exec(code);
      if (!m) throw new Error(`dossier-shadow-css: unexpected module shape for ${id}`);
      return { code: `export default ${JSON.stringify(scopeCss(JSON.parse(m[1]!) as string))};`, map: null };
    },
  };
}

/**
 * Plain stylesheets that views import from JS (analytics.css, boards.css?inline) would be injected into the
 * host document. embed.css @imports them into the shadow stylesheet instead, so their JS imports become
 * empty modules.
 */
function viewCssInShadow(): Plugin {
  const stub = '\0dossier-view-css';
  const inlineStub = '\0dossier-view-css-inline';
  return {
    name: 'dossier-view-css',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !/\.[jt]sx?$/.test(importer)) return null;
      if (/(^|\/)analytics\.css$/.test(source)) return stub;
      // A stylesheet a lazy view adds to the document itself (boards.css): in the embed it would land in
      // the host page, unscoped. embed.css @imports it into the shadow stylesheet instead. embed.css is
      // the shadow stylesheet itself.
      return /\.css\?inline$/.test(source) && !/(^|\/)embed\.css\?inline$/.test(source) ? inlineStub : null;
    },
    load(id) {
      if (id === stub) return 'export {};';
      return id === inlineStub ? "export default '';" : null;
    },
    generateBundle(_, bundle) {
      // Any CSS file in the output would be a stylesheet the shadow root never sees.
      const css = Object.keys(bundle).filter((f) => f.endsWith('.css'));
      if (css.length) this.error(`CSS emitted outside the shadow stylesheet: ${css.join(', ')}. @import it from embed.css.`);
    },
  };
}

export default defineConfig({
  plugins: [viewCssInShadow(), react(), tailwindcss(), shadowCss()],
  define: { __DOSSIER_EMBED__: 'true', 'process.env.NODE_ENV': JSON.stringify('production') },
  resolve: { alias: { '@fontsource-variable/geist': empty, '@fontsource-variable/geist-mono': empty } },
  build: {
    outDir: fileURLToPath(new URL('../dist/embed', import.meta.url)),
    emptyOutDir: true,
    copyPublicDir: false,
    target: 'es2022',
    minify: true,
    lib: { entry: fileURLToPath(new URL('./src/embed/index.tsx', import.meta.url)), formats: ['es'], fileName: () => 'index.js' },
    rolldownOptions: { output: { chunkFileNames: 'chunks/[name]-[hash].js', minify: true } },
  },
});
