import { useEffect, useId, useState } from 'react';
import { Check, Code2, Copy, Eye } from 'lucide-react';

type MermaidApi = typeof import('mermaid')['default'];

let mermaidPromise: Promise<MermaidApi> | null = null;
let lastThemeKey = '';
let renderSeq = 0;

function currentThemeKey(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

async function getMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => m.default);
  }
  const api = await mermaidPromise;
  const mode = currentThemeKey();
  if (lastThemeKey !== mode) {
    lastThemeKey = mode;
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      fontFamily: 'Pretendard Variable, Pretendard, Inter, system-ui, sans-serif',
      theme: mode === 'dark' ? 'dark' : 'neutral',
      themeVariables:
        mode === 'dark'
          ? {
              background: '#1e1d1a',
              primaryColor: '#2c1e16',
              primaryTextColor: '#f3f1ec',
              primaryBorderColor: '#b45324',
              lineColor: '#b7b3a8',
              secondaryColor: '#162633',
              tertiaryColor: '#262420',
            }
          : {
              background: '#ffffff',
              primaryColor: '#faf0e9',
              primaryTextColor: '#151514',
              primaryBorderColor: '#a84e22',
              lineColor: '#57554f',
              secondaryColor: '#ecf4f8',
              tertiaryColor: '#f5f3ec',
            },
    });
  }
  return api;
}

export async function renderMermaidSvg(code: string, hintId?: string): Promise<string> {
  const api = await getMermaid();
  const safeId = `syna-mmd-${(hintId || 'live').replace(/[^a-zA-Z0-9_-]/g, '')}-${++renderSeq}`;
  const { svg } = await api.render(safeId, code.trim());
  return svg;
}

export function MermaidBlock({ code }: { code: string }) {
  const reactId = useId();
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [themeVersion, setThemeVersion] = useState(0);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const obs = new MutationObserver(() => setThemeVersion((v) => v + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    let alive = true;
    const trimmed = code.trim();
    if (!trimmed) {
      setSvg(null);
      setErr('Mermaid 다이어그램 코드를 입력하세요.');
      return;
    }
    setErr(null);
    renderMermaidSvg(trimmed, reactId)
      .then((rendered) => {
        if (alive) {
          setSvg(rendered);
          setErr(null);
        }
      })
      .catch((e) => {
        if (alive) {
          setSvg(null);
          setErr((e as Error)?.message || 'Mermaid 구문을 해석하지 못했습니다.');
        }
      });
    return () => {
      alive = false;
    };
  }, [code, reactId, themeVersion]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
    }
  }

  return (
    <div className="md-mermaid-card" data-mermaid-block="true">
      <div className="md-mermaid-head">
        <span className="md-mermaid-badge">Mermaid 다이어그램</span>
        <div className="row" style={{ gap: 4 }}>
          <button
            type="button"
            className="md-code-action"
            onClick={() => setShowSource((v) => !v)}
            title={showSource ? '다이어그램 보기' : '원본 코드 보기'}
          >
            {showSource ? <Eye size={13} aria-hidden="true" /> : <Code2 size={13} aria-hidden="true" />}
            <span>{showSource ? '다이어그램' : '코드'}</span>
          </button>
          <button
            type="button"
            className="md-code-action"
            onClick={() => void handleCopy()}
            title="Mermaid 코드 복사"
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied ? '복사됨' : '복사'}</span>
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="md-mermaid-source">
          <code>{code}</code>
        </pre>
      ) : err ? (
        <div className="md-mermaid-error" role="status">
          <strong>다이어그램 구문 확인 필요</strong>
          <p>{err}</p>
          <pre>
            <code>{code}</code>
          </pre>
        </div>
      ) : svg ? (
        <div
          className="md-mermaid-canvas"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="md-mermaid-loading muted">다이어그램을 그리는 중…</div>
      )}
    </div>
  );
}
