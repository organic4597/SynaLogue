import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Calendar, CheckSquare, ChevronDown, ChevronRight, ExternalLink, Folder, FolderPlus, Pencil, Plus, RefreshCw, Square, Trash2, X } from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { SkeletonList } from '../../app/Skeleton';

type ServerItem = { id: string; name: string; owner_id: string };
type TeamTask = { id: string; title: string; assignee_id: string | null; status: string; due?: string | null };
type AssignedTask = TeamTask & { server_id: string; server_name: string };
type FolderItem = { id: string; workspace_id: string; name: string; sort_key: number; collapsed: boolean; server_ids: string[] };
type PersonalTask = { id: string; title: string; done: boolean; due: string | null; sort_key: number };
type WorkspaceRes = { workspaces: { id: string; name: string; sort_key: number }[]; folders: FolderItem[]; tasks: PersonalTask[] };

export default function Workspace({ me }: { me: Me }) {
  const [wsName, setWsName] = useState('내 워크스페이스');
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [tasks, setTasks] = useState<PersonalTask[]>([]);
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [assigned, setAssigned] = useState<AssignedTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newFolder, setNewFolder] = useState('');
  const [editFolderId, setEditFolderId] = useState<string | null>(null);
  const [editFolderName, setEditFolderName] = useState('');
  const [pickServer, setPickServer] = useState<Record<string, string>>({});
  const [newTitle, setNewTitle] = useState('');
  const [newDue, setNewDue] = useState('');
  const [editTaskId, setEditTaskId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDue, setEditDue] = useState('');

  const serverMap = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ws, srvRaw] = await Promise.all([api<WorkspaceRes>('/workspace'), api<ServerItem[] | { servers: ServerItem[] }>('/servers')]);
      const srvList = Array.isArray(srvRaw) ? srvRaw : (srvRaw?.servers ?? []);
      setWsName(ws.workspaces[0]?.name ?? '내 워크스페이스');
      setFolders(ws.folders);
      setTasks(ws.tasks);
      setServers(srvList);
      const settled = await Promise.allSettled(
        srvList.map(async (s) => {
          const d = await api<{ tasks?: TeamTask[] }>(`/servers/${s.id}`);
          return (d.tasks ?? []).filter((t) => t.assignee_id === me.id).map((t) => ({ ...t, server_id: s.id, server_name: s.name }));
        }),
      );
      const teamTasks = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
      teamTasks.sort((a, b) => (a.due ?? '9999-99-99').localeCompare(b.due ?? '9999-99-99'));
      setAssigned(teamTasks);
    } catch (e) {
      setError(e instanceof Error ? e.message : '워크스페이스를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, [me.id]);

  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : '요청을 처리하지 못했습니다.'); } finally { setBusy(false); }
  };

  const addFolder = (e: FormEvent) => {
    e.preventDefault();
    if (!newFolder.trim()) return;
    void run(async () => {
      const f = await api<FolderItem>('/workspace/folders', 'POST', { name: newFolder.trim() });
      setFolders((prev) => [...prev, f]);
      setNewFolder('');
    });
  };

  const toggleCollapse = (f: FolderItem) => void run(async () => {
    const upd = await api<FolderItem>(`/workspace/folders/${f.id}`, 'PATCH', { collapsed: !f.collapsed });
    setFolders((prev) => prev.map((x) => (x.id === upd.id ? upd : x)));
  });

  const saveFolderName = (id: string) => {
    if (!editFolderName.trim()) return;
    void run(async () => {
      const upd = await api<FolderItem>(`/workspace/folders/${id}`, 'PATCH', { name: editFolderName.trim() });
      setFolders((prev) => prev.map((x) => (x.id === upd.id ? upd : x)));
      setEditFolderId(null);
    });
  };

  const moveFolder = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= folders.length) return;
    const next = [...folders];
    [next[idx], next[target]] = [next[target], next[idx]];
    void run(async () => {
      const res = await api<{ folders: FolderItem[] }>('/workspace/folders/reorder', 'PUT', { folder_ids: next.map((f) => f.id) });
      setFolders(res.folders);
    });
  };

  const removeFolder = (id: string) => void run(async () => {
    await api(`/workspace/folders/${id}`, 'DELETE');
    setFolders((prev) => prev.filter((f) => f.id !== id));
  });

  const assignServer = (folderId: string) => {
    const sid = pickServer[folderId];
    if (!sid) return;
    void run(async () => {
      const upd = await api<FolderItem>(`/workspace/folders/${folderId}/servers`, 'POST', { server_id: sid });
      setFolders((prev) => prev.map((f) => (f.id === upd.id ? upd : f)));
      setPickServer((prev) => ({ ...prev, [folderId]: '' }));
    });
  };

  const unassignServer = (folderId: string, sid: string) => void run(async () => {
    const upd = await api<FolderItem>(`/workspace/folders/${folderId}/servers/${sid}`, 'DELETE');
    setFolders((prev) => prev.map((f) => (f.id === upd.id ? upd : f)));
  });

  const addTask = (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    void run(async () => {
      const t = await api<PersonalTask>('/workspace/tasks', 'POST', { title: newTitle.trim(), due: newDue || undefined });
      setTasks((prev) => [t, ...prev]);
      setNewTitle('');
      setNewDue('');
    });
  };

  const toggleTask = (t: PersonalTask) => void run(async () => {
    const upd = await api<PersonalTask>(`/workspace/tasks/${t.id}`, 'PATCH', { done: !t.done });
    setTasks((prev) => prev.map((x) => (x.id === upd.id ? upd : x)));
  });

  const saveTask = (id: string) => {
    if (!editTitle.trim()) return;
    void run(async () => {
      const upd = await api<PersonalTask>(`/workspace/tasks/${id}`, 'PATCH', { title: editTitle.trim(), due: editDue.trim() || null });
      setTasks((prev) => prev.map((x) => (x.id === upd.id ? upd : x)));
      setEditTaskId(null);
    });
  };

  const removeTask = (id: string) => void run(async () => {
    await api(`/workspace/tasks/${id}`, 'DELETE');
    setTasks((prev) => prev.filter((t) => t.id !== id));
  });

  return (
    <div className="split">
      <aside className="stack scroll panel" aria-label="개인 서버 폴더">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <strong>내 폴더</strong>
          <button type="button" onClick={() => void load()} disabled={loading || busy} aria-label="새로고침"><RefreshCw size={14} /></button>
        </div>
        <form className="row" onSubmit={addFolder}>
          <input value={newFolder} onChange={(e) => setNewFolder(e.target.value)} placeholder="새 폴더 이름" maxLength={80} aria-label="새 폴더 이름" style={{ flex: 1, minWidth: 0 }} />
          <button type="submit" className="primary" disabled={busy || !newFolder.trim()} aria-label="폴더 추가"><FolderPlus size={14} /></button>
        </form>
        {loading && <SkeletonList rows={2} avatar={false} label="폴더를 불러오는 중…" />}
        {!loading && folders.length === 0 && <p className="muted">폴더를 만들어 서버를 분류해 보세요.</p>}
        {folders.map((f, idx) => {
          const validIds = f.server_ids.filter((sid) => serverMap.has(sid));
          const available = servers.filter((s) => !validIds.includes(s.id));
          return (
            <div key={f.id} className="panel stack">
              <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                <button type="button" onClick={() => toggleCollapse(f)} aria-expanded={!f.collapsed} aria-label={`${f.name} 접기 또는 펼치기`} className="row" style={{ alignItems: 'center', flex: 1, minWidth: 0 }}>
                  {f.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <Folder size={14} />
                  {editFolderId === f.id ? null : <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name} ({validIds.length})</span>}
                </button>
                <div className="row">
                  <button type="button" onClick={() => moveFolder(idx, -1)} disabled={busy || idx === 0} aria-label="위로 이동"><ArrowUp size={12} /></button>
                  <button type="button" onClick={() => moveFolder(idx, 1)} disabled={busy || idx === folders.length - 1} aria-label="아래로 이동"><ArrowDown size={12} /></button>
                  <button type="button" onClick={() => { setEditFolderId(f.id); setEditFolderName(f.name); }} disabled={busy} aria-label="폴더 이름 수정"><Pencil size={12} /></button>
                  <button type="button" className="danger" onClick={() => removeFolder(f.id)} disabled={busy} aria-label="폴더 삭제"><Trash2 size={12} /></button>
                </div>
              </div>
              {editFolderId === f.id && (
                <div className="row">
                  <input value={editFolderName} onChange={(e) => setEditFolderName(e.target.value)} maxLength={80} aria-label="폴더 이름 편집" style={{ flex: 1, minWidth: 0 }} />
                  <button type="button" className="primary" onClick={() => saveFolderName(f.id)} disabled={busy}>저장</button>
                  <button type="button" onClick={() => setEditFolderId(null)} aria-label="취소"><X size={12} /></button>
                </div>
              )}
              {!f.collapsed && (
                <div className="stack">
                  {validIds.length === 0 ? <span className="muted">배정된 서버 없음</span> : validIds.map((sid) => {
                    const srv = serverMap.get(sid)!;
                    return (
                      <div key={sid} className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                        <a href={`#서버/${srv.id}`} className="row" style={{ alignItems: 'center' }}><ExternalLink size={12} />{srv.name}</a>
                        <button type="button" onClick={() => unassignServer(f.id, sid)} disabled={busy} aria-label={`${srv.name} 폴더에서 제외`}><X size={12} /></button>
                      </div>
                    );
                  })}
                  {available.length > 0 && (
                    <div className="row">
                      <select value={pickServer[f.id] ?? ''} onChange={(e) => setPickServer((p) => ({ ...p, [f.id]: e.target.value }))} aria-label={`${f.name}에 서버 배정`} style={{ flex: 1, minWidth: 0 }}>
                        <option value="">서버 배정...</option>
                        {available.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                      <button type="button" onClick={() => assignServer(f.id)} disabled={busy || !pickServer[f.id]} aria-label="서버 추가"><Plus size={12} /></button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </aside>
      <section className="stack scroll" aria-label="홈 워크스페이스">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <h2>{wsName} · {me.display_name}</h2>
          <span className="muted">폴더를 삭제해도 서버는 삭제되지 않습니다.</span>
        </div>
        {error && <div role="alert" className="panel danger">{error}</div>}
        <div className="panel stack">
          <h3>서버 바로가기 ({servers.length})</h3>
          {loading ? <SkeletonList rows={2} avatar={false} label="서버를 불러오는 중…" /> : servers.length === 0 ? <p className="muted">참여 중인 팀 서버가 없습니다.</p> : (
            <div className="row">
              {servers.map((s) => <a key={s.id} href={`#서버/${s.id}`} className="panel row" style={{ alignItems: 'center' }}><ExternalLink size={14} />{s.name}</a>)}
            </div>
          )}
        </div>
        <div className="panel stack">
          <h3>내 담당 팀 할 일 ({assigned.length})</h3>
          {loading ? <SkeletonList rows={2} avatar={false} label="팀 할 일을 불러오는 중…" /> : assigned.length === 0 ? <p className="muted">나에게 배정된 팀 할 일이 없습니다.</p> : assigned.map((t) => (
            <div key={`${t.server_id}-${t.id}`} className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <a href={`#서버/${t.server_id}`} className="row" style={{ alignItems: 'center' }}>
                <ExternalLink size={14} /><span>{t.title}</span><span className="muted">[{t.server_name} · {t.status}]</span>
              </a>
              {t.due && <span className="muted row" style={{ alignItems: 'center' }}><Calendar size={12} />{t.due}</span>}
            </div>
          ))}
        </div>
        <div className="panel stack">
          <h3>내 개인 할 일 ({tasks.filter((t) => !t.done).length}/{tasks.length})</h3>
          <form className="row" onSubmit={addTask}>
            <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="개인 할 일 입력..." maxLength={200} aria-label="개인 할 일 제목" style={{ flex: 2, minWidth: 160 }} />
            <input type="date" value={newDue} onChange={(e) => setNewDue(e.target.value)} aria-label="마감일" />
            <button type="submit" className="primary" disabled={busy || !newTitle.trim()}>추가</button>
          </form>
          {loading ? <SkeletonList rows={2} avatar={false} label="할 일을 불러오는 중…" /> : tasks.length === 0 ? <p className="muted">등록된 개인 할 일이 없습니다.</p> : tasks.map((t) => (
            <div key={t.id} className={`row panel${t.done ? ' muted' : ''}`} style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              {editTaskId === t.id ? (
                <div className="row" style={{ flex: 1 }}>
                  <input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} maxLength={200} aria-label="할 일 제목 수정" style={{ flex: 1 }} />
                  <input type="date" value={editDue} onChange={(e) => setEditDue(e.target.value)} aria-label="할 일 마감일 수정" />
                  <button type="button" className="primary" onClick={() => saveTask(t.id)} disabled={busy}>저장</button>
                  <button type="button" onClick={() => setEditTaskId(null)}>취소</button>
                </div>
              ) : (
                <>
                  <button type="button" onClick={() => toggleTask(t)} disabled={busy} className="row" style={{ alignItems: 'center', flex: 1, textDecoration: t.done ? 'line-through' : 'none' }}>
                    {t.done ? <CheckSquare size={16} /> : <Square size={16} />}<span>{t.title}</span>
                  </button>
                  <div className="row" style={{ alignItems: 'center' }}>
                    {t.due && <span className={!t.done && t.due < today ? 'danger' : 'muted'}>{t.due}</span>}
                    <button type="button" onClick={() => { setEditTaskId(t.id); setEditTitle(t.title); setEditDue(t.due ?? ''); }} disabled={busy} aria-label="할 일 수정"><Pencil size={13} /></button>
                    <button type="button" className="danger" onClick={() => removeTask(t.id)} disabled={busy} aria-label="할 일 삭제"><Trash2 size={13} /></button>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
