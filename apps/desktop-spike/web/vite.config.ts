import { cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import webConfig from '../../../web/vite.config.ts';

const webRoot = fileURLToPath(new URL('../../../web/', import.meta.url));
const base = webConfig as any;

export default defineConfig({
  ...base,
  root: fileURLToPath(new URL('.', import.meta.url)),
  publicDir: `${webRoot}public`,
  plugins: [
    // Mirrors the pdfjs-assets plugin in web/vite.config.ts, copying pdf.js assets from web/node_modules.
    {
      name: 'pdfjs-assets',
      apply: 'build',
      closeBundle() {
        for (const dir of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
          cpSync(`${webRoot}node_modules/pdfjs-dist/${dir}`, `dist/pdfjs/${dir}`, {
            recursive: true,
            filter: (source) => !source.endsWith('.wasm') && !source.includes('quickjs'),
          });
        }
      },
    },
  ],
  resolve: {
    ...(base.resolve ?? {}),
    // React lives in web/node_modules; never bundle a second copy.
    dedupe: ['react', 'react-dom'],
  },
  build: {
    ...(base.build ?? {}),
    outDir: 'dist',
    emptyOutDir: true,
  },
});
