import { cpSync } from 'node:fs';
import { defineConfig } from 'vite';

// pdf.js가 실행 중에 읽는 글꼴, 문자 매핑, 이미지 해독 대체본을 같은 출처에서 제공한다(CDN 없음).
export default defineConfig({
  plugins: [
    {
      name: 'viewer-licenses',
      apply: 'build',
      closeBundle() {
        for (const [name, entries] of [
          ['@rhwp/core', ['LICENSE', 'notices']],
          ['@silurus/ooxml', ['LICENSE', 'THIRD_PARTY_NOTICES.md']],
        ] as const) {
          for (const entry of entries) {
            cpSync(`node_modules/${name}/${entry}`, `dist/licenses/${name}/${entry}`, { recursive: true });
          }
        }
      },
    },
    {
      name: 'pdfjs-assets',
      apply: 'build',
      closeBundle() {
        for (const dir of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
          cpSync(`node_modules/pdfjs-dist/${dir}`, `dist/pdfjs/${dir}`, {
            recursive: true,
            // wasm은 쓰지 않는다. JS 대체본과 라이선스만 담는다.
            filter: (source) => !source.endsWith('.wasm') && !source.includes('quickjs'),
          });
        }
      },
    },
  ],
});
