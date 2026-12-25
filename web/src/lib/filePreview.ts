/**
 * 첨부 파일 보기 전용 창. 업로드된 파일은 믿지 않는다.
 * - 저장된 content-type과 파일 앞부분(magic bytes)이 모두 맞는 래스터 이미지와 PDF만 그린다.
 * - 문서(HTML, SVG 등)로는 절대 열지 않는다. 이미지는 <img>, PDF는 pdf.js가 canvas에만 그린다.
 * - 받기는 기존 인증 다운로드 API를 그대로 쓰므로 권한 검사는 서버가 한다.
 */
export const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
const MAX_CANVAS_PIXELS = 16_000_000;

const SIGNATURES: Record<string, (head: string) => boolean> = {
  'image/png': (h) => h.startsWith('\x89PNG\r\n\x1a\n'),
  'image/jpeg': (h) => h.startsWith('\xff\xd8\xff'),
  'image/gif': (h) => h.startsWith('GIF87a') || h.startsWith('GIF89a'),
  'image/webp': (h) => h.startsWith('RIFF') && h.slice(8, 12) === 'WEBP',
  'application/pdf': (h) => h.startsWith('%PDF-'),
};

export function canPreview(contentType: string): boolean {
  return Object.hasOwn(SIGNATURES, contentType);
}

type PreviewFile = {
  url: string;
  filename: string;
  contentType: string;
  size: number;
  onDownload: () => void;
};

export function previewFile({ url, filename, contentType, size, onDownload }: PreviewFile): void {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}) =>
    Object.assign(document.createElement(tag), props);

  const dialog = el('dialog', { className: 'creation-dialog file-preview' });
  dialog.setAttribute('aria-labelledby', 'file-preview-title');
  const body = el('div', { className: 'file-preview-body' });
  const pager = el('div', { className: 'row file-preview-pager', hidden: true });
  const download = el('button', { type: 'button', textContent: '다운로드' });
  const close = el('button', { type: 'button', textContent: '닫기', className: 'primary', autofocus: true });
  const actions = el('div', { className: 'row' });
  actions.append(download, close);
  dialog.append(el('h2', { id: 'file-preview-title', textContent: filename }), body, pager, actions);

  const abort = new AbortController();
  const cleanups: Array<() => void> = [() => abort.abort()];
  const dismiss = () => dialog.close();
  download.onclick = onDownload;
  close.onclick = dismiss;
  dialog.onclick = (event) => {
    if (event.target === dialog) dismiss();
  };
  dialog.onkeydown = (event) => event.stopPropagation();
  dialog.onclose = () => {
    window.removeEventListener('hashchange', dismiss);
    cleanups.forEach((run) => run());
    dialog.remove();
  };
  window.addEventListener('hashchange', dismiss);
  document.body.append(dialog);
  dialog.showModal();

  const status = (role: 'status' | 'alert', message: string) => {
    const note = el('p', { textContent: message });
    note.setAttribute('role', role);
    pager.hidden = true;
    body.replaceChildren(note);
  };
  const fail = () => status('alert', '이 파일은 미리 볼 수 없습니다. 내려받아 확인하세요.');

  if (size > MAX_PREVIEW_BYTES) {
    status('alert', `${MAX_PREVIEW_BYTES / 1024 / 1024} MB보다 큰 파일은 미리 볼 수 없습니다. 내려받아 확인하세요.`);
    return;
  }
  status('status', '불러오는 중…');

  void (async () => {
    const response = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'X-SynaLogue': '1' },
      signal: abort.signal,
    });
    if (!response.ok) {
      status('alert', '파일을 불러올 수 없습니다. 권한이 없거나 삭제된 파일일 수 있습니다.');
      return;
    }
    const blob = await response.blob();
    const head = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
    if (abort.signal.aborted) return;
    if (blob.size > MAX_PREVIEW_BYTES || !canPreview(contentType) || !SIGNATURES[contentType](head)) {
      fail();
      return;
    }

    if (contentType !== 'application/pdf') {
      const objectUrl = URL.createObjectURL(new Blob([blob], { type: contentType }));
      cleanups.push(() => URL.revokeObjectURL(objectUrl));
      const image = el('img', { src: objectUrl, alt: filename });
      image.onerror = fail;
      body.replaceChildren(image);
      return;
    }

    const data = new Uint8Array(await blob.arrayBuffer());
    const { openPdf } = await import('./pdfDocument');
    if (abort.signal.aborted) return;
    const task = openPdf(data);
    cleanups.push(() => void task.destroy());
    const pdf = await task.promise;

    const previous = el('button', { type: 'button', textContent: '이전 쪽' });
    const next = el('button', { type: 'button', textContent: '다음 쪽' });
    const count = el('span');
    count.setAttribute('aria-live', 'polite');
    pager.replaceChildren(previous, count, next);

    const show = async (number: number) => {
      previous.disabled = next.disabled = true;
      const page = await pdf.getPage(number);
      const natural = page.getViewport({ scale: 1 });
      const width = body.clientWidth || natural.width;
      const scale = Math.min(
        (width / natural.width) * window.devicePixelRatio,
        Math.sqrt(MAX_CANVAS_PIXELS / (natural.width * natural.height)),
      );
      const viewport = page.getViewport({ scale });
      const canvas = el('canvas', { width: Math.floor(viewport.width), height: Math.floor(viewport.height) });
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `${filename} ${number}쪽`);
      await page.render({ canvas, viewport }).promise;
      body.replaceChildren(canvas);
      body.scrollTop = 0;
      count.textContent = `${number} / ${pdf.numPages}`;
      pager.hidden = false;
      previous.disabled = number <= 1;
      next.disabled = number >= pdf.numPages;
      previous.onclick = () => void show(number - 1).catch(fail);
      next.onclick = () => void show(number + 1).catch(fail);
    };
    await show(1);
  })().catch(() => {
    if (!abort.signal.aborted) fail();
  });
}
