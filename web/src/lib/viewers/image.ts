import { IMAGE_TYPES, ViewerError } from './shared';

export async function mountImage(root: HTMLElement, ext: string, name: string, data: Uint8Array): Promise<() => void> {
  const type = IMAGE_TYPES[ext];
  if (!type) throw new ViewerError('이 이미지는 미리 볼 수 없습니다.');
  const url = URL.createObjectURL(
    new Blob([data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer], { type: type.mime }),
  );
  const img = document.createElement('img');
  img.alt = name;
  img.src = url;
  img.style.maxWidth = '100%';
  img.style.height = 'auto';
  root.append(img);
  try {
    await img.decode();
  } catch {
    URL.revokeObjectURL(url);
    img.remove();
    throw new ViewerError('이미지를 표시할 수 없습니다.');
  }
  return () => URL.revokeObjectURL(url);
}
