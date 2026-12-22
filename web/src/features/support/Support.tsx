import { ContextTray } from '../../app/InspectorContext';
import { SkeletonList } from '../../app/Skeleton';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Ban, Clock, Eye, FileText, RefreshCw, Search, Shield } from 'lucide-react';
import { api, type Me } from '../../lib/api';

type Note = { id: string; title: string; body: string; owner: boolean; trashed: boolean };
type Operator = { id: string; username: string; display_name: string };
type Grant = {
  id: string; note_id: string; note_title: string | null; note_trashed: boolean | null;
  requester_id: string; requester_username: string; requester_display_name: string;
  operator_id: string; operator_username: string; operator_display_name: string;
  reason: string; created_at: string; expires_at: string; revoked_at: string | null;
  status: 'active' | 'revoked' | 'expired'; role: 'requester' | 'operator';
};
type GrantedNoteView = {
  grant_id: string; expires_at: string; requester_username: string; requester_display_name: string;
  note: { id: string; title: string; body: string; version: number };
};

const STATUS_LABEL: Record<Grant['status'], string> = { active: '활성', revoked: '회수됨', expired: '만료됨' };
const fmtTime = (iso: string) => new Date(iso).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' });
const errMsg = (e: unknown) => (e instanceof Error ? e.message : '요청을 처리하지 못했습니다.');

export default function Support({ me }: { me: Me }) {
  const [tab, setTab] = useState<'operator' | 'requester'>(me.operator ? 'operator' : 'requester');
  const [grants, setGrants] = useState<Grant[]>([]);
  const [operators, setOperators] = useState<Operator[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [noteQuery, setNoteQuery] = useState('');
  const [noteId, setNoteId] = useState('');
  const [operatorUsername, setOperatorUsername] = useState('');
  const [ttlMinutes, setTtlMinutes] = useState('120');
  const [reason, setReason] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [noteView, setNoteView] = useState<GrantedNoteView | null>(null);
  const [loading, setLoading] = useState(false);
  const [notesLoading, setNotesLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadGrants = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ grants: Grant[] }>('/support/grants');
      setGrants(res.grants);
    } catch (e) { setError(errMsg(e)); } finally { setLoading(false); }
  }, []);

  const loadOperators = useCallback(async () => {
    try {
      const res = await api<{ operators: Operator[] }>('/support/operators');
      setOperators(res.operators);
      setOperatorUsername((prev) => prev || res.operators[0]?.username || '');
    } catch (e) { setError(errMsg(e)); }
  }, []);

  const loadNotes = useCallback(async (q: string) => {
    setNotesLoading(true);
    try {
      const list = await api<Note[]>(`/notes?q=${encodeURIComponent(q.trim())}`);
      const own = list.filter((n) => n.owner && !n.trashed);
      setNotes(own);
      setNoteId((prev) => (own.some((n) => n.id === prev) ? prev : own[0]?.id || ''));
    } catch (e) { setError(errMsg(e)); } finally { setNotesLoading(false); }
  }, []);

  useEffect(() => { void loadGrants(); void loadOperators(); }, [loadGrants, loadOperators]);
  useEffect(() => { if (tab === 'requester') void loadNotes(noteQuery); }, [tab, loadNotes, noteQuery]);

  const visibleGrants = grants.filter((g) => g.role === tab);
  const selected = visibleGrants.find((g) => g.id === selectedId) ?? null;

  useEffect(() => {
    if (!selected || selected.status !== 'active' || (noteView && noteView.grant_id !== selected.id)) {
      setNoteView(null);
    }
  }, [selected, noteView]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!noteId || !operatorUsername) { setError('노트와 운영자를 모두 선택해 주세요.'); return; }
    const ttl = Number.parseInt(ttlMinutes, 10);
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) {
      setError('유효 시간은 1분 이상 1440분(24시간) 이하로 입력해 주세요.');
      return;
    }
    setBusy(true); setError(null); setNotice(null);
    try {
      const created = await api<Grant>('/support/grants', 'POST', {
        note_id: noteId, operator_username: operatorUsername, reason: reason.trim(), ttl_minutes: ttl,
      });
      setReason('');
      setSelectedId(created.id);
      setNotice('지원 열람 권한을 부여했습니다.');
      await loadGrants();
    } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  }

  async function handleRevoke(id: string) {
    setBusy(true); setError(null); setNotice(null);
    try {
      await api<Grant>(`/support/grants/${id}/revoke`, 'POST');
      setNoteView(null);
      setNotice('지원 권한을 회수했습니다. 운영자의 열람이 즉시 차단됩니다.');
      await loadGrants();
    } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  }

  async function handleReadNote(grant: Grant) {
    if (grant.status !== 'active') { setNoteView(null); return; }
    setBusy(true); setError(null); setNotice(null);
    try {
      const data = await api<GrantedNoteView>(`/support/grants/${grant.id}/note`);
      setNoteView(data);
    } catch (e) {
      setNoteView(null);
      setError(errMsg(e));
      await loadGrants();
    } finally { setBusy(false); }
  }

  return (
    <div className="support-workspace">
      <ContextTray>
      <aside className="stack scroll" aria-label="지원 권한 목록">
        <div className="row">
          <Shield size={18} aria-hidden="true" />
          <strong>운영 지원 권한</strong>
          <button type="button" onClick={() => void loadGrants()} disabled={loading} aria-label="목록 새로고침">
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
        {me.operator && (
          <div className="row" role="tablist" aria-label="지원 화면 전환">
            <button type="button" role="tab" aria-selected={tab === 'operator'} className={tab === 'operator' ? 'primary' : ''} onClick={() => { setTab('operator'); setSelectedId(null); setNoteView(null); }}>수신함</button>
            <button type="button" role="tab" aria-selected={tab === 'requester'} className={tab === 'requester' ? 'primary' : ''} onClick={() => { setTab('requester'); setSelectedId(null); setNoteView(null); }}>내 요청</button>
          </div>
        )}
        {loading && <SkeletonList rows={4} label="권한 목록을 불러오는 중…" />}
        {!loading && visibleGrants.length === 0 && (
          <p className="muted">{tab === 'operator' ? '부여받은 지원 권한이 없습니다.' : '부여한 지원 권한이 없습니다.'}</p>
        )}
        {visibleGrants.map((g) => (
          <button key={g.id} type="button" className={`panel stack ${selectedId === g.id ? 'selected' : ''}`} onClick={() => { setSelectedId(g.id); setNoteView(null); setError(null); setNotice(null); }}>
            <div className="row">
              <strong>{tab === 'requester' ? (g.note_title || '제목 없음') : `${g.requester_display_name} (@${g.requester_username})`}</strong>
              <span className={g.status === 'active' ? '' : 'muted'}>{STATUS_LABEL[g.status]}</span>
            </div>
            <span className="muted">
              {tab === 'requester' ? `운영자: @${g.operator_username}` : `노트 ID: ${g.note_id.slice(0, 8)}`} · 만료 {fmtTime(g.expires_at)}
            </span>
          </button>
        ))}
      </aside>
      </ContextTray>

      <section key={tab} className="stack scroll syna-enter" aria-label="지원 권한 상세 및 작업">
        {error && <div role="alert" className="panel danger">{error}</div>}
        {notice && <div role="status" className="panel">{notice}</div>}

        {tab === 'requester' && (
          <form className="panel stack support-form syna-enter" onSubmit={handleCreate}>
            <h2>새 지원 열람 권한 부여</h2>
            <p className="muted">본인 소유의 개인 노트 1건에 대해 지정된 운영자만 현재 텍스트를 읽기 전용으로 열람할 수 있으며, 모든 열람이 감사 로그에 기록됩니다.</p>
            <div className="support-field">
              <label htmlFor="support-note-q" className="support-field-label">
                <Search size={14} aria-hidden="true" /> 내 노트 검색
              </label>
              <input id="support-note-q" type="search" value={noteQuery} onChange={(e) => setNoteQuery(e.target.value)} placeholder="제목 또는 내용 검색" />
            </div>
            <div className="support-field-grid">
              <div className="support-field">
                <label htmlFor="support-note-select" className="support-field-label">대상 개인 노트</label>
                <select id="support-note-select" value={noteId} onChange={(e) => setNoteId(e.target.value)} disabled={notesLoading || notes.length === 0} required>
                  {notes.length === 0
                    ? <option value="">{notesLoading ? '노트 불러오는 중...' : '부여 가능한 개인 노트가 없습니다'}</option>
                    : notes.map((n) => <option key={n.id} value={n.id}>{n.title || '(제목 없음)'}</option>)}
                </select>
              </div>
              <div className="support-field">
                <label htmlFor="support-op-select" className="support-field-label">지정 운영자</label>
                <select id="support-op-select" value={operatorUsername} onChange={(e) => setOperatorUsername(e.target.value)} disabled={operators.length === 0} required>
                  {operators.length === 0
                    ? <option value="">등록된 운영자가 없습니다</option>
                    : operators.map((op) => <option key={op.id} value={op.username}>{op.display_name} (@{op.username})</option>)}
                </select>
              </div>
            </div>
            <div className="support-field">
              <label htmlFor="support-ttl" className="support-field-label">
                <Clock size={14} aria-hidden="true" /> 유효 시간(분, 기본 120 / 최대 1440)
              </label>
              <input id="support-ttl" type="number" min={1} max={1440} value={ttlMinutes} onChange={(e) => setTtlMinutes(e.target.value)} required style={{ maxWidth: 220 }} />
            </div>
            <div className="support-field">
              <label htmlFor="support-reason" className="support-field-label">지원 사유 (선택, 최대 500자)</label>
              <input id="support-reason" type="text" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="예: 서식 오류 확인 요청" />
            </div>
            <div className="row" style={{ paddingTop: 4 }}>
              <button type="submit" className="primary" disabled={busy || !noteId || !operatorUsername}>
                {busy ? '처리 중...' : '지원 권한 부여'}
              </button>
            </div>
          </form>
        )}

        {selected ? (
          <div key={selected.id} className="panel stack syna-enter">
            <div className="row">
              <h3>{tab === 'requester' ? (selected.note_title || '(제목 없음)') : `${selected.requester_display_name} (@${selected.requester_username}) 요청`}</h3>
              <span className={selected.status === 'active' ? '' : 'muted'}>{STATUS_LABEL[selected.status]}</span>
            </div>
            <p className="muted">
              요청자: {selected.requester_display_name} (@{selected.requester_username}) · 운영자: {selected.operator_display_name} (@{selected.operator_username})
            </p>
            <p className="muted">
              생성: {fmtTime(selected.created_at)} · 만료: {fmtTime(selected.expires_at)}
              {selected.revoked_at ? ` · 회수: ${fmtTime(selected.revoked_at)}` : ''}
            </p>
            {selected.reason && <p>사유: {selected.reason}</p>}
            {selected.note_trashed && <p className="danger">해당 노트가 휴지통에 있어 운영자가 열람할 수 없습니다.</p>}

            {tab === 'requester' && selected.status === 'active' && (
              <div className="row">
                <button type="button" className="danger" disabled={busy} onClick={() => void handleRevoke(selected.id)}>
                  <Ban size={14} aria-hidden="true" /> 권한 즉시 회수
                </button>
              </div>
            )}

            {tab === 'operator' && (
              selected.status === 'active' ? (
                <div className="stack">
                  <div className="row">
                    <button type="button" className="primary" disabled={busy} onClick={() => void handleReadNote(selected)}>
                      <Eye size={14} aria-hidden="true" /> {busy ? '열람 중...' : '현재 노트 내용 열람 (감사 기록됨)'}
                    </button>
                  </div>
                  {noteView && noteView.grant_id === selected.id && (
                    <article className="panel stack" aria-label="지원 대상 노트 내용">
                      <div className="row">
                        <FileText size={16} aria-hidden="true" />
                        <strong>{noteView.note.title || '(제목 없음)'}</strong>
                        <span className="muted">v{noteView.note.version}</span>
                      </div>
                      <pre>{noteView.note.body}</pre>
                    </article>
                  )}
                </div>
              ) : (
                <p className="muted">회수되었거나 만료된 권한이므로 노트 내용을 열람할 수 없습니다.</p>
              )
            )}
          </div>
        ) : (
          tab === 'operator' && <div className="panel muted">왼쪽 목록에서 지원 권한을 선택하면 상세 정보와 열람 도구가 표시됩니다.</div>
        )}
      </section>
    </div>
  );
}
