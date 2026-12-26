import { openPdf } from '../pdfDocument';
import { makePager, ViewerError } from './shared';

const MAX_CANVAS_PIXELS = 16_000_000;

export async function mountPdf(root: HTMLElement, name: string, data: Uint8Array): Promise<() => void> {
  const task = openPdf(data);
  const body = document.createElement('div');
  body.className = 'viewer-body';
  let current = 0;
  let disposed = false;
  let doc: Awaited<typeof task.promise> | null = null;

  const show = async (number: number) => {
    if (!doc) return;
    const page = await doc.getPage(number);
    const natural = page.getViewport({ scale: 1 });
    const width = body.clientWidth || natural.width;
    const scale = Math.min(
      (width / natural.width) * window.devicePixelRatio,
      Math.sqrt(MAX_CANVAS_PIXELS / (natural.width * natural.height)),
    );
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.className = 'viewer-canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${name} ${number + 1}쪽`);
    await page.render({ canvas, viewport }).promise;
    if (disposed) return;
    body.replaceChildren(canvas);
    body.scrollTop = 0;
    current = number;
    pager.set(number - 1, doc.numPages);
  };
  const fail = () => body.replaceChildren(Object.assign(document.createElement('p'), { textContent: '이 PDF를 표시할 수 없습니다.' }));
  const pager = makePager(root, (delta) => {
    if (!doc) return;
    const target = current + delta;
    if (target < 1 || target > doc.numPages) return;
    void show(target).catch(fail);
  });
  root.append(pager.nav, body);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    void task.destroy();
  };

  try {
    doc = await task.promise;
    if (disposed) throw new ViewerError('PDF를 표시할 수 없습니다.');
    await show(1);
    return dispose;
  } catch {
    dispose();
    throw new ViewerError('PDF를 표시할 수 없습니다. 파일이 손상되었을 수 있습니다.');
  }
}
