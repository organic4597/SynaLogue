import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Bot, ShieldCheck } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { api, type Me } from '../../lib/api';
import { LIFETIMES, UNLIMITED_NOTE } from './connection';
import './agents.css';

interface MyAgentEntry {
  id: string;
  server_id: string;
  server_name: string;
  server_path: string;
  name: string;
  slug: string;
  role: string;
  origin_label: string;
  scopes: string[];
}

function parseHashQuery(): URLSearchParams {
  const hash = location.hash || '';
  const idx = hash.indexOf('?');
  return new URLSearchParams(idx >= 0 ? hash.slice(idx + 1) : '');
}

export default function AgentOAuthConsent({ me }: { me: Me }) {
  const params = useMemo(() => parseHashQuery(), []);
  const clientId = params.get('client_id') ?? '';
  const redirectUri = params.get('redirect_uri') ?? '';
  const state = params.get('state') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  const codeChallengeMethod = params.get('code_challenge_method') || 'S256';
  const requestedScope = params.get('scope') ?? '';

  const [agents, setAgents] = useState<MyAgentEntry[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [lifetime, setLifetime] = useState(30);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [resultRedirect, setResultRedirect] = useState<string | null>(null);

  useEffect(() => {
    api<{ agents: MyAgentEntry[] }>('/me/agents')
      .then((res) => {
        const list = res.agents ?? [];
        setAgents(list);
        if (list.length > 0) setSelectedId(list[0].id);
      })
      .catch((e) =>
        setError(e instanceof Error ? e.message : '에이전트 목록을 불러오지 못했습니다.'),
      )
      .finally(() => setLoading(false));
  }, []);

  const requestedScopes = useMemo(
    () =>
      requestedScope
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    [requestedScope],
  );

  const missingParams = !clientId || !redirectUri || !codeChallenge;

  async function approve(e: FormEvent) {
    e.preventDefault();
    if (submitting || !selectedId || missingParams) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await api<{ redirect_to: string; code: string }>('/oauth/agent/authorize', 'POST', {
        agent_id: selectedId,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: codeChallengeMethod,
        state: state || undefined,
        scopes: requestedScopes.length > 0 ? requestedScopes : undefined,
        connection_lifetime_days: lifetime,
      });
      setResultRedirect(res.redirect_to);
      window.location.assign(res.redirect_to);
    } catch (err) {
      setError(err instanceof Error ? err.message : '승인 처리에 실패했습니다.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="oauth-consent-wrap" aria-labelledby="oauth-consent-title">
      <div className="panel stack oauth-consent-card">
        <header className="row" style={{ gap: 10 }}>
          <ShieldCheck size={22} aria-hidden="true" />
          <div className="stack" style={{ gap: 2 }}>
            <h2 id="oauth-consent-title">외부 에이전트 MCP 접근 승인</h2>
            <small className="muted">
              로그인된 계정: {me.display_name} (@{me.username})
            </small>
          </div>
        </header>

        {missingParams ? (
          <p role="alert" className="danger">
            OAuth 2.1 PKCE 요청 파라미터(client_id, redirect_uri, code_challenge)가 누락되었습니다.
          </p>
        ) : (
          <>
            <dl className="oauth-meta-list">
              <div>
                <dt>요청 클라이언트</dt>
                <dd><code>{clientId}</code></dd>
              </div>
              <div>
                <dt>리다이렉트 URI</dt>
                <dd><code>{redirectUri}</code></dd>
              </div>
              <div>
                <dt>보안 검증</dt>
                <dd><Badge variant="info" label={`PKCE ${codeChallengeMethod}`} /></dd>
              </div>
              {requestedScopes.length > 0 && (
                <div>
                  <dt>요청 스코프</dt>
                  <dd className="row">
                    {requestedScopes.map((sc) => (
                      <Badge key={sc} variant="neutral" label={sc} />
                    ))}
                  </dd>
                </div>
              )}
            </dl>

            {error && <p role="alert" className="danger">{error}</p>}

            {loading ? (
              <p className="muted">연결 가능한 에이전트를 불러오는 중…</p>
            ) : agents.length === 0 ? (
              <div className="stack">
                <p className="muted">
                  이 계정에 등록된 활성 에이전트가 없습니다. 먼저 팀 서버의 서버 설정 → 에이전트 탭의 “에이전트 연결”에서 에이전트를 등록해 주세요.
                </p>
                <a className="button" href="#서버">서버로 이동</a>
              </div>
            ) : (
              <form className="stack" onSubmit={(e) => void approve(e)}>
                <label>
                  권한을 부여할 내 에이전트 선택
                  <select
                    value={selectedId}
                    onChange={(e) => setSelectedId(e.target.value)}
                    required
                  >
                    {agents.map((ag) => (
                      <option key={ag.id} value={ag.id}>
                        {ag.name} (@{ag.slug}) — {ag.server_name} [{ag.role}]
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  사용 기한
                  <select value={lifetime} onChange={(e) => setLifetime(Number(e.target.value))}>
                    {LIFETIMES.map((l) => (
                      <option key={l.days} value={l.days}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </label>
                {lifetime === 0 && <p className="muted">{UNLIMITED_NOTE}</p>}

                <p className="muted" style={{ fontSize: '0.84rem' }}>
                  <Bot size={13} aria-hidden="true" /> 승인하면 이 에이전트의 기존 연결은 끊깁니다(에이전트당 연결 하나). 이 클라이언트는 해당 에이전트의 권한 범위와 내 현재 계정 권한의 교집합 안에서만 동작하며, 서버 설정에서 언제든 즉시 회수할 수 있습니다.
                </p>

                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <a href="#홈" className="button ghost">취소</a>
                  <button type="submit" className="primary" disabled={submitting || !selectedId}>
                    {submitting ? '승인 중…' : '접근 승인'}
                  </button>
                </div>
              </form>
            )}

            {resultRedirect && (
              <p role="status" className="muted">
                인증 코드를 발급했습니다. 자동으로 이동하지 않으면{' '}
                <a href={resultRedirect}>여기를 클릭</a>하세요.
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
