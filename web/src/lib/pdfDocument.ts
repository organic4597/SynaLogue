/**
 * 미리보기를 처음 열 때만 내려받는 pdf.js 조각.
 * 화면 그리기 API만 쓴다. 뷰어, 주석 층, 스크립트 샌드박스를 넣지 않으므로 PDF 안의 스크립트는 실행되지 않는다.
 * wasm은 CSP(script-src 'self')에서 컴파일할 수 없어 끄고, pdf.js의 JS 대체본을 쓴다.
 */
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

// vite.config.ts가 빌드할 때 dist/pdfjs/ 아래로 복사한다.
const ASSETS = '/pdfjs/';

export function openPdf(data: Uint8Array) {
  return getDocument({
    data,
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    iccUrl: `${ASSETS}iccs/`,
    wasmUrl: `${ASSETS}wasm/`,
    useWasm: false,
    enableXfa: false,
  });
}
