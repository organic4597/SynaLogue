import {
  IMAGE_TYPES,
  MAX_PREVIEW_BYTES,
  OLE_SIGNATURE,
  ViewerError,
  asciiIncludes,
  bytesStartWith,
  isZip,
} from './shared';

export type ViewerKind = 'pdf' | 'image' | 'hwp' | 'docx' | 'xlsx' | 'pptx';
export { MAX_PREVIEW_BYTES };

const KINDS: Record<string, ViewerKind> = {
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  hwp: 'hwp',
  hwpx: 'hwp',
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
};

function extension(name: string): string | null {
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = name.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : null;
}

export function viewerKind(name: string): ViewerKind | null {
  const ext = extension(name);
  return ext && Object.hasOwn(KINDS, ext) ? KINDS[ext] : null;
}

function zipHas(data: Uint8Array, entry: string): boolean {
  return isZip(data) && asciiIncludes(data, entry);
}

function validate(ext: string, kind: ViewerKind, data: Uint8Array): ArrayBuffer {
  if (data.byteLength > MAX_PREVIEW_BYTES) {
    throw new ViewerError(`${MAX_PREVIEW_BYTES / 1024 / 1024} MB보다 큰 파일은 미리 볼 수 없습니다.`);
  }
  const fail = () => new ViewerError('미리 볼 수 없는 파일입니다. 내용이 확장자와 맞지 않습니다.');
  if (kind === 'pdf') {
    if (!asciiIncludes(data.subarray(0, 8), '%PDF-')) throw fail();
  } else if (kind === 'image') {
    const type = IMAGE_TYPES[ext];
    if (!type || !type.signature(data)) throw fail();
  } else if (ext === 'hwp') {
    if (!bytesStartWith(data, OLE_SIGNATURE)) throw fail();
  } else if (ext === 'hwpx') {
    if (!zipHas(data, 'Contents/section0.xml') || asciiIncludes(data, 'vbaProject.bin')) throw fail();
  } else {
    const marker = ext === 'docx' ? 'word/document.xml' : ext === 'xlsx' ? 'xl/workbook.xml' : 'ppt/presentation.xml';
    if (!zipHas(data, marker) || asciiIncludes(data, 'vbaProject.bin')) throw fail();
  }
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

export async function mountViewer(
  container: HTMLElement,
  file: { name: string; data: ArrayBuffer },
): Promise<() => void> {
  const ext = extension(file.name);
  const kind = viewerKind(file.name);
  if (!ext || !kind) throw new ViewerError('미리 볼 수 없는 형식입니다.');
  const bytes = new Uint8Array(file.data);
  const own = validate(ext, kind, bytes);
  const viewBytes = new Uint8Array(own);

  const root = document.createElement('div');
  root.className = 'doc-viewer';
  container.append(root);
  try {
    let dispose: () => void;
    if (kind === 'image') {
      const { mountImage } = await import('./image');
      dispose = await mountImage(root, ext, file.name, viewBytes);
    } else if (kind === 'pdf') {
      const { mountPdf } = await import('./pdf');
      dispose = await mountPdf(root, file.name, viewBytes);
    } else if (kind === 'hwp') {
      const { mountHwp } = await import('./hwp');
      dispose = await mountHwp(root, file.name, viewBytes);
    } else if (kind === 'docx') {
      const { mountDocx } = await import('./office');
      dispose = await mountDocx(root, file.name, own);
    } else if (kind === 'xlsx') {
      const { mountXlsx } = await import('./office');
      dispose = await mountXlsx(root, own);
    } else {
      const { mountPptx } = await import('./office');
      dispose = await mountPptx(root, file.name, own);
    }
    return () => {
      try {
        dispose();
      } finally {
        root.remove();
      }
    };
  } catch (error) {
    root.remove();
    if (error instanceof ViewerError) throw error;
    throw new ViewerError('문서를 표시할 수 없습니다.');
  }
}
