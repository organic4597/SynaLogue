import init, { HwpDocument } from '@rhwp/core';
import wasmUrl from '@rhwp/core/rhwp_bg.wasm?url';
import { makePager, ViewerError } from './shared';

let ready: Promise<void> | null = null;

function initRhwp(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      let ctx: CanvasRenderingContext2D | null = null;
      let lastFont = '';
      Object.assign(globalThis, {
        measureTextWidth(font: string, text: string) {
          if (!ctx) ctx = document.createElement('canvas').getContext('2d')!;
          if (font !== lastFont) {
            ctx.font = font;
            lastFont = font;
          }
          return ctx.measureText(text).width;
        },
      });
      await init({ module_or_path: wasmUrl });
    })().catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

export async function mountHwp(root: HTMLElement, name: string, data: Uint8Array): Promise<() => void> {
  await initRhwp();
  let doc: HwpDocument | null = null;
  try {
    doc = new HwpDocument(data);
    const total = doc.pageCount();
    if (total < 1) throw new ViewerError('문서를 표시할 수 없습니다.');
    doc.setRenderCacheLimit?.(8);
    const body = document.createElement('div');
    body.className = 'viewer-body';
    let current = 0;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    const show = (index: number) => {
      if (!doc) return;
      const canvas = document.createElement('canvas');
      canvas.className = 'viewer-canvas';
      canvas.style.maxWidth = '100%';
      canvas.style.height = 'auto';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `${name} ${index + 1}쪽`);
      doc.renderPageToCanvas(index, canvas, scale);
      body.replaceChildren(canvas);
      body.scrollTop = 0;
      current = index;
      pager.set(index, total);
    };
    const pager = makePager(root, (delta) => {
      const target = current + delta;
      if (target < 0 || target >= total) return;
      try {
        show(target);
      } catch {
        body.replaceChildren(Object.assign(document.createElement('p'), { textContent: '쪽을 표시할 수 없습니다.' }));
      }
    });
    root.append(pager.nav, body);
    show(0);
    const owned = doc;
    doc = null;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      owned.free();
    };
  } catch (error) {
    doc?.free();
    if (error instanceof ViewerError) throw error;
    throw new ViewerError('HWP 문서를 표시할 수 없습니다. 파일이 손상되었거나 지원하지 않는 형식입니다.');
  }
}
