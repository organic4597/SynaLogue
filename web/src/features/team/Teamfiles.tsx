
import { type ChangeEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  File as FileIcon,
  FolderOpen,
  Loader2,
  Paperclip,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { SkeletonList } from '../../app/Skeleton';
import { canPreview, previewFile } from '../../lib/filePreview';

export interface TeamfilesProps {
  sid: string;
  cid: string;
  mid?: string;
  me?: Me;
}

interface TeamFileItem {
  id: string;
  server_id: string;
  channel_id: string;
  message_id: string;
  uploader_id: string;
  uploader_username: string;
  uploader_display_name: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  can_delete: boolean;
}

interface FileCollectionResponse {
  files: TeamFileItem[];
  archived: boolean;
  can_upload?: boolean;
  server_quota_bytes: number;
  server_used_bytes: number;
  project_quota_bytes: number | null;
  project_used_bytes: number | null;
  max_file_bytes: number;
  max_files_per_message: number;
}

const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_FILES_PER_MESSAGE = 10;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ko-KR', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function extractFetchError(res: Response, fallback: string): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      return parsed.error || parsed.message || fallback;
    } catch {
      return text.slice(0, 200);
    }
  } catch {
    return fallback;
  }
}

export default function Teamfiles({ sid, cid, mid }: TeamfilesProps) {
  const isChannelMode = !mid;
  const panelId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState<FileCollectionResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadFiles = useCallback(async () => {
    if (!sid || !cid) return;
    setLoading(true);
    setError(null);
    try {
      const path = mid
        ? `/servers/${encodeURIComponent(sid)}/channels/${encodeURIComponent(cid)}/messages/${encodeURIComponent(mid)}/files`
        : `/servers/${encodeURIComponent(sid)}/channels/${encodeURIComponent(cid)}/files`;
      const res = await api<FileCollectionResponse>(path, 'GET');
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '파일 목록을 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, [sid, cid, mid]);

  useEffect(() => {
    setData(null);
    setError(null);
    setConfirmDeleteId(null);
    if (isChannelMode) {
      setExpanded(false);
    }
  }, [sid, cid, mid, isChannelMode]);

  useEffect(() => {
    if (!isChannelMode || expanded) {
      void loadFiles();
    }
  }, [isChannelMode, expanded, loadFiles]);

  const handleUploadChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (!mid || selected.length === 0) return;

    const maxFileBytes = data?.max_file_bytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxPerMsg = data?.max_files_per_message ?? DEFAULT_MAX_FILES_PER_MESSAGE;
    const currentCount = data?.files.length ?? 0;

    if (currentCount + selected.length > maxPerMsg) {
      setError(`메시지당 최대 ${maxPerMsg}개의 파일만 첨부할 수 있습니다.`);
      return;
    }

    for (const file of selected) {
      if (file.size === 0) {
        setError(`빈 파일(${file.name})은 업로드할 수 없습니다.`);
        return;
      }
      if (file.size > maxFileBytes) {
        setError(`${file.name}: 파일 크기는 ${formatBytes(maxFileBytes)}를 초과할 수 없습니다.`);
        return;
      }
    }

    setUploading(true);
    setError(null);
    try {
      const url = `/api/v1/servers/${encodeURIComponent(sid)}/channels/${encodeURIComponent(cid)}/messages/${encodeURIComponent(mid)}/files`;
      for (const file of selected) {
        const form = new FormData();
        form.append('file', file, file.name);
        const res = await fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-SynaLogue': '1' },
          body: form,
        });
        if (!res.ok) {
          throw new Error(await extractFetchError(res, '파일 업로드에 실패했습니다.'));
        }
      }
      await loadFiles();
    } catch (err) {
      setError(err instanceof Error ? err.message : '파일 업로드에 실패했습니다.');
      await loadFiles();
    } finally {
      setUploading(false);
    }
  };

  const fileUrl = (file: TeamFileItem) =>
    `/api/v1/servers/${encodeURIComponent(sid)}/channels/${encodeURIComponent(cid)}/files/${encodeURIComponent(file.id)}`;

  const handleDownload = async (file: TeamFileItem) => {
    setDownloadingId(file.id);
    setError(null);
    try {
      const url = fileUrl(file);
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { 'X-SynaLogue': '1' },
      });
      if (!res.ok) {
        throw new Error(await extractFetchError(res, '파일을 다운로드할 수 없습니다.'));
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = file.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '파일 다운로드에 실패했습니다.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDelete = async (fileId: string) => {
    setDeletingId(fileId);
    setError(null);
    try {
      await api(
        `/servers/${encodeURIComponent(sid)}/channels/${encodeURIComponent(cid)}/files/${encodeURIComponent(fileId)}`,
        'DELETE',
      );
      setConfirmDeleteId(null);
      await loadFiles();
    } catch (err) {
      setError(err instanceof Error ? err.message : '파일 삭제에 실패했습니다.');
    } finally {
      setDeletingId(null);
    }
  };

  const files = data?.files ?? [];
  const archived = data?.archived ?? false;
  const canUpload = Boolean(!isChannelMode && data?.can_upload && !archived);
  const maxPerMsg = data?.max_files_per_message ?? DEFAULT_MAX_FILES_PER_MESSAGE;

  const renderFileRow = (file: TeamFileItem) => {
    const isDownloading = downloadingId === file.id;
    const isDeleting = deletingId === file.id;
    const confirming = confirmDeleteId === file.id;

    return (
      <div
        key={file.id}
        className="row"
        style={{
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '8px',
          padding: '6px 8px',
          borderRadius: '6px',
          border: '1px solid var(--syna-border)',
        }}
      >
        <div className="row" style={{ alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
          <FileIcon size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontWeight: 500,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={file.filename}
            >
              {file.filename}
            </div>
            <div className="muted" style={{ fontSize: '0.8em' }}>
              {formatBytes(file.size_bytes)}
              {isChannelMode && file.uploader_display_name ? ` · ${file.uploader_display_name}` : ''}
              {file.created_at ? ` · ${formatDate(file.created_at)}` : ''}
            </div>
          </div>
        </div>

        <div className="row" style={{ gap: '6px', alignItems: 'center', flexShrink: 0 }}>
          {canPreview(file.content_type) && (
            <button
              type="button"
              className="file-preview-open"
              onClick={() =>
                previewFile({
                  url: fileUrl(file),
                  filename: file.filename,
                  contentType: file.content_type,
                  size: file.size_bytes,
                  onDownload: () => void handleDownload(file),
                })
              }
              aria-label={`${file.filename} 미리보기`}
              title="미리보기"
            >
              <Eye size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleDownload(file)}
            disabled={isDownloading}
            aria-label={`${file.filename} 다운로드`}
          >
            {isDownloading ? <Loader2 size={14} aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}{' '}
            다운로드
          </button>

          {file.can_delete && !confirming && (
            <button
              type="button"
              className="danger"
              onClick={() => setConfirmDeleteId(file.id)}
              disabled={isDeleting}
              aria-label={`${file.filename} 삭제`}
            >
              <Trash2 size={14} aria-hidden="true" /> 삭제
            </button>
          )}

          {file.can_delete && confirming && (
            <>
              <button
                type="button"
                className="danger"
                onClick={() => void handleDelete(file.id)}
                disabled={isDeleting}
              >
                {isDeleting ? '삭제 중...' : '삭제 확인'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteId(null)}
                disabled={isDeleting}
              >
                취소
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  if (isChannelMode) {
    return (
      <section className="panel stack" aria-label="채널 파일 모음">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            aria-controls={panelId}
            className="row"
            style={{ alignItems: 'center', gap: '6px' }}
          >
            {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
            <FolderOpen size={16} aria-hidden="true" />
            <span>채널 파일 모음</span>
            {data && <span className="muted">({files.length})</span>}
          </button>

          {expanded && (
            <div className="row" style={{ alignItems: 'center', gap: '8px' }}>
              {archived && <span className="muted">보관됨 · 읽기 전용</span>}
              <button
                type="button"
                onClick={() => void loadFiles()}
                disabled={loading}
                aria-label="파일 목록 새로고침"
              >
                <RefreshCw size={14} aria-hidden="true" /> 새로고침
              </button>
            </div>
          )}
        </div>

        {expanded && (
          <div id={panelId} className="stack" style={{ gap: '8px' }}>
            {data && (
              <div className="row muted" style={{ fontSize: '0.82em', gap: '12px' }}>
                <span>
                  서버 용량: {formatBytes(data.server_used_bytes)} / {formatBytes(data.server_quota_bytes)}
                </span>
                {data.project_quota_bytes !== null && data.project_used_bytes !== null && (
                  <span>
                    프로젝트 용량: {formatBytes(data.project_used_bytes)} / {formatBytes(data.project_quota_bytes)}
                  </span>
                )}
              </div>
            )}

            {error && (
              <div role="alert" className="danger" style={{ padding: '6px 8px', borderRadius: '6px' }}>
                {error}
              </div>
            )}

            {loading && !data ? (
              <SkeletonList rows={3} avatar={false} label="파일 목록을 불러오는 중…" />
            ) : files.length === 0 ? (
              <div className="muted">이 채널에 첨부된 파일이 없습니다.</div>
            ) : (
              <div className="scroll stack" style={{ maxHeight: '280px', gap: '6px' }}>
                {files.map(renderFileRow)}
              </div>
            )}
          </div>
        )}
      </section>
    );
  }

  if (!loading && !error && files.length === 0 && !canUpload) {
    return null;
  }

  const limit = `${files.length}/${maxPerMsg} · 파일당 최대 ${formatBytes(data?.max_file_bytes ?? DEFAULT_MAX_FILE_BYTES)}`;
  return (
    <div className="stack" style={{ gap: '6px', marginTop: '6px' }} aria-label="메시지 첨부 파일">
      {error && (
        <div role="alert" className="danger" style={{ padding: '6px 8px', borderRadius: '6px', fontSize: '0.85em' }}>
          {error}
        </div>
      )}

      {loading && !data && (
        <SkeletonList rows={2} avatar={false} label="첨부 파일을 불러오는 중…" />
      )}

      {files.length > 0 && <div className="stack" style={{ gap: '4px' }}>{files.map(renderFileRow)}</div>}

      {canUpload && (
        <div className="row" style={{ alignItems: 'center', gap: '8px' }}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={(e) => void handleUploadChange(e)}
            style={{ display: 'none' }}
            aria-label="첨부할 파일 선택"
          />
          <button
            type="button"
            className="attach-message"
            aria-label={uploading ? '업로드 중' : '파일 첨부'}
            aria-description={limit}
            title={`파일 첨부 · ${limit}`}
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading || files.length >= maxPerMsg}
          >
            {uploading ? <Loader2 size={16} aria-hidden="true" /> : <Paperclip size={16} aria-hidden="true" />}
          </button>
          {uploading && <span role="status">업로드 중…</span>}
        </div>
      )}

      {archived && files.length > 0 && (
        <div className="muted" style={{ fontSize: '0.8em' }}>
          보관된 프로젝트의 첨부 파일 (읽기 전용)
        </div>
      )}
    </div>
  );
}