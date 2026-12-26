import { formatBytes } from './library';

export interface UploadItem {
  id: string;
  name: string;
  folder: string;
  size: number;
  status: 'queued' | 'uploading' | 'done' | 'error';
  progress: number;
  error?: string;
  isNote?: boolean;
}

export default function UploadPanel({
  items,
  onClear,
}: {
  items: UploadItem[];
  onClear: () => void;
}) {
  if (items.length === 0) return null;
  const active = items.some((item) => item.status === 'queued' || item.status === 'uploading');
  const doneCount = items.filter((item) => item.status === 'done').length;
  const errorCount = items.filter((item) => item.status === 'error').length;

  return (
    <section className="cat-upload-panel" aria-label="파일 업로드" role="region">
      <div className="cat-upload-head">
        <strong>파일 업로드</strong>
        <span className="muted">
          {active
            ? '업로드 중…'
            : `완료 ${doneCount}개${errorCount > 0 ? ` · 실패 ${errorCount}개` : ''}`}
        </span>
        {!active && (
          <button type="button" className="cat-toolbar-btn" onClick={onClear}>
            목록 지우기
          </button>
        )}
      </div>
      <ul className="cat-upload-list">
        {items.map((item) => (
          <li key={item.id} className={`cat-upload-item is-${item.status}`}>
            <span className="cat-upload-name">{item.name}</span>
            <span className="cat-upload-meta">
              {item.folder ? item.folder : '루트'} · {formatBytes(item.size)}
            </span>
            {item.status === 'queued' || item.status === 'uploading' ? (
              <div
                className="cat-upload-bar"
                role="progressbar"
                aria-label={`${item.name} 업로드 진행률`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={item.progress}
              >
                <span style={{ width: `${item.progress}%` }} />
              </div>
            ) : null}
            <span className="cat-upload-state">
              {item.status === 'queued' && '대기 중'}
              {item.status === 'uploading' && `업로드 중… ${item.progress}%`}
              {item.status === 'done' && (item.isNote ? '노트로 가져왔습니다.' : '업로드 완료')}
              {item.status === 'error' && (
                <span className="cat-upload-error" role="alert">
                  {item.error || '업로드하지 못했습니다.'}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
