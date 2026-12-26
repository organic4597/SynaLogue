import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { Download } from 'lucide-react';
import { mountViewer, viewerKind } from '../../lib/viewers';
import { formatBytes, MAX_VIEWER_BYTES, type LibraryFile } from './library';
import './files.css';

export default function FileViewerDialog({
  file,
  onClose,
  onDownload,
}: {
  file: LibraryFile;
  onClose: () => void;
  onDownload: (file: LibraryFile) => Promise<void>;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const kind = useMemo(() => viewerKind(file.name), [file.name]);
  const tooBig = file.size > MAX_VIEWER_BYTES;
  const viewable = Boolean(kind) && !tooBig;

  useEffect(() => {
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      returnFocusRef.current?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (!viewable) return;
    const container = mountRef.current;
    if (!container) return;
    let disposed = false;
    let dispose: (() => void) | null = null;
    const abort = new AbortController();
    setStatus('loading');
    setError(null);

    void (async () => {
      try {
        const res = await fetch(`/api/v1/files/${encodeURIComponent(file.id)}/content`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { 'X-SynaLogue': '1' },
          signal: abort.signal,
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
          const message =
            data && typeof data.error === 'string' && data.error.trim()
              ? data.error
              : '파일을 불러오지 못했습니다.';
          throw new Error(message);
        }
        const data = await res.arrayBuffer();
        if (disposed) return;
        container.replaceChildren();
        const disposeFn = await mountViewer(container, { name: file.name, data });
        if (disposed) {
          disposeFn();
          return;
        }
        dispose = disposeFn;
        setStatus('ready');
      } catch (err) {
        if (disposed || abort.signal.aborted) return;
        setError(err instanceof Error && err.message.trim() ? err.message : '파일을 표시하지 못했습니다.');
        setStatus('error');
      }
    })();

    return () => {
      disposed = true;
      abort.abort();
      try {
        dispose?.();
      } catch {}
    };
  }, [file, viewable]);

  const handleDownload = async () => {
    setDownloadError(null);
    try {
      await onDownload(file);
    } catch (err) {
      setDownloadError(
        err instanceof Error && err.message.trim() ? err.message : '파일을 내려받지 못했습니다.',
      );
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const onBackdropClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) onClose();
  };

  return (
    <div className="cat-modal-backdrop cat-viewer-backdrop" onClick={onBackdropClick}>
      <div
        className="cat-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cat-viewer-title"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="cat-viewer-head">
          <div>
            <h2 id="cat-viewer-title">{file.name}</h2>
            <p className="muted cat-viewer-meta">
              {formatBytes(file.size)} · {file.content_type || '파일'} · 보기 전용
            </p>
          </div>
        </div>

        {!viewable ? (
          <p className="cat-viewer-message" role="status">
            {tooBig
              ? '파일이 너무 커서 미리 볼 수 없습니다. 내려받아 확인하세요.'
              : '이 파일 형식은 미리 볼 수 없습니다. 내려받아 확인하세요.'}
          </p>
        ) : (
          <div className="cat-viewer-body">
            <div ref={mountRef} className="cat-viewer-mount" />
            {status === 'loading' && (
              <p className="cat-viewer-status" role="status">
                불러오는 중…
              </p>
            )}
            {status === 'error' && (
              <p className="cat-viewer-status" role="alert">
                {error} 내려받아 확인하세요.
              </p>
            )}
          </div>
        )}

        {downloadError && (
          <p className="cat-viewer-status" role="alert">
            {downloadError}
          </p>
        )}

        <div className="cat-viewer-actions">
          <button type="button" onClick={() => void handleDownload()}>
            <Download size={14} aria-hidden="true" /> 다운로드
          </button>
          <button ref={closeRef} type="button" className="primary" onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}
