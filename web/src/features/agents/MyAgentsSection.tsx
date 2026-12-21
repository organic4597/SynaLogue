import { useEffect, useState } from 'react';
import { Bot, ExternalLink } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { api } from '../../lib/api';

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

export function MyAgentsSection({ onNavigate }: { onNavigate?: () => void }) {
  const [data, setData] = useState<MyAgentsResp | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    api<MyAgentsResp>('/me/agents')
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData({ server_instance_id: null, agents: [] });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const list = data?.agents ?? [];

  return (
    <div className="my-agents-box">
      <div className="quota-meta">
        <span className="row" style={{ gap: 5 }}>
          <Bot size={13} aria-hidden="true" />
          <strong>내 연결 에이전트</strong>
        </span>
        <span className="row" style={{ gap: 8 }}>
          <span>{loading ? '…' : `${list.length}개`}</span>
          <a href="#에이전트" onClick={onNavigate} style={{ fontSize: '0.78rem' }}>
            등록 · 관리
          </a>
        </span>
      </div>
      {!loading && list.length === 0 ? (
        <small className="muted">
          연결된 에이전트가 없습니다. 서버 설정의 에이전트 탭에서 등록할 수 있습니다.
        </small>
      ) : (
        <ul className="my-agents-list">
          {list.slice(0, 6).map((ag) => (
            <li key={ag.id}>
              <a
                href={ag.server_path.startsWith('/') ? ag.server_path.slice(1) : ag.server_path}
                className="my-agent-link"
                onClick={onNavigate}
              >
                <span className="row" style={{ gap: 6, minWidth: 0 }}>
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
                  <span className="my-agent-name">
                    {ag.name} <small className="muted">@{ag.slug}</small>
                  </span>
                </span>
                <span className="row" style={{ gap: 4 }}>
                  {ag.pending_queue > 0 && (
                    <Badge variant="warning" label={String(ag.pending_queue)} />
                  )}
                  <small className="muted">{ag.server_name}</small>
                  <ExternalLink size={11} aria-hidden="true" />
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
