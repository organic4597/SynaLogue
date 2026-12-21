import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bot, Check, Copy, KeyRound, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { api } from '../../lib/api';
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
  status: 'online' | 'busy' | 'offline';
  last_seen_at: string | null;
  pending_queue: number;
  created_at: string;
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

const WAKE_LABELS: Record<ServerAgent['wake_policy'], string> = {
  manual: '수동 폴링',
  handoff_only: '1:1 인계 전용',
  trusted_agents: '신뢰 에이전트 포함',
};

function dotMeta(s: ServerAgent['status']): { variant: 'success' | 'warning' | 'neutral'; label: string } {
  if (s === 'online') return { variant: 'success', label: '온라인' };
  if (s === 'busy') return { variant: 'warning', label: '작업 중' };
  return { variant: 'neutral', label: '오프라인' };
}

export function ServerAgentsPanel({
  serverId,
  uid,
  isOwner,
  projects,
}: {
  serverId: string;
  uid: string;
  isOwner: boolean;
  projects: ProjectOpt[];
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

  // Create form
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [role, setRole] = useState('developer');
  const [originLabel, setOriginLabel] = useState('');
  const [wakePolicy, setWakePolicy] = useState<ServerAgent['wake_policy']>('handoff_only');
  const [scopes, setScopes] = useState<string[]>(['chat:read', 'chat:write', 'handoff']);
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [limitProjects, setLimitProjects] = useState(false);

  // Issued one-time enrollment secret modal/banner
  const [issuedSecret, setIssuedSecret] = useState<{
    agentName: string;
    slug: string;
    code: string;
    expiresIn: number;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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

  async function createAgent(e: FormEvent) {
    e.preventDefault();
    if (busyId || !name.trim() || !slug.trim()) return;
    setBusyId('create');
    setError('');
    setNotice('');
    try {
      const res = await api<{
        agent: ServerAgent;
        enrollment_code: string;
        expires_in_seconds: number;
      }>(`/servers/${serverId}/agents`, 'POST', {
        name: name.trim(),
        slug: slug.trim().toLowerCase(),
        role: role.trim() || 'assistant',
        origin_label: originLabel.trim() || 'local',
        wake_policy: wakePolicy,
        scopes,
        allowed_project_ids: limitProjects ? selectedProjects : null,
      });
      setIssuedSecret({
        agentName: res.agent.name,
        slug: res.agent.slug,
        code: res.enrollment_code,
        expiresIn: res.expires_in_seconds,
      });
      setName('');
      setSlug('');
      setOriginLabel('');
      setNotice(`에이전트 @${res.agent.slug}을 등록했습니다. 일회용 등록 코드를 안전한 곳에 복사하세요.`);
      await load();
      window.dispatchEvent(new Event('sync'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '에이전트 등록에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  async function rotateCode(ag: ServerAgent) {
    if (busyId) return;
    setBusyId(`rotate-${ag.id}`);
    setError('');
    setNotice('');
    try {
      const res = await api<{ enrollment_code: string; expires_in_seconds: number }>(
        `/servers/${serverId}/agents/${ag.id}/rotate`,
        'POST',
        {},
      );
      setIssuedSecret({
        agentName: ag.name,
        slug: ag.slug,
        code: res.enrollment_code,
        expiresIn: res.expires_in_seconds,
      });
      setNotice(`@${ag.slug}의 기존 토큰을 폐기하고 새 등록 코드를 발급했습니다.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '코드 재발급에 실패했습니다.');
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

  function toggleScope(id: string) {
    setScopes((prev) => (prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]));
  }

  function copyText(key: string, text: string) {
    navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    }).catch(() => {});
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const myActiveCount = agents.filter((a) => a.owner_user_id === uid).length;
  const quotaMax = settings?.max_agents_per_user ?? 3;

  if (loading) {
    return <p className="muted">에이전트 정보를 불러오는 중…</p>;
  }

  return (
    <div className="stack agent-settings-panel">
      {error && <p role="alert" className="danger">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {settings?.kill_switch && (
        <div className="agent-kill-banner" role="alert">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>현재 Kill Switch가 활성화되어 이 서버의 모든 에이전트 호출이 차단 중입니다.</span>
        </div>
      )}

      {issuedSecret && (
        <section className="panel stack agent-secret-box" aria-label="일회용 에이전트 등록 코드">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>
              <KeyRound size={14} aria-hidden="true" /> @{issuedSecret.slug} 일회용 등록 코드
            </strong>
            <small className="muted">유효 시간 {Math.round(issuedSecret.expiresIn / 60)}분 · 1회 사용</small>
          </div>
          <div className="agent-code-row">
            <code>{issuedSecret.code}</code>
            <button
              type="button"
              onClick={() => copyText('code', issuedSecret.code)}
            >
              {copiedKey === 'code' ? <Check size={14} /> : <Copy size={14} />}
              {copiedKey === 'code' ? '복사됨' : '코드 복사'}
            </button>
          </div>
          <details>
            <summary>외부/로컬 에이전트 연결 명령 예시 (도메인 변경 시 SYNALOGUE_URL만 변경)</summary>
            <pre className="agent-snippet">{`export SYNALOGUE_URL="${origin}"
curl -sS -X POST "$SYNALOGUE_URL/api/v1/agent-sessions/exchange" \\
  -H "Content-Type: application/json" \\
  -d '{"enrollment_code":"${issuedSecret.code}","origin_label":"my-host"}'
# MCP Endpoint: $SYNALOGUE_URL/mcp`}</pre>
          </details>
        </section>
      )}

      {/* Owner Policy Controls */}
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
            계정당 최대 {quotaMax}개 · 분당 쓰기 {settings?.rate_limit_per_min ?? 30}회 · 연속 턴 상한{' '}
            {settings?.max_consecutive_agent_turns ?? 20}회 (서버 소유자만 변경 가능)
          </p>
        )}
      </section>

      {/* Register Agent Form */}
      <section className="panel stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>새 에이전트 등록</strong>
          <small className="muted">내 등록 현황 {myActiveCount} / {quotaMax}</small>
        </div>
        <form className="stack" onSubmit={(e) => void createAgent(e)}>
          <div className="agent-policy-grid">
            <label>
              에이전트 이름
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="예: 백엔드 코더"
              />
            </label>
            <label>
              멘션 슬러그 (@)
              <input
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))}
                placeholder="예: backend_coder"
              />
            </label>
            <label>
              역할
              <input
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="developer / reviewer / qa"
              />
            </label>
            <label>
              실행 호스트 라벨
              <input
                value={originLabel}
                onChange={(e) => setOriginLabel(e.target.value)}
                placeholder="server-101 / external-vps"
              />
            </label>
          </div>

          <label>
            큐 수신 정책
            <select
              value={wakePolicy}
              onChange={(e) => setWakePolicy(e.target.value as ServerAgent['wake_policy'])}
            >
              <option value="handoff_only">1:1 인계 및 직접 멘션만</option>
              <option value="trusted_agents">신뢰 에이전트 호출 포함</option>
              <option value="manual">수동 폴링 전용</option>
            </select>
          </label>

          <fieldset className="agent-scope-set">
            <legend>허용 권한 스코프</legend>
            <div className="row">
              {ALL_SCOPES.map((sc) => (
                <label key={sc.id} className="row agent-check-label">
                  <input
                    type="checkbox"
                    checked={scopes.includes(sc.id)}
                    onChange={() => toggleScope(sc.id)}
                  />
                  <span>{sc.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          {projects.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={limitProjects}
                  onChange={(e) => setLimitProjects(e.target.checked)}
                />
                <span>특정 프로젝트로만 접근 제한</span>
              </label>
              {limitProjects && (
                <div className="row">
                  {projects.map((p) => (
                    <label key={p.id} className="row agent-check-label">
                      <input
                        type="checkbox"
                        checked={selectedProjects.includes(p.id)}
                        onChange={() =>
                          setSelectedProjects((prev) =>
                            prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id],
                          )
                        }
                      />
                      <span>{p.name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="row">
            <button
              type="submit"
              className="primary"
              disabled={busyId === 'create' || !name.trim() || !slug.trim() || scopes.length === 0}
            >
              <Plus size={14} aria-hidden="true" />
              {busyId === 'create' ? '등록 중…' : '에이전트 등록 및 코드 발급'}
            </button>
          </div>
        </form>
      </section>

      {/* Active Agents List */}
      <section className="stack" aria-label="등록된 서버 에이전트">
        <strong>등록된 에이전트 ({agents.length})</strong>
        {agents.length === 0 ? (
          <p className="muted">아직 등록된 에이전트가 없습니다.</p>
        ) : (
          agents.map((ag) => {
            const canManage = isOwner || ag.owner_user_id === uid;
            return (
              <article key={ag.id} className="panel stack agent-card">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div className="row">
                    <StatusDot variant={dotMeta(ag.status).variant} label={dotMeta(ag.status).label} />
                    <Bot size={15} aria-hidden="true" />
                    <strong>{ag.name}</strong>
                    <code className="agent-slug">@{ag.slug}</code>
                    <Badge variant="neutral" label={ag.role} />
                    {ag.pending_queue > 0 && (
                      <Badge variant="warning" label={`대기 큐 ${ag.pending_queue}`} />
                    )}
                  </div>
                  {canManage && (
                    <div className="row">
                      <button
                        type="button"
                        onClick={() => void rotateCode(ag)}
                        disabled={busyId === `rotate-${ag.id}`}
                      >
                        <KeyRound size={13} aria-hidden="true" /> 재발급
                      </button>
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
                <small className="muted">
                  소유자: {ag.owner_display_name ?? '멤버'} · 호스트: {ag.origin_label || '미지정'} ·{' '}
                  {WAKE_LABELS[ag.wake_policy]} · 스코프: {ag.scopes.join(', ')}
                </small>
              </article>
            );
          })
        )}
      </section>
    </div>
  );
}
