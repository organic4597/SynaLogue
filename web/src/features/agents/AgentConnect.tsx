import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, Download, X } from 'lucide-react';
import { api } from '../../lib/api';
import { confirmDialog } from '../../lib/confirmDialog';
import { FolderPicker } from './FolderPicker';
import { connectionLabel, LIFETIMES, UNLIMITED_NOTE } from './connection';
import type { ServerAgent } from './ServerAgentsPanel';
import './agents.css';

const ADAPTER_PATH = '/agent/synalogue-mcp.mjs';
const SKILL_PATH = '/agent/synalogue-skill.md';
const NEW = 'new';
const STEPS = ['에이전트 선택', '연결 방법', '실행', '연결 확인'];

const CLIENTS = [
  { id: 'opencode', label: 'OpenCode' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'print', label: '기타 (설정 출력)' },
] as const;
type ClientId = (typeof CLIENTS)[number]['id'];

const ALL_SCOPES = [
  { id: 'notes:write', label: '지정 문서 편집·제안' },
  { id: 'chat:read', label: '채널 읽기' },
  { id: 'chat:write', label: '메시지 작성' },
  { id: 'handoff', label: '1:1 작업 인계' },
  { id: 'files:read', label: '파일 목록·읽기' },
  { id: 'files:write', label: '.md 파일 올리기' },
];

const ROLE_PRESETS: Array<{
  label: string;
  name: string;
  slug: string;
  role: string;
  wake: ServerAgent['wake_policy'];
  scopes: string[];
}> = [
  {
    label: '개발자',
    name: '개발 코더',
    slug: 'dev_coder',
    role: 'developer',
    wake: 'handoff_only',
    scopes: ['chat:read', 'chat:write', 'handoff', 'notes:write'],
  },
  {
    label: '코드 리뷰어',
    name: '코드 리뷰어',
    slug: 'code_reviewer',
    role: 'reviewer',
    wake: 'trusted_agents',
    scopes: ['chat:read', 'chat:write', 'handoff'],
  },
  {
    label: '문서 작성자',
    name: '문서 도우미',
    slug: 'doc_writer',
    role: 'writer',
    wake: 'handoff_only',
    scopes: ['chat:read', 'chat:write', 'notes:write'],
  },
  {
    label: 'QA · 검증',
    name: 'QA 테스터',
    slug: 'qa_tester',
    role: 'qa',
    wake: 'trusted_agents',
    scopes: ['chat:read', 'chat:write', 'handoff'],
  },
];

async function sha256(path: string): Promise<string> {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(path);
  const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function connectCommand(
  client: ClientId,
  name: string,
  agentId: string,
  hashes: { adapter: string; skill: string },
): string {
  const origin = window.location.origin;
  const proto = window.location.protocol === 'https:' ? '=https' : '=http';
  const skill = client === 'print' ? '' : ` --skill-sha256 ${hashes.skill}`;
  return (
    `d="$HOME/.local/share/synalogue-mcp"; mkdir -p "$d"` +
    ` && curl -fsS --proto '${proto}' -o "$d/new.mjs" '${origin}${ADAPTER_PATH}'` +
    ` && echo "${hashes.adapter}  $d/new.mjs" | $(command -v sha256sum || echo shasum -a 256) -c -` +
    ` && mv "$d/new.mjs" "$d/index.mjs"` +
    ` && node "$d/index.mjs" connect --url '${origin}' --client ${client} --name ${name} --agent ${agentId}${skill}`
  );
}

const METHODS = [
  {
    id: 'command',
    title: '연결 명령 (권장)',
    detail: '에이전트 컴퓨터의 터미널에서 실행합니다. 브라우저가 필요 없습니다.',
  },
  {
    id: 'oauth',
    title: '브라우저 로그인 승인',
    detail: '원격 MCP 주소를 등록하고 브라우저에서 승인합니다 (OAuth).',
  },
] as const;

function CopyButton({ text, label, primary }: { text: string; label: string; primary?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={primary ? 'primary agent-copy' : 'agent-copy'}
      disabled={!text}
      onClick={() => {
        navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
          })
          .catch(() => {});
      }}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {copied ? '복사됨' : label}
    </button>
  );
}

interface Props {
  serverId: string;
  /** The signed-in user's agents on this server. */
  agents: ServerAgent[];
  takenSlugs: string[];
  projects: Array<{ id: string; name: string }>;
  quotaMax: number;
  initialAgentId?: string;
  onChanged: () => void;
  onClose: () => void;
}

export function AgentConnectDialog({
  serverId,
  agents,
  takenSlugs,
  projects,
  quotaMax,
  initialAgentId,
  onChanged,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState(0);
  const [agentId, setAgentId] = useState(initialAgentId ?? agents[0]?.id ?? NEW);
  const [method, setMethod] = useState<'command' | 'oauth'>('command');
  const [client, setClient] = useState<ClientId>('opencode');
  const [lifetime, setLifetime] = useState(30);
  const [code, setCode] = useState('');
  const [target, setTarget] = useState<{ id: string; slug: string } | null>(null);
  const [baseline, setBaseline] = useState<string | null>(null);
  const [current, setCurrent] = useState<ServerAgent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [hashes, setHashes] = useState<{ adapter: string; skill: string } | null>(null);
  const [hashFailed, setHashFailed] = useState(false);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [role, setRole] = useState('developer');
  const [originLabel, setOriginLabel] = useState('');
  const [wakePolicy, setWakePolicy] = useState<ServerAgent['wake_policy']>('handoff_only');
  const [scopes, setScopes] = useState<string[]>(['notes:write']);
  const [folders, setFolders] = useState<string[]>([]);
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [limitProjects, setLimitProjects] = useState(false);

  // Layout effect: close() must run while the dialog is still in the document to restore focus.
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    window.addEventListener('hashchange', onClose);
    return () => {
      window.removeEventListener('hashchange', onClose);
      node.close(); // returns focus to whatever opened the dialog
    };
    // The dialog lives exactly as long as it is mounted.
  }, []);

  useEffect(() => {
    Promise.all([sha256(ADAPTER_PATH), sha256(SKILL_PATH)])
      .then(([adapter, skill]) => setHashes({ adapter, skill }))
      .catch(() => setHashFailed(true));
  }, []);

  useEffect(() => {
    if (step > 0) heading.current?.focus();
  }, [step]);

  useEffect(() => {
    if (step !== 3 || !target) return;
    let live = true;
    const poll = () =>
      api<ServerAgent[]>(`/servers/${serverId}/agents`)
        .then((list) => {
          if (live) setCurrent(list.find((a) => a.id === target.id) ?? null);
        })
        .catch(() => {});
    void poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [step, target, serverId]);

  const selected = agents.find((a) => a.id === agentId);
  const creating = agentId === NEW;
  const quotaReached = agents.length >= quotaMax;
  const connected = !!current?.connection && current.connection.id !== baseline;
  // The server suffix keeps the same slug on two team servers as two connections.
  const commandName = target ? `synalogue-${target.slug}-${serverId.slice(-8)}` : '';
  const command = hashes && target ? connectCommand(client, commandName, target.id, hashes) : '';
  const mcpUrl = `${window.location.origin}/mcp`;

  function applyPreset(p: (typeof ROLE_PRESETS)[number]) {
    setName(p.name);
    const taken = new Set(takenSlugs);
    let candidate = p.slug;
    for (let i = 2; taken.has(candidate); i++) candidate = `${p.slug}_${i}`;
    setSlug(candidate);
    setRole(p.role);
    setWakePolicy(p.wake);
    setScopes(p.scopes);
  }

  async function prepare(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');
    if (method === 'command' && selected?.connection && !selected.connection.expired) {
      const ok = await confirmDialog({
        title: '다시 연결',
        message: `새 연결 코드를 받으면 @${selected.slug}의 지금 연결이 끊깁니다.`,
        confirmLabel: '끊고 코드 받기',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      let id = agentId;
      let agentSlug = selected?.slug ?? '';
      let issued = '';
      let previous = selected?.connection?.id ?? null;
      const choice = method === 'command' ? { connection_lifetime_days: lifetime } : {};
      if (creating) {
        const res = await api<{ agent: ServerAgent; enrollment_code: string }>(
          `/servers/${serverId}/agents`,
          'POST',
          {
            name: name.trim(),
            slug: slug.trim(),
            role: role.trim() || 'assistant',
            origin_label: originLabel.trim() || 'local',
            wake_policy: wakePolicy,
            scopes,
            allowed_folders: scopes.some((s) => s.startsWith('files:')) ? folders : [],
            allowed_project_ids: limitProjects ? selectedProjects : null,
            ...choice,
          },
        );
        id = res.agent.id;
        agentSlug = res.agent.slug;
        issued = res.enrollment_code;
        previous = null;
        setAgentId(id);
      } else if (method === 'command') {
        const res = await api<{ enrollment_code: string }>(
          `/servers/${serverId}/agents/${id}/rotate`,
          'POST',
          choice,
        );
        issued = res.enrollment_code;
        previous = null;
      }
      setCode(method === 'command' ? issued : '');
      setTarget({ id, slug: agentSlug });
      setBaseline(previous);
      setCurrent(null);
      setStep(2);
      onChanged();
      window.dispatchEvent(new Event('sync'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '연결을 준비하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  }

  const canChooseMethod =
    !creating ||
    (!!name.trim() && /^[a-z0-9][a-z0-9._-]{1,31}$/.test(slug) && scopes.length > 0 && !quotaReached);

  return (
    <dialog
      ref={dialog}
      className="creation-dialog agent-connect-dialog"
      aria-labelledby="agent-connect-title"
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation(); // do not close a dialog underneath
        onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header className="row agent-connect-head">
        <h2 id="agent-connect-title">에이전트 연결</h2>
        <button type="button" className="ghost" aria-label="에이전트 연결 닫기" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <ol className="agent-steps" aria-label="진행 단계">
        {STEPS.map((label, i) => (
          <li
            key={label}
            aria-current={i === step ? 'step' : undefined}
            data-done={i < step || undefined}
          >
            {i + 1}. {label}
          </li>
        ))}
      </ol>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <h3 ref={heading} tabIndex={-1} className="agent-step-title">
        {STEPS[step]}
      </h3>

      {step === 0 && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (canChooseMethod) setStep(1);
          }}
        >
          <label>
            연결할 에이전트
            <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} (synalogue-{a.slug})
                </option>
              ))}
              <option value={NEW}>새 에이전트 등록</option>
            </select>
          </label>
          {selected && (
            <small className="muted">현재 연결: {connectionLabel(selected.connection).replace('연결 없음', '없음')}</small>
          )}
          {creating && (
            <>
              <small className="muted">
                내 등록 현황 {agents.length} / {quotaMax}
              </small>
              <div className="row agent-preset-bar" aria-label="역할 빠른 프리셋">
                <small className="muted">빠른 프리셋:</small>
                {ROLE_PRESETS.map((p) => (
                  <button
                    key={p.slug}
                    type="button"
                    className="agent-preset-chip"
                    onClick={() => applyPreset(p)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="agent-policy-grid">
                <label>
                  에이전트 이름
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="예: 백엔드 코더"
                  />
                </label>
                <label>
                  멘션 슬러그 (@)
                  <input
                    value={slug}
                    onChange={(e) =>
                      setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ''))
                    }
                    placeholder="예: backend_coder"
                  />
                </label>
                <label>
                  역할
                  <input value={role} onChange={(e) => setRole(e.target.value)} />
                </label>
                <label>
                  실행 호스트 라벨
                  <input
                    value={originLabel}
                    onChange={(e) => setOriginLabel(e.target.value)}
                    placeholder="server-101"
                  />
                </label>
              </div>
              <fieldset className="agent-scope-set">
                <legend>허용 권한 스코프</legend>
                <div className="row">
                  {ALL_SCOPES.map((sc) => (
                    <label key={sc.id} className="row agent-check-label">
                      <input
                        type="checkbox"
                        checked={scopes.includes(sc.id)}
                        onChange={() =>
                          setScopes((prev) =>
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
              </fieldset>
              {scopes.some((s) => s.startsWith('files:')) && (
                <FolderPicker value={folders} onChange={setFolders} />
              )}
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
              {projects.length > 0 && (
                <div className="stack">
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
                                prev.includes(p.id)
                                  ? prev.filter((x) => x !== p.id)
                                  : [...prev, p.id],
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
              {quotaReached && (
                <p className="danger">
                  한도 도달 ({agents.length}/{quotaMax})
                </p>
              )}
            </>
          )}
          <div className="row agent-connect-nav">
            <button type="submit" className="primary" disabled={!canChooseMethod}>
              다음
            </button>
          </div>
        </form>
      )}

      {step === 1 && (
        <form className="stack" onSubmit={(e) => void prepare(e)}>
          <fieldset className="agent-methods">
            <legend className="sr-only">연결 방법</legend>
            {METHODS.map((m) => (
              <label key={m.id} className="agent-method">
                <input
                  type="radio"
                  name="connect-method"
                  checked={method === m.id}
                  onChange={() => setMethod(m.id)}
                />
                <span>
                  <strong>{m.title}</strong>
                  <small>{m.detail}</small>
                </span>
              </label>
            ))}
          </fieldset>
          {method === 'command' ? (
            <>
              <div className="agent-policy-grid">
                <label>
                  클라이언트
                  <select value={client} onChange={(e) => setClient(e.target.value as ClientId)}>
                    {CLIENTS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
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
              </div>
              <small className="muted">
                {lifetime === 0
                  ? UNLIMITED_NOTE
                  : '연결한 날부터 셉니다. 사용해도 늘어나지 않으며, 끝나면 다시 연결해야 합니다.'}
              </small>
            </>
          ) : (
            <small className="muted">
              사용 기한(30일 기본)은 브라우저의 접근 승인 화면에서 선택합니다.
            </small>
          )}
          <div className="row agent-connect-nav">
            <button type="button" className="ghost" onClick={() => setStep(0)}>
              이전
            </button>
            <button type="submit" className="primary" disabled={busy}>
              {busy
                ? '준비 중…'
                : method === 'command'
                  ? '연결 코드 발급'
                  : creating
                    ? '에이전트 등록'
                    : '다음'}
            </button>
          </div>
        </form>
      )}

      {step === 2 && target && (
        <div className="stack">
          {method === 'command' ? (
            <>
              <ol className="agent-tasks">
                <li>
                  <p>
                    <strong>명령 복사</strong> 에이전트가 있는 컴퓨터(Linux·macOS, Node 20+)의
                    터미널에 붙여넣고 실행합니다.
                  </p>
                  {hashFailed ? (
                    <p role="alert" className="danger">
                      명령을 만들 수 없습니다. HTTPS 주소로 접속했는지 확인한 뒤 새로고침하세요.
                    </p>
                  ) : (
                    <>
                      <CopyButton primary text={command} label="연결 명령 복사" />
                      <details className="agent-fold">
                        <summary>명령 전체 보기</summary>
                        <pre className="agent-snippet" aria-label="연결 명령">
                          {command || '연결 명령을 준비하는 중…'}
                        </pre>
                      </details>
                    </>
                  )}
                </li>
                <li>
                  <p>
                    <strong>등록 코드 붙여넣기</strong> “등록 코드 붙여넣기”가 나오면 붙여넣고
                    Enter를 누릅니다.
                  </p>
                  <section className="stack" aria-label="일회용 에이전트 등록 코드">
                    <div className="agent-code-row">
                      <code>{code}</code>
                      <CopyButton text={code} label="코드 복사" />
                    </div>
                    <small className="muted">10분 동안 한 번만 쓸 수 있습니다.</small>
                  </section>
                </li>
                <li>
                  <p>
                    <strong>클라이언트 다시 시작</strong> 명령이 끝나면 에이전트 클라이언트를 다시
                    시작하고 연결을 확인합니다.
                  </p>
                </li>
              </ol>
              <small className="muted">
                코드는 명령 기록에 남지 않습니다. 내려받은 파일은 SHA-256이 맞을 때만 실행됩니다.
              </small>
            </>
          ) : (
            <>
              <ol className="agent-tasks">
                <li>
                  <p>
                    <strong>MCP 주소 등록</strong> 에이전트 클라이언트에 원격 MCP 서버로
                    추가합니다. client_id를 묻거나 동적 등록 오류가 나면 아무 식별자(예:{' '}
                    {commandName})를 적습니다.
                  </p>
                  <div className="agent-code-row">
                    <code>{mcpUrl}</code>
                    <CopyButton primary text={mcpUrl} label="MCP 주소 복사" />
                  </div>
                </li>
                <li>
                  <p>
                    <strong>브라우저에서 승인</strong> “외부 에이전트 MCP 접근 승인” 화면에서 @
                    {target.slug}와 사용 기한을 고르고 “접근 승인”을 누릅니다. 승인하면 지금 연결은
                    끊깁니다(에이전트당 연결 하나).
                  </p>
                </li>
              </ol>
              <small className="muted">브라우저를 열 수 없는 서버에는 연결 명령을 쓰세요.</small>
            </>
          )}
          <div className="row agent-connect-nav">
            <button type="button" className="ghost" onClick={() => setStep(1)}>
              이전
            </button>
            <button type="button" onClick={() => setStep(3)}>
              연결 확인
            </button>
          </div>
        </div>
      )}

      {step === 3 && target && (
        <div className="stack">
          <p role="status">
            {connected
              ? `@${target.slug} 연결됨 · ${connectionLabel(current!.connection)}`
              : '아직 연결되지 않았습니다. 연결을 기다리는 중…'}
          </p>
          {!connected && (
            <small className="muted">
              명령이 실패했거나 코드가 만료(10분)됐다면 이전 단계에서 새로 발급하세요.
            </small>
          )}
          <div className="row agent-connect-nav">
            <button type="button" className="ghost" onClick={() => setStep(2)}>
              이전
            </button>
            <button type="button" className="primary" onClick={onClose}>
              닫기
            </button>
          </div>
        </div>
      )}

      {(step === 0 || step === 2) && (
        <div className="agent-help">
        <details>
          <summary>만료와 연결 끊기</summary>
          <p>
            접근 토큰은 1시간마다 자동 갱신됩니다. 선택한 사용 기한이 지나면 다시 연결해야 합니다.
            갱신 토큰이 두 번 쓰이면 안전을 위해 에이전트가 회수됩니다.
          </p>
          <p>
            끊으려면 에이전트 목록에서 “회수”를 누릅니다. 에이전트 컴퓨터의 설정까지 지우려면{' '}
            <code>node ~/.local/share/synalogue-mcp/index.mjs remove --client opencode --name NAME</code>
            을 실행합니다.
          </p>
        </details>
        <details>
          <summary>MCP 주소와 내려받기</summary>
          <div className="agent-code-row">
            <code className="agent-mcp-url">{mcpUrl}</code>
          </div>
          <div className="row">
            <a className="agent-download" href={ADAPTER_PATH} download="synalogue-mcp.mjs">
              <Download size={14} aria-hidden="true" /> 연결 도구 내려받기
            </a>
            <a className="agent-download" href={SKILL_PATH} download="SKILL.md">
              <Download size={14} aria-hidden="true" /> 에이전트 스킬 내려받기
            </a>
          </div>
          <p className="muted">연결 도구 SHA-256: {hashes?.adapter ?? '계산 중…'}</p>
          <p className="muted">스킬 SHA-256: {hashes?.skill ?? '계산 중…'}</p>
        </details>
        <details>
          <summary>클라이언트별 안내</summary>
          <p>
            <strong>OpenCode</strong>: 연결 명령이 <code>~/.config/opencode/opencode.json(c)</code>의{' '}
            <code>mcp.servers</code>에 추가하고 스킬을 설치합니다. 기존 파일은 백업하고,
            JSONC의 주석과 서식은 그대로 둡니다.
          </p>
          <p>
            <strong>Antigravity</strong>: <code>~/.gemini/config/mcp_config.json</code>에 추가하고
            스킬을 설치합니다. <code>agy</code>의 <code>/mcp</code>로 확인합니다.
          </p>
          <p>
            <strong>Claude Code · Codex 등</strong>: “기타”를 고르면 설정 조각을 출력합니다. 스킬은
            내려받아 클라이언트의 스킬 폴더에 <code>synalogue/SKILL.md</code>로 두세요.
          </p>
        </details>
        </div>
      )}
    </dialog>
  );
}
