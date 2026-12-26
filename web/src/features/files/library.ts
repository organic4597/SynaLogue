import { api } from '../../lib/api';

export interface LibraryFile {
  id: string;
  folder: string;
  name: string;
  size: number;
  content_type: string;
  created_at: string;
  updated_at: string;
  trashed: boolean;
}

export interface FileQuota {
  quota_bytes: number;
  used_bytes: number;
  remaining_bytes: number;
  max_file_bytes: number;
}

export interface FilesResponse {
  files: LibraryFile[];
  quota: FileQuota;
}

export const MAX_LIBRARY_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_VIEWER_BYTES = 20 * 1024 * 1024;
const NOTE_IMPORT_PATTERN = /\.(md|markdown|txt)$/i;
const ALLOWED_EXTENSIONS = new Set([
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'hwp',
  'hwpx',
  'docx',
  'xlsx',
  'pptx',
]);

export function normalizeFolder(folder: string): string {
  return folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function extensionOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
}

export function isNoteImportFile(name: string): boolean {
  return NOTE_IMPORT_PATTERN.test(name);
}

export function isAllowedLibraryFile(name: string): boolean {
  return ALLOWED_EXTENSIONS.has(extensionOf(name));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / 1024 ** exp;
  return `${exp === 0 ? Math.round(val) : val.toFixed(val >= 100 ? 0 : 1)} ${units[exp]}`;
}

export function validateUpload(file: File, quota: FileQuota | null): string | null {
  if (!file.name.trim()) return '파일 이름이 비어 있습니다.';
  const max = quota?.max_file_bytes ?? MAX_LIBRARY_FILE_BYTES;
  if (file.size > max) return `파일 크기는 최대 ${formatBytes(max)}까지 업로드할 수 있습니다.`;
  if (quota && file.size > quota.remaining_bytes) {
    return `남은 저장 용량(${formatBytes(Math.max(0, quota.remaining_bytes))})이 부족하여 업로드할 수 없습니다.`;
  }
  if (!isNoteImportFile(file.name) && !isAllowedLibraryFile(file.name)) {
    return '허용되지 않는 파일 형식입니다.';
  }
  return null;
}

export class LibraryUploadError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'LibraryUploadError';
    this.status = status;
  }
}

function isKorean(text: string): boolean {
  return /[\uAC00-\uD7A3]/.test(text);
}

function uploadErrorMessage(status: number, serverError: string | undefined, maxBytes: number): string {
  const msg = serverError?.trim() ?? '';
  if (
    status === 507 ||
    /quota|storage|space/i.test(msg) ||
    /용량|저장 공간/.test(msg)
  ) {
    return '남은 저장 용량이 부족하여 업로드할 수 없습니다.';
  }
  if (status === 409) return '같은 폴더에 같은 이름의 파일이 이미 있습니다.';
  if (status === 413) return `파일 크기는 최대 ${formatBytes(maxBytes)}까지 업로드할 수 있습니다.`;
  if (status === 400 || status === 415 || status === 422) {
    if (msg && isKorean(msg)) return msg;
    return '허용되지 않는 파일 형식이거나 파일 내용이 확장자와 일치하지 않습니다.';
  }
  if (msg && isKorean(msg)) return msg;
  return '파일을 업로드하지 못했습니다.';
}

export function fetchLibraryFiles(includeTrashed: boolean): Promise<FilesResponse> {
  return (async () => {
    const live = await api<FilesResponse>('/files?trashed=false');
    if (!includeTrashed) return { files: live.files, quota: live.quota };
    const trashed = await api<FilesResponse>('/files?trashed=true');
    return { files: [...live.files, ...trashed.files], quota: live.quota ?? trashed.quota };
  })();
}

export function uploadLibraryFile(
  file: File,
  folder: string,
  onProgress: (percent: number) => void,
  maxBytes = MAX_LIBRARY_FILE_BYTES,
): Promise<LibraryFile> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/v1/files');
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-SynaLogue', '1');
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || event.total <= 0) return;
      onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onload = () => {
      let data: { error?: unknown } | LibraryFile | null = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data) {
        onProgress(100);
        resolve(data as LibraryFile);
        return;
      }
      const serverError =
        data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
          ? data.error
          : undefined;
      reject(
        new LibraryUploadError(uploadErrorMessage(xhr.status, serverError, maxBytes), xhr.status),
      );
    };
    xhr.onerror = () => reject(new LibraryUploadError('네트워크 오류로 업로드하지 못했습니다.', 0));
    xhr.onabort = () => reject(new LibraryUploadError('업로드가 취소되었습니다.', 0));
    const form = new FormData();
    form.append('folder', normalizeFolder(folder));
    form.append('file', file, file.name);
    xhr.send(form);
  });
}

// 읽을 수 없는 바이트를 U+FFFD로 바꾸면 내용이 조용히 깨지므로, 해독에 실패하면 가져오지 않는다.
function decodeImportedBytes(bytes: Uint8Array): string {
  for (const encoding of ['utf-8', 'euc-kr']) {
    try {
      // ignoreBOM: 원본의 BOM과 줄바꿈을 그대로 보존한다.
      return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {}
  }
  throw new Error('글자 인코딩을 알 수 없어 가져오지 않았습니다. UTF-8로 저장한 뒤 다시 올려 주세요.');
}

/** .md/.txt는 파일이 아니라 기존 마크다운 가져오기와 같은 방식으로 노트를 만든다. */
export async function importNoteFromFile(file: File, folder: string): Promise<void> {
  const body = decodeImportedBytes(new Uint8Array(await file.arrayBuffer()));
  const stem = file.name.replace(/\.(md|markdown|txt)$/i, '').trim();
  const baseName = Array.from(stem || '가져온 문서').slice(0, 200).join('');
  const created = await api<{ id: string }>('/notes', 'POST', {
    title: baseName,
    body,
    approval_required: false,
  });
  const cleanFolder = normalizeFolder(folder);
  if (cleanFolder) {
    const fileBase =
      baseName
        .replace(/[\\/]/g, '_')
        .replace(/\.md$/i, '') || 'document';
    try {
      await api(`/catalog/notes/${encodeURIComponent(created.id)}/move`, 'POST', {
        vault_path: `${cleanFolder}/${fileBase}.md`,
      });
    } catch (error) {
      const reason = error instanceof Error ? ` (${error.message})` : '';
      throw new Error(`노트는 만들었지만 폴더로 옮기지 못해 루트에 있습니다.${reason}`);
    }
  }
}

export async function downloadLibraryFile(file: LibraryFile): Promise<void> {
  const res = await fetch(`/api/v1/files/${encodeURIComponent(file.id)}/content`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { 'X-SynaLogue': '1' },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const message =
      data && typeof data.error === 'string' && isKorean(data.error)
        ? data.error
        : '파일을 내려받지 못했습니다.';
    throw new Error(message);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = file.name || 'file';
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}
