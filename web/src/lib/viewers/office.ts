import { makePager, ViewerError } from './shared';

// 렌더링 결과는 모두 canvas다. 링크·외부 글꼴·미디어 재생은 끈다.
const BASE = {
  mode: 'main' as const,
  fonts: [] as const,
  cjkFallback: 'kr' as const,
  enableHyperlinks: false,
  resourceLimits: {
    maxArchiveEntryBytes: 32 * 1024 * 1024,
    maxTotalInflatedBytes: 64 * 1024 * 1024,
    maxArchiveEntries: 2048,
  },
};

const FAIL = '문서를 표시할 수 없습니다. 파일이 손상되었거나 지원하지 않는 형식입니다.';

export async function mountDocx(root: HTMLElement, name: string, data: ArrayBuffer): Promise<() => void> {
  const { DocxViewer } = await import('@silurus/ooxml/docx');
  const canvas = document.createElement('canvas');
  canvas.className = 'viewer-canvas';
  canvas.style.maxWidth = '100%';
  let viewer: InstanceType<typeof DocxViewer> | null = null;
  const pager = makePager(root, (delta) => {
    if (!viewer) return;
    void (delta < 0 ? viewer.prevPage() : viewer.nextPage()).catch(() => undefined);
  });
  root.append(pager.nav, canvas);
  try {
    viewer = new DocxViewer(canvas, {
      ...BASE,
      enableTextSelection: false,
      onPageChange: (index, total) => pager.set(index, total),
    });
    await viewer.load(data);
    await viewer.waitUntilLayoutComplete();
    await viewer.goToPage(0);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${name} 1쪽`);
    pager.set(viewer.currentPage, viewer.pageCount);
    const owned = viewer;
    viewer = null;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      owned.destroy();
    };
  } catch {
    viewer?.destroy();
    throw new ViewerError(FAIL);
  }
}

export async function mountPptx(root: HTMLElement, name: string, data: ArrayBuffer): Promise<() => void> {
  const { PptxViewer } = await import('@silurus/ooxml/pptx');
  const canvas = document.createElement('canvas');
  canvas.className = 'viewer-canvas';
  canvas.style.maxWidth = '100%';
  let viewer: InstanceType<typeof PptxViewer> | null = null;
  const pager = makePager(root, (delta) => {
    if (!viewer) return;
    void (delta < 0 ? viewer.prevSlide() : viewer.nextSlide()).catch(() => undefined);
  });
  root.append(pager.nav, canvas);
  try {
    viewer = new PptxViewer(canvas, {
      ...BASE,
      enableMediaPlayback: false,
      enableTextSelection: false,
      onSlideChange: (index, total) => pager.set(index, total),
    });
    await viewer.load(data);
    await viewer.waitUntilLayoutComplete();
    await viewer.goToSlide(0);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${name} 1쪽`);
    pager.set(viewer.slideIndex, viewer.slideCount);
    const owned = viewer;
    viewer = null;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      owned.destroy();
    };
  } catch {
    viewer?.destroy();
    throw new ViewerError(FAIL);
  }
}

export async function mountXlsx(root: HTMLElement, data: ArrayBuffer): Promise<() => void> {
  const { XlsxViewer } = await import('@silurus/ooxml/xlsx');
  const host = document.createElement('div');
  host.style.height = '60vh';
  host.style.minHeight = '320px';
  root.append(host);
  let viewer: InstanceType<typeof XlsxViewer> | null = null;
  try {
    viewer = new XlsxViewer(host, { ...BASE, showZoomSlider: false });
    await viewer.load(data);
    const owned = viewer;
    viewer = null;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      owned.destroy();
    };
  } catch {
    viewer?.destroy();
    throw new ViewerError(FAIL);
  }
}
