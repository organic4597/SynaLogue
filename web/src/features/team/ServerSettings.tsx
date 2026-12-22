import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { api } from '../../lib/api';
import type { Server, ServerDetail } from './Team';
import { ServerAgentsPanel } from '../agents/ServerAgentsPanel';
import './ServerSettings.css';

const tabs = ['서버 정보', '멤버·초대', '프로젝트', '에이전트'];
const preferenceKey = (uid: string, sid: string) => `synalogue:default-channel:${uid}:${sid}`;

export function preferredChannel(uid: string, sid: string, detail: ServerDetail) {
  try {
    const saved = localStorage.getItem(preferenceKey(uid, sid));
    return detail.channels.find(c => c.id === saved)?.id;
  } catch {
    return undefined;
  }
}

interface Props {
  server: Server;
  uid: string;
  detail: ServerDetail;
  members: ReactNode;
  projects: ReactNode;
  feedback: ReactNode;
  onClose: () => void;
  onRename: (updated: Server) => void;
}

export default function ServerSettings({ server, uid, detail, members, projects, feedback, onClose, onRename }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState(0);
  const owner = uid === server.owner_id;
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [channel, setChannel] = useState(() => preferredChannel(uid, server.id, detail) ?? '');
  const name = (draft ?? server.name).trim();
  const tooLong = Array.from(name).length > 100;

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  async function rename(event: FormEvent) {
    event.preventDefault();
    if (!owner || saving || !name || tooLong || name === server.name) return;
    setSaving(true);
    setStatus('');
    setError('');
    try {
      const updated = await api<Server>(`/servers/${server.id}`, 'PATCH', { name });
      onRename(updated);
      setDraft(null);
      setStatus('서버 이름을 저장했습니다.');
    } catch (err) {
      setError(err instanceof Error ? err.message : '서버 이름을 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  }

  function saveChannel(id: string) {
    setStatus('');
    setError('');
    try {
      const key = preferenceKey(uid, server.id);
      if (id) localStorage.setItem(key, id);
      else localStorage.removeItem(key);
      setChannel(id);
      api('/me/preferences', 'PATCH', { default_channels: { [server.id]: id || null } }).catch(() => {});
      setStatus('기본 채널을 저장했습니다.');
    } catch {
      setError('기본 채널을 저장하지 못했습니다. 브라우저의 사이트 데이터 설정을 확인하세요.');
    }
  }

  return (
    <dialog ref={dialog} className="creation-dialog server-settings" aria-labelledby="server-settings-title"
      onCancel={e => { e.preventDefault(); dialog.current?.close(); onClose(); }}
      onKeyDown={e => e.stopPropagation()}>
      <header>
        <h2 id="server-settings-title">서버 설정</h2>
        <button type="button" className="ghost icon-btn" aria-label="서버 설정 닫기"
          onClick={() => { dialog.current?.close(); onClose(); }}><X size={18} aria-hidden="true" /></button>
      </header>
      <div role="tablist" aria-label="서버 설정 항목">
        {tabs.map((label, i) => (
          <button key={label} type="button" role="tab" id={`settings-tab-${i}`}
            aria-selected={tab === i} tabIndex={tab === i ? 0 : -1} aria-controls="settings-panel"
            onClick={() => setTab(i)} onKeyDown={e => {
              const next = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length,
                Home: 0, End: tabs.length - 1 }[e.key];
              if (next === undefined) return;
              e.preventDefault();
              setTab(next);
              document.getElementById(`settings-tab-${next}`)?.focus();
            }}>{label}</button>
        ))}
      </div>
      <div key={tab} role="tabpanel" tabIndex={0} id="settings-panel" className="syna-enter-fade" aria-labelledby={`settings-tab-${tab}`}>
        {tab === 0 ? <div className="stack">
          <form className="stack" onSubmit={rename}>
            <label>서버 이름
              <input required readOnly={!owner || saving} value={draft ?? server.name} aria-invalid={tooLong}
                onChange={e => { setDraft(e.target.value); setStatus(''); setError(''); }} />
            </label>
            {tooLong && <span role="alert">서버 이름은 100자까지 입력할 수 있습니다.</span>}
            <div className="row">
              <span>소유자: {detail.members.find(m => m.id === server.owner_id)?.display_name ?? '알 수 없음'}</span>
              {owner && <button className="primary" disabled={saving || !name || tooLong || name === server.name}>
                {saving ? '저장 중…' : '이름 저장'}
              </button>}
            </div>
          </form>
          {!owner && <p className="muted">서버 이름은 소유자만 변경할 수 있습니다.</p>}
          <hr />
          <label>기본 채널
            <select value={detail.channels.some(c => c.id === channel) ? channel : ''}
              onChange={e => saveChannel(e.target.value)} aria-describedby="channel-help">
              <option value="">첫 번째 채널</option>
              {detail.channels.map(c => <option key={c.id} value={c.id}>
                {detail.projects.find(p => p.id === c.project_id)?.name ?? '공통'} / #{c.name}
              </option>)}
            </select>
          </label>
          <p className="muted" id="channel-help">이 브라우저에서 내 계정으로 서버를 열 때 적용됩니다. 채널 링크는 해당 채널로 바로 연결됩니다.</p>
          {error && <p role="alert">{error}</p>}
          <p role="status">{status}</p>
        </div> : tab === 3 ? <ServerAgentsPanel serverId={server.id} uid={uid} isOwner={owner} projects={detail.projects} /> : <>{feedback}{tab === 1 ? members : projects}</>}
      </div>
    </dialog>
  );
}
