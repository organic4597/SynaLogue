import { useEffect, useState } from 'react';
import { api } from '../../lib/api';

/** Existing 문서함 folders the owner lets an agent read and write. */
export function FolderPicker({
  value,
  onChange,
}: {
  value: string[];
  onChange: (folders: string[]) => void;
}) {
  const [folders, setFolders] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    api<{ folders: string[] }>('/me/library-folders')
      .then((res) => setFolders(res.folders))
      .catch(() => setFailed(true));
  }, []);

  return (
    <fieldset className="agent-scope-set">
      <legend>에이전트가 작업할 문서함 폴더</legend>
      <small className="muted">
        고른 폴더와 그 하위 폴더의 문서만 읽고 쓸 수 있습니다. 고르지 않으면 문서를 만들 수 없습니다.
      </small>
      {failed && <p role="alert" className="danger">폴더 목록을 불러오지 못했습니다.</p>}
      {folders?.length === 0 && (
        <p className="muted">문서함에 폴더가 없습니다. 문서를 폴더에 넣은 뒤 선택하세요.</p>
      )}
      <div className="row">
        {folders?.map((folder) => (
          <label key={folder} className="row agent-check-label">
            <input
              type="checkbox"
              checked={value.includes(folder)}
              onChange={() =>
                onChange(
                  value.includes(folder) ? value.filter((f) => f !== folder) : [...value, folder],
                )
              }
            />
            <span>{folder}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
