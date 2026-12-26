export const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;

/** 뷰어가 사용자에게 그대로 보여 줄 수 있는 짧은 한국어 오류. */
export class ViewerError extends Error {}

export function asciiIncludes(data: Uint8Array, needle: string): boolean {
  const n = needle.length;
  const first = needle.charCodeAt(0);
  outer: for (let i = 0; i <= data.length - n; i += 1) {
    if (data[i] !== first) continue;
    for (let j = 1; j < n; j += 1) if (data[i + j] !== needle.charCodeAt(j)) continue outer;
    return true;
  }
  return false;
}

export function bytesStartWith(data: Uint8Array, signature: number[]): boolean {
  if (data.length < signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) if (data[i] !== signature[i]) return false;
  return true;
}

export const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function isZip(data: Uint8Array): boolean {
  return bytesStartWith(data, [0x50, 0x4b, 0x03, 0x04]);
}

export type ImageType = { mime: string; signature: (data: Uint8Array) => boolean };

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const IMAGE_TYPES: Record<string, ImageType> = {
  png: { mime: 'image/png', signature: (d) => bytesStartWith(d, PNG) },
  jpg: { mime: 'image/jpeg', signature: (d) => bytesStartWith(d, [0xff, 0xd8, 0xff]) },
  jpeg: { mime: 'image/jpeg', signature: (d) => bytesStartWith(d, [0xff, 0xd8, 0xff]) },
  gif: {
    mime: 'image/gif',
    signature: (d) => asciiIncludes(d.subarray(0, 6), 'GIF87a') || asciiIncludes(d.subarray(0, 6), 'GIF89a'),
  },
  webp: {
    mime: 'image/webp',
    signature: (d) => asciiIncludes(d.subarray(0, 4), 'RIFF') && asciiIncludes(d.subarray(8, 12), 'WEBP'),
  },
};

export function makePager(root: HTMLElement, onStep: (delta: number) => void) {
  const nav = document.createElement('div');
  nav.className = 'row viewer-pager';
  const prev = document.createElement('button');
  prev.type = 'button';
  prev.textContent = '이전 쪽';
  const count = document.createElement('span');
  count.setAttribute('aria-live', 'polite');
  const next = document.createElement('button');
  next.type = 'button';
  next.textContent = '다음 쪽';
  prev.onclick = () => onStep(-1);
  next.onclick = () => onStep(1);
  nav.append(prev, count, next);
  return {
    nav,
    set(index: number, total: number) {
      count.textContent = `${index + 1} / ${total}`;
      prev.disabled = index <= 0;
      next.disabled = index + 1 >= total;
    },
  };
}
