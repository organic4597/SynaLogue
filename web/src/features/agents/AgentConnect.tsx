import { useEffect, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';

const ADAPTER_PATH = '/agent/synalogue-mcp.mjs';
const SKILL_PATH = '/agent/synalogue-skill.md';

const CLIENTS = [
  { id: 'opencode', label: 'OpenCode' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'print', label: '기타 (설정 출력)' },
] as const;
type ClientId = (typeof CLIENTS)[number]['id'];

async function sha256(path: string): Promise<string> {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(path);
  const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hashes of exactly what this server serves now, pasted into the command. */
function useAssetHashes() {
  const [hashes, setHashes] = useState<{ adapter: string; skill: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    Promise.all([sha256(ADAPTER_PATH), sha256(SKILL_PATH)])
      .then(([adapter, skill]) => setHashes({ adapter, skill }))
      .catch(() => setFailed(true));
  }, []);
  return { hashes, failed };
}

function connectCommand(
  client: ClientId,
  name: string,
  hashes: { adapter: string; skill: string },
): string {
  const origin = window.location.origin;
  const proto = window.location.protocol === 'https:' ? '=https' : '=http';
  const skill = client === 'print' ? '' : ` --skill-sha256 ${hashes.skill}`;
  return (
    `d="$HOME/.local/share/synalogue-mcp"; mkdir -p "$d"` +
    ` && curl -fsS --proto '${proto}' -o "$d/new.mjs" '${origin}${ADAPTER_PATH}'` +
    ` && echo "${hashes.adapter}  $d/new.mjs" | sha256sum -c -` +
    ` && mv "$d/new.mjs" "$d/index.mjs"` +
    ` && node "$d/index.mjs" connect --url '${origin}' --client ${client} --name ${name}${skill}`
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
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

export function ConnectCommand({ slug }: { slug?: string }) {
  const [client, setClient] = useState<ClientId>('opencode');
  const { hashes, failed } = useAssetHashes();
  const name = slug ? `synalogue-${slug}` : 'synalogue';
  const command = hashes ? connectCommand(client, name, hashes) : '';
  return (
    <div className="stack agent-connect-command">
      <label className="row">
        클라이언트
        <select value={client} onChange={(e) => setClient(e.target.value as ClientId)}>
          {CLIENTS.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      {failed ? (
        <p role="alert" className="danger">
          명령을 만들 수 없습니다. HTTPS 주소로 접속했는지 확인한 뒤 새로고침하세요.
        </p>
      ) : (
        <pre className="agent-snippet" aria-label="연결 명령">
          {command || '연결 명령을 준비하는 중…'}
        </pre>
      )}
      <div className="row">
        <CopyButton text={command} label="연결 명령 복사" />
      </div>
      <small className="muted">
        에이전트가 있는 컴퓨터의 터미널(Linux·macOS, Node 20+)에서 실행하고, 물어보면 등록 코드를
        붙여넣으세요. 코드는 명령 기록에 남지 않습니다. 파일은 SHA-256이 맞을 때만 실행됩니다.
      </small>
    </div>
  );
}

export function AgentConnectGuide({ agents }: { agents: Array<{ slug: string; name: string }> }) {
  const [slug, setSlug] = useState('');
  const { hashes } = useAssetHashes();
  const selected = agents.some((a) => a.slug === slug) ? slug : (agents[0]?.slug ?? '');
  const mcpUrl = `${window.location.origin}/mcp`;
  return (
    <section className="panel stack agent-connect-guide" aria-label="에이전트 연결 방법">
      <strong>에이전트 연결 방법</strong>

      <div className="stack">
        <span>MCP 주소</span>
        <div className="agent-code-row">
          <code>{mcpUrl}</code>
          <CopyButton text={mcpUrl} label="MCP 주소 복사" />
        </div>
      </div>

      <div className="stack">
        <span>연결 명령 (권장)</span>
        {agents.length > 0 ? (
          <label className="row">
            연결할 에이전트
            <select value={selected} onChange={(e) => setSlug(e.target.value)}>
              {agents.map((a) => (
                <option key={a.slug} value={a.slug}>
                  {a.name} (synalogue-{a.slug})
                </option>
              ))}
            </select>
          </label>
        ) : (
          <small className="muted">
            먼저 에이전트를 등록하세요. 등록하면 1회용 등록 코드가 나옵니다.
          </small>
        )}
        <ConnectCommand key={selected} slug={selected || undefined} />
        <small className="muted">
          등록 코드는 10분 동안 한 번만 쓸 수 있습니다. 새 코드는 에이전트 목록의 “재발급”으로
          받습니다 (기존 연결은 끊깁니다). 회수되어 목록에서 사라진 에이전트는 새로 등록하세요.
        </small>
      </div>

      <div className="stack">
        <span>직접 내려받기</span>
        <div className="row">
          <a className="agent-download" href={ADAPTER_PATH} download="synalogue-mcp.mjs">
            <Download size={14} aria-hidden="true" /> 연결 도구 내려받기
          </a>
          <a className="agent-download" href={SKILL_PATH} download="SKILL.md">
            <Download size={14} aria-hidden="true" /> 에이전트 스킬 내려받기
          </a>
        </div>
        <small className="muted agent-hash">연결 도구 SHA-256: {hashes?.adapter ?? '계산 중…'}</small>
        <small className="muted agent-hash">스킬 SHA-256: {hashes?.skill ?? '계산 중…'}</small>
      </div>

      <details>
        <summary>OpenCode</summary>
        <p>
          연결 명령이 <code>~/.config/opencode/opencode.json</code>의 <code>mcp.servers</code>에
          추가하고 스킬을 <code>~/.config/opencode/skills/synalogue/</code>에 설치합니다. 기존
          파일은 백업합니다. 주석이 있는 JSONC 설정은 고치지 않고 넣을 내용을 보여 줍니다.
        </p>
      </details>
      <details>
        <summary>Antigravity</summary>
        <p>
          연결 명령이 <code>~/.gemini/config/mcp_config.json</code>의 <code>mcpServers</code>에
          추가하고 스킬을 <code>~/.gemini/config/skills/synalogue/</code>에 설치합니다. 끝나면
          <code>agy</code>에서 <code>/mcp</code>로 확인하세요.
        </p>
      </details>
      <details>
        <summary>Claude Code · Codex 등 기타</summary>
        <p>
          “기타”를 고르면 토큰만 발급받고 설정 조각을 출력합니다. 그 내용을 클라이언트의 MCP
          설정에 넣고, 스킬은 내려받아 클라이언트의 스킬 폴더에 <code>synalogue/SKILL.md</code>로
          두세요.
        </p>
      </details>
      <details>
        <summary>ChatGPT 등 원격 MCP (OAuth)</summary>
        <p>
          MCP 주소를 원격 MCP 서버로 등록하고 브라우저 동의 화면에서 에이전트를 선택합니다. 브라우저가
          없는 서버에는 연결 명령을 쓰세요.
        </p>
      </details>
      <details>
        <summary>연결 해제</summary>
        <p>
          에이전트 컴퓨터에서{' '}
          <code>
            node ~/.local/share/synalogue-mcp/index.mjs remove --client opencode --name
            synalogue{selected && `-${selected}`}
          </code>
          를 실행하고, 이 화면에서 에이전트를 “회수”하세요.
        </p>
      </details>
    </section>
  );
}
