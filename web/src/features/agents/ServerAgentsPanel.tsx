import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bot, KeyRound, Pencil, Plug, ShieldAlert, Trash2, X } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { api } from '../../lib/api';
import { AgentConnectDialog } from './AgentConnect';
import { connectionLabel, type AgentConnection } from './connection';
import './agents.css';

export interface AgentSettings {
  server_id: string;
  max_agents_per_user: number;
  rate_limit_per_min: number;
  max_consecutive_agent_turns: number;
  max_handoff_depth: number;
  kill_switch: boolean;
}

export interface ServerAgent {
  id: string;
  server_id: string;
  owner_user_id: string;
  owner_username?: string;
  owner_display_name?: string;
  name: string;
  slug: string;
  role: string;
  origin_label: string;
  wake_policy: 'manual' | 'handoff_only' | 'trusted_agents';
  scopes: string[];
  allowed_project_ids: string[] | null;
  allowed_note_ids: string[];
  /** Only for your own agents. */
  allowed_folders?: string[] | null;
  status: 'online' | 'busy' | 'offline';
  last_seen_at: string | null;
  pending_queue: number;
  created_at: string;
  /** Only for your own agents. */
  connection?: AgentConnection | null;
}

interface ProjectOpt {
  id: string;
  name: string;
}

const ALL_SCOPES: Array<{ id: string; label: string }> = [
  { id: 'chat:read', label: '채널 읽기' },
  { id: 'chat:write', label: '메시지 작성' },
  { id: 'handoff', label: '1:1 작업 인계' },
  { id: 'notes:write', label: '지정 문서 편집·제안' },
];

/** Every folder that holds one of my own notes, from their vault paths. */
function folderPaths(notes: Array<{ owner: boolean; vault_path?: string | null }>): string[] {
  const out = new Set<string>();
  for (const note of notes) {
    if (!note.owner || !note.vault_path) continue;
    const parts = note.vault_path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('/'));
  }
  return [...out].sort((a, b) => a.localeCompare(b, 'ko'));
}

const WAKE_LABELS: Record<ServerAgent['wake_policy'], string> = {
  manual: '수동 폴링',
  handoff_only: '1:1 인계 전용',
  trusted_agents: '신뢰 에이전트 포함',
};

function dotMeta(s: ServerAgent['status']): {
  variant: 'success' | 'warning' | 'neutral';
  label: string;
} {
  if (s === 'online') return { variant: 'success', label: '온라인' };
  if (s === 'busy') return { variant: 'warning', label: '작업 중' };
  return { variant: 'neutral', label: '오프라인' };
}

export function ServerAgentsPanel({
  serverId,
  uid,
  isOwner,
  projects,
  mode = 'settings',
}: {
  serverId: string;
  uid: string;
  isOwner: boolean;
  projects: ProjectOpt[];
  mode?: 'settings' | 'member';
}) {
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [agents, setAgents] = useState<ServerAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Settings draft
  const [maxPerUser, setMaxPerUser] = useState('3');
  const [ratePerMin, setRatePerMin] = useState('30');
  const [maxTurns, setMaxTurns] = useState('20');
  const [maxDepth, setMaxDepth] = useState('5');
  const [killSwitch, setKillSwitch] = useState(false);

  // Filter & inline edit
  const [listFilter, setListFilter] = useState<'all' | 'mine'>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState('');
  const [editOrigin, setEditOrigin] = useState('');
  const [editWake, setEditWake] = useState<ServerAgent['wake_policy']>('handoff_only');
  const [editScopes, setEditScopes] = useState<string[]>([]);
  const [editFolders, setEditFolders] = useState<string[]>([]);
  const [folders, setFolders] = useState<string[]>([]);

  // null: closed. An id preselects that agent in the dialog.
  const [connecting, setConnecting] = useState<{ agentId?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [cfg, list] = await Promise.all([
        api<AgentSettings>(`/servers/${serverId}/agent-settings`),
        api<ServerAgent[]>(`/servers/${serverId}/agents`),
      ]);
      setSettings(cfg);
      setMaxPerUser(String(cfg.max_agents_per_user));
      setRatePerMin(String(cfg.rate_limit_per_min));
      setMaxTurns(String(cfg.max_consecutive_agent_turns));
      setMaxDepth(String(cfg.max_handoff_depth));
      setKillSwitch(cfg.kill_switch);
      setAgents(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : '에이전트 정보를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, [serverId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function savePolicy(e: FormEvent) {
    e.preventDefault();
    if (!isOwner || savingSettings) return;
    setSavingSettings(true);
    setError('');
    setNotice('');
    try {
      const updated = await api<AgentSettings>(`/servers/${serverId}/agent-settings`, 'PATCH', {
        max_agents_per_user: Number(maxPerUser),
        rate_limit_per_min: Number(ratePerMin),
        max_consecutive_agent_turns: Number(maxTurns),
        max_handoff_depth: Number(maxDepth),
        kill_switch: killSwitch,
      });
      setSettings(updated);
      setNotice('에이전트 정책을 저장했습니다.');
    } catch (err) {
      setError(err instanceof Error ? err.message : '정책을 저장하지 못했습니다.');
    } finally {
      setSavingSettings(false);
    }
  }

  async function toggleKillSwitch(nextVal: boolean) {
    if (!isOwner || savingSettings) return;
    setSavingSettings(true);
    setError('');
    setNotice('');
    try {
      const updated = await api<AgentSettings>(`/servers/${serverId}/agent-settings`, 'PATCH', {
        kill_switch: nextVal,
      });
      setSettings(updated);
      setKillSwitch(updated.kill_switch);
      setNotice(
        updated.kill_switch
          ? 'Kill Switch를 켰습니다. 이 서버의 모든 에이전트 호출이 즉시 차단됩니다.'
          : 'Kill Switch를 해제했습니다.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kill Switch 변경에 실패했습니다.');
    } finally {
      setSavingSettings(false);
    }
  }

  async function revokeAll() {
    if (!isOwner || busyId) return;
    setBusyId('revoke-all');
    setError('');
    setNotice('');
    try {
      const res = await api<{ revoked_count: number }>(
        `/servers/${serverId}/agents/revoke-all`,
        'POST',
        {},
      );
      setNotice(`활성 에이전트 ${res.revoked_count}개의 토큰을 일괄 회수했습니다.`);
      await load();
      window.dispatchEvent(new Event('sync'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '일괄 회수에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  function startEdit(ag: ServerAgent) {
    setEditingId(ag.id);
    setEditName(ag.name);
    setEditRole(ag.role);
    setEditOrigin(ag.origin_label);
    setEditWake(ag.wake_policy);
    setEditScopes(ag.scopes);
    setEditFolders(ag.allowed_folders ?? []);
    setError('');
    api<Array<{ owner: boolean; vault_path?: string | null }>>('/notes?summary=1')
      .then((notes) => setFolders(folderPaths(notes)))
      .catch(() => setError('문서 폴더 목록을 불러오지 못했습니다.'));
  }

  async function saveEdit(e: FormEvent, ag: ServerAgent) {
    e.preventDefault();
    if (busyId || !editName.trim() || editScopes.length === 0) return;
    setBusyId(`edit-${ag.id}`);
    setError('');
    setNotice('');
    try {
      await api(`/servers/${serverId}/agents/${ag.id}`, 'PATCH', {
        name: editName.trim(),
        role: editRole.trim() || 'assistant',
        origin_label: editOrigin.trim() || 'local',
        wake_policy: editWake,
        scopes: editScopes,
        allowed_folders: editFolders,
      });
      setEditingId(null);
      setNotice(`@${ag.slug} 설정을 저장했습니다.`);
      await load();
      window.dispatchEvent(new Event('sync'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '에이전트 설정 수정에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  async function revokeAgent(ag: ServerAgent) {
    if (busyId) return;
    setBusyId(`revoke-${ag.id}`);
    setError('');
    setNotice('');
    try {
      await api(`/servers/${serverId}/agents/${ag.id}`, 'DELETE');
      setNotice(`@${ag.slug} 에이전트 연결을 회수했습니다.`);
      await load();
      window.dispatchEvent(new Event('sync'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '에이전트 회수에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  const myAgents = agents.filter((a) => a.owner_user_id === uid);
  const myActiveCount = myAgents.length;
  const quotaMax = settings?.max_agents_per_user ?? 3;
  const visibleAgents = listFilter === 'mine' ? myAgents : agents;

  if (loading && !settings) {
    return <p className="muted">에이전트 정보를 불러오는 중…</p>;
  }

  const agentsListSection = (
    <section className="stack agent-list-col" aria-label="등록된 서버 에이전트">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong>등록된 에이전트 ({visibleAgents.length})</strong>
        <div className="row" style={{ gap: 4 }}>
          <button
            type="button"
            className={listFilter === 'all' ? 'selected' : 'ghost'}
            onClick={() => setListFilter('all')}
          >
            전체 ({agents.length})
          </button>
          <button
            type="button"
            className={listFilter === 'mine' ? 'selected' : 'ghost'}
            onClick={() => setListFilter('mine')}
          >
            내 에이전트 ({myActiveCount})
          </button>
        </div>
      </div>

      {visibleAgents.length === 0 ? (
        <p className="muted">
          {listFilter === 'mine'
            ? '이 서버에 내가 등록한 에이전트가 아직 없습니다.'
            : '아직 등록된 에이전트가 없습니다.'}
        </p>
      ) : (
        visibleAgents.map((ag) => {
          const isMine = ag.owner_user_id === uid;
          const canManage = isOwner || isMine;
          const isEditing = editingId === ag.id;
          return (
            <article key={ag.id} className="panel stack agent-card">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div className="row">
                  <StatusDot variant={dotMeta(ag.status).variant} label={dotMeta(ag.status).label} />
                  <Bot size={15} aria-hidden="true" />
                  <strong>{ag.name}</strong>
                  <code className="agent-slug">@{ag.slug}</code>
                  <Badge variant="neutral" label={ag.role} />
                  {isMine && <Badge variant="info" label="내 에이전트" />}
                  {ag.pending_queue > 0 && (
                    <Badge variant="warning" label={`대기 큐 ${ag.pending_queue}`} />
                  )}
                </div>
                {canManage && !isEditing && (
                  <div className="row">
                    {isMine && (
                      <button type="button" onClick={() => startEdit(ag)}>
                        <Pencil size={13} aria-hidden="true" /> 편집
                      </button>
                    )}
                    {isMine && (
                      <button type="button" onClick={() => setConnecting({ agentId: ag.id })}>
                        <KeyRound size={13} aria-hidden="true" /> 다시 연결
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      onClick={() => void revokeAgent(ag)}
                      disabled={busyId === `revoke-${ag.id}`}
                    >
                      <Trash2 size={13} aria-hidden="true" /> 회수
                    </button>
                  </div>
                )}
              </div>

              {isEditing ? (
                <form className="stack handoff-form" onSubmit={(e) => void saveEdit(e, ag)}>
                  <div className="agent-policy-grid">
                    <label>
                      이름
                      <input
                        required
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                      />
                    </label>
                    <label>
                      역할
                      <input value={editRole} onChange={(e) => setEditRole(e.target.value)} />
                    </label>
                    <label>
                      호스트 라벨
                      <input value={editOrigin} onChange={(e) => setEditOrigin(e.target.value)} />
                    </label>
                    <label>
                      큐 정책
                      <select
                        value={editWake}
                        onChange={(e) =>
                          setEditWake(e.target.value as ServerAgent['wake_policy'])
                        }
                      >
                        <option value="handoff_only">1:1 인계 및 직접 멘션만</option>
                        <option value="trusted_agents">신뢰 에이전트 호출 포함</option>
                        <option value="manual">수동 폴링 전용</option>
                      </select>
                    </label>
                  </div>
                  <div className="row">
                    {ALL_SCOPES.map((sc) => (
                      <label key={sc.id} className="row agent-check-label">
                        <input
                          type="checkbox"
                          checked={editScopes.includes(sc.id)}
                          onChange={() =>
                            setEditScopes((prev) =>
                              prev.includes(sc.id)
                                ? prev.filter((x) => x !== sc.id)
                                : [...prev, sc.id],
                            )
                          }
                        />
                        <span>{sc.label}</span>
                      </label>
                    ))}
                  </div>
                  <fieldset className="agent-folders">
                    <legend>허용 문서 폴더</legend>
                    <small className="muted">
                      새 문서도 자동으로 포함됩니다. 일반 문서는 바로 만들고 고치며, 승인
                      필요·#locked·#policy·#secret 문서는 제안만 할 수 있습니다. 폴더 이름을 바꾸면
                      다시 지정해야 합니다.
                    </small>
                    {[...new Set([...folders, ...editFolders])].map((folder) => (
                      <label key={folder} className="row agent-check-label">
                        <input
                          type="checkbox"
                          checked={editFolders.includes(folder)}
                          onChange={() =>
                            setEditFolders((prev) =>
                              prev.includes(folder)
                                ? prev.filter((x) => x !== folder)
                                : [...prev, folder],
                            )
                          }
                        />
                        <span>{folder}</span>
                      </label>
                    ))}
                    {folders.length === 0 && editFolders.length === 0 && (
                      <small className="muted">문서함에 폴더가 아직 없습니다.</small>
                    )}
                  </fieldset>
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button type="button" className="ghost" onClick={() => setEditingId(null)}>
                      <X size={13} aria-hidden="true" /> 취소
                    </button>
                    <button
                      type="submit"
                      className="primary"
                      disabled={busyId === `edit-${ag.id}` || editScopes.length === 0}
                    >
                      저장
                    </button>
                  </div>
                </form>
              ) : (
                <small className="muted">
                  소유자: {ag.owner_display_name ?? '멤버'} · 호스트: {ag.origin_label || '미지정'}{' '}
                  · {WAKE_LABELS[ag.wake_policy]} · 스코프: {ag.scopes.join(', ')}
                  {isMine && ` · 연결: ${connectionLabel(ag.connection)}`}
                </small>
              )}
            </article>
          );
        })
      )}
    </section>
  );

  return (
    <div className="stack agent-settings-panel">
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}

      {settings?.kill_switch && (
        <div className="agent-kill-banner" role="alert">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>현재 Kill Switch가 활성화되어 이 서버의 모든 에이전트 호출이 차단 중입니다.</span>
        </div>
      )}

      <div className="row">
        <button type="button" className="primary" onClick={() => setConnecting({})}>
          <Plug size={14} aria-hidden="true" /> 에이전트 연결
        </button>
      </div>
      {connecting && (
        <AgentConnectDialog
          serverId={serverId}
          agents={myAgents}
          takenSlugs={agents.map((a) => a.slug)}
          projects={projects}
          quotaMax={quotaMax}
          initialAgentId={connecting.agentId}
          onChanged={() => void load()}
          onClose={() => {
            setConnecting(null);
            void load(); // the connection may have been made while the dialog was open
          }}
        />
      )}

      {/* Owner Policy Controls (full form in Server Settings; compact summary in member views) */}
      {mode === 'settings' ? (
        <section className="panel stack">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>서버 에이전트 정책</strong>
            <Badge
              variant={settings?.kill_switch ? 'error' : 'success'}
              label={settings?.kill_switch ? '긴급 중지됨' : `계정당 최대 ${quotaMax}개`}
            />
          </div>

          {isOwner ? (
            <form className="stack" onSubmit={(e) => void savePolicy(e)}>
              <div className="agent-policy-grid">
                <label>
                  계정당 최대 에이전트 수
                  <input
                    type="number"
                    min={0}
                    max={50}
                    value={maxPerUser}
                    onChange={(e) => setMaxPerUser(e.target.value)}
                  />
                </label>
                <label>
                  분당 쓰기 한도
                  <input
                    type="number"
                    min={1}
                    max={600}
                    value={ratePerMin}
                    onChange={(e) => setRatePerMin(e.target.value)}
                  />
                </label>
                <label>
                  연속 에이전트 왕복 상한
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={maxTurns}
                    onChange={(e) => setMaxTurns(e.target.value)}
                  />
                </label>
                <label>
                  인계 체인 최대 깊이
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={maxDepth}
                    onChange={(e) => setMaxDepth(e.target.value)}
                  />
                </label>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <button type="submit" className="primary" disabled={savingSettings}>
                  {savingSettings ? '저장 중…' : '정책 저장'}
                </button>
                <div className="row">
                  <button
                    type="button"
                    onClick={() => void toggleKillSwitch(!killSwitch)}
                    disabled={savingSettings}
                  >
                    <ShieldAlert size={14} aria-hidden="true" />
                    {killSwitch ? 'Kill Switch 해제' : 'Kill Switch 켜기'}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => void revokeAll()}
                    disabled={busyId === 'revoke-all' || agents.length === 0}
                  >
                    전체 토큰 회수
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <p className="muted" style={{ fontSize: '0.86rem' }}>
              계정당 최대 {quotaMax}개 · 분당 쓰기 {settings?.rate_limit_per_min ?? 30}회 · 연속 턴
              상한 {settings?.max_consecutive_agent_turns ?? 20}회 (서버 소유자만 변경 가능)
            </p>
          )}
        </section>
      ) : (
        <div className="row agent-member-summary">
          <span className="muted">
            계정당 최대 {quotaMax}개 · 분당 쓰기{' '}
            {settings?.rate_limit_per_min ?? 30}회
          </span>
          <div className="row" style={{ gap: 6 }}>
            <Badge
              variant={settings?.kill_switch ? 'error' : 'success'}
              label={settings?.kill_switch ? '긴급 중지됨' : `내 등록 ${myActiveCount} / ${quotaMax}`}
            />
          </div>
        </div>
      )}

      {agentsListSection}
    </div>
  );
}
