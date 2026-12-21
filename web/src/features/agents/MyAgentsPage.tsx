import { useCallback, useEffect, useState } from 'react';
import { Bot, ExternalLink, RefreshCw } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { api, type Me } from '../../lib/api';
import { ServerAgentsPanel } from './ServerAgentsPanel';
import './agents.css';

interface ServerSummary {
  id: string;
  name: string;
  owner_id: string;
}

interface ServerDetailLite {
  projects: Array<{ id: string; name: string }>;
}

interface MyAgentEntry {
  id: string;
  server_id: string;
  server_name: string;
  server_path: string;
  name: string;
  slug: string;
  role: string;
  origin_label: string;
  status: 'online' | 'busy' | 'offline';
  pending_queue: number;
}

interface MyAgentsResp {
  server_instance_id: string | null;
  agents: MyAgentEntry[];
}

export default function MyAgentsPage({ me }: { me: Me }) {
  const [servers, setServers] = useState<ServerSummary[]>([]);
  const [selectedServerId, setSelectedServerId] = useState('');
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [myAgents, setMyAgents] = useState<MyAgentsResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [srvRaw, mine] = await Promise.all([
        api<ServerSummary[] | { servers: ServerSummary[] }>('/servers'),
        api<MyAgentsResp>('/me/agents'),
      ]);
      const srvList = Array.isArray(srvRaw) ? srvRaw : (srvRaw?.servers ?? []);
      setServers(srvList);
      setMyAgents(mine);
      setSelectedServerId((prev) =>
        prev && srvList.some((s) => s.id === prev) ? prev : (srvList[0]?.id ?? ''),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : '에이전트 목록을 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const onSync = () => void loadAll();
    window.addEventListener('sync', onSync);
    return () => window.removeEventListener('sync', onSync);
  }, [loadAll]);

  useEffect(() => {
    if (!selectedServerId) {
      setProjects([]);
      return;
    }
    api<ServerDetailLite>(`/servers/${selectedServerId}`)
      .then((d) => setProjects(d.projects ?? []))
      .catch(() => setProjects([]));
  }, [selectedServerId]);

  const selectedServer = servers.find((s) => s.id === selectedServerId) ?? null;
  const list = myAgents?.agents ?? [];

  return (
    <section className="stack my-agents-page" aria-labelledby="my-agents-page-title">
      <header className="row" style={{ justifyContent: 'space-between' }}>
        <div className="stack" style={{ gap: 2 }}>
          <h1 id="my-agents-page-title" className="row" style={{ gap: 8, margin: 0, fontSize: '1.25rem' }}>
            <Bot size={20} aria-hidden="true" /> 내 에이전트
          </h1>
          <small className="muted">
            참여 중인 모든 서버에서 본인 계정에 연결할 AI 에이전트를 등록하고 관리할 수 있습니다.
          </small>
        </div>
        <button type="button" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" /> 새로고침
        </button>
      </header>

      {error && <p role="alert" className="danger">{error}</p>}

      <section className="panel stack" aria-label="내 계정 연결 에이전트 요약">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>내 계정에 연결된 전체 에이전트 ({list.length})</strong>
          {myAgents?.server_instance_id && (
            <small className="muted" style={{ fontFamily: 'var(--mono)' }}>
              인스턴스 {myAgents.server_instance_id.slice(0, 8)}
            </small>
          )}
        </div>
        {loading && list.length === 0 ? (
          <p className="muted">불러오는 중…</p>
        ) : list.length === 0 ? (
          <p className="muted">
            아직 등록된 에이전트가 없습니다. 아래에서 참여 중인 서버를 선택해 새 에이전트를 등록해 보세요.
          </p>
        ) : (
          <div className="stack" style={{ gap: 6 }}>
            {list.map((ag) => (
              <div key={ag.id} className="handoff-row">
                <div className="row" style={{ gap: 8, minWidth: 0 }}>
                  <StatusDot
                    variant={
                      ag.status === 'online'
                        ? 'success'
                        : ag.status === 'busy'
                          ? 'warning'
                          : 'neutral'
                    }
                    label={
                      ag.status === 'online'
                        ? '온라인'
                        : ag.status === 'busy'
                          ? '작업 중'
                          : '오프라인'
                    }
                  />
                  <strong>{ag.name}</strong>
                  <code className="agent-slug">@{ag.slug}</code>
                  <Badge variant="neutral" label={ag.role} />
                  {ag.pending_queue > 0 && (
                    <Badge variant="warning" label={`대기 큐 ${ag.pending_queue}`} />
                  )}
                </div>
                <a
                  href={ag.server_path.startsWith('/') ? ag.server_path.slice(1) : ag.server_path}
                  className="row"
                  style={{ gap: 4, fontSize: '0.84rem' }}
                >
                  <span>{ag.server_name}</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel stack" aria-label="서버별 에이전트 등록 및 관리">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>서버별 에이전트 등록 · 관리</strong>
          {servers.length > 0 && (
            <label className="row" style={{ gap: 8 }}>
              <span className="muted" style={{ fontSize: '0.84rem' }}>대상 서버</span>
              <select
                value={selectedServerId}
                onChange={(e) => setSelectedServerId(e.target.value)}
                aria-label="에이전트를 등록할 서버 선택"
              >
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.owner_id === me.id ? ' (소유자)' : ' (멤버)'}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {servers.length === 0 ? (
          <p className="muted">
            참여 중인 팀 서버가 없습니다. 먼저 <a href="#서버">서버</a>에 참여하거나 새 서버를 만든 뒤 에이전트를 등록할 수 있습니다.
          </p>
        ) : (
          selectedServer && (
            <ServerAgentsPanel
              key={selectedServer.id}
              serverId={selectedServer.id}
              uid={me.id}
              isOwner={selectedServer.owner_id === me.id}
              projects={projects}
              mode="member"
            />
          )
        )}
      </section>
    </section>
  );
}
