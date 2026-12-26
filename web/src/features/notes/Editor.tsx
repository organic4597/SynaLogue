import { createPortal } from 'react-dom';
import React, { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { minimalSetup } from 'codemirror';
import { drawSelection, EditorView, highlightActiveLine, keymap, placeholder, type ViewUpdate } from '@codemirror/view';
import { Compartment, EditorSelection, EditorState, Prec, Transaction } from '@codemirror/state';
import {
  FormatButtons,
  formats,
  formatSelection,
  indentListLines,
  selectionWrapExtension,
  writingStyle,
  WritingPopup,
} from './WritingTools';
import {
  codeBlockLinesField,
  liveBlocks,
  wikiLinkHandlerFacet,
  wikiTargetExistsFacet,
} from './liveBlocks';
import {
  buildWikiLookup,
  isNonMarkdownAssetTarget,
  resolveWikiTarget,
  type WikiLookup,
} from './wikiLinks';
import { formatCodeLangLabel, tokenizeCode } from './codeHighlight';
import { MermaidBlock } from './MermaidBlock';
import { EditorContextMenu, type EditorContextMenuState } from './EditorContextMenu';
import { VaultFolderTree } from './VaultFolderTree';
import { SkeletonList } from '../../app/Skeleton';
import { ErrorBoundary } from '../../app/ErrorBoundary';
import { safeDecode } from '../../lib/safeDecode';
import {
  clearUnsaved,
  enqueueSave,
  parseConflictDraft,
  pendingSave,
  readUnsaved,
  registerFlush,
  dropRecovery,
  holdsRecovery,
  serializeConflictDraft,
  stackRecovery,
  writeUnsaved,
  type EditSession,
  type Recovery,
} from './editSession';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  FileText,
  History,
  Info,
  Layers,
  Link2,
  Lock,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Share2,
  Trash2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { useWorkspaceShell } from '../../app/InspectorContext';
import Extras from './Extras';
import { mayKeepLocalText } from '../../lib/localText';
import { confirmDialog } from '../../lib/confirmDialog';

export interface Note {
  id: string;
  title: string;
  body: string;
  body_loaded?: boolean;
  vault_path?: string | null;
  updated_at?: string;
  version: number;
  trashed: boolean;
  owner: boolean;
  approval_required: boolean;
  can_edit: boolean;
}

interface NoteVersion {
  version: number;
  body: string;
  title: string;
}

interface EditLease {
  id: string;
  fencing: number;
  version: number;
}

interface DraftRecord {
  target: string;
  body: string;
}

interface ByteMeta {
  rawBytes: Uint8Array | null;
  originalNormalized: string;
  hasBom: boolean;
  lineEnding: 'crlf' | 'lf';
  filename?: string;
}

type ConflictPayload = Recovery;

interface DiffLine {
  type: 'same' | 'add' | 'del';
  text: string;
  oldNum?: number;
  newNum?: number;
}

type RichBlock =
  | { type: 'frontmatter'; entries: Array<{ key: string; value: string }> }
  | { type: 'markdown'; content: string }
  | {
      type: 'callout';
      variant: 'info' | 'tip' | 'warn' | 'danger';
      title: string;
      content: string;
      foldable?: 'open' | 'closed';
    }
  | { type: 'toggle'; summary: string; content: string }
  | { type: 'columns'; columns: string[] };

interface SlashItem {
  id: string;
  label: string;
  keywords: string;
  description: string;
  snippet: string;
  cursorOffset?: number;
}

interface TemplateItem {
  id: string;
  name: string;
  description: string;
  title: string;
  body: string;
}

type Session = EditSession<Note>;

interface BacklinkEntry {
  note: Note;
  snippet: string;
}

type LeaseStatus = 'none' | 'acquiring' | 'active' | 'idle_released' | 'error' | 'proposal_mode';
type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error' | 'proposal_pending';
type ViewMode = 'edit' | 'split' | 'preview';
type SidebarTab = 'active' | 'shared' | 'trash';
const TRASHED_NOTICE = '문서를 휴지통으로 이동했습니다.';

const HEARTBEAT_MS = 18_000;
const IDLE_RELEASE_MS = 10 * 60 * 1000;
const AUTOSAVE_DEBOUNCE_MS = 1_500;
const CONFLICT_PREFIX = 'conflict:';

function localDateIso(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const SLASH_ITEMS: SlashItem[] = [
  {
    id: 'h1',
    label: '제목 1',
    keywords: 'h1 heading 제목 대제목',
    description: '큰 섹션 제목',
    snippet: '# ',
  },
  {
    id: 'h2',
    label: '제목 2',
    keywords: 'h2 heading 제목 중제목',
    description: '하위 섹션 제목',
    snippet: '## ',
  },
  {
    id: 'h3',
    label: '제목 3',
    keywords: 'h3 heading 제목 소제목',
    description: '작은 소제목',
    snippet: '### ',
  },
  {
    id: 'checklist',
    label: '체크리스트',
    keywords: 'todo task check 할일 체크리스트',
    description: '할 일 목록 삽입',
    snippet: '- [ ] ',
  },
  {
    id: 'list', label: '글머리 목록', keywords: 'list bullet 목록', description: '기호로 시작하는 목록', snippet: '- ',
  },
  {
    id: 'number', label: '번호 목록', keywords: 'number ordered list 순서', description: '숫자로 시작하는 목록', snippet: '1. ',
  },
  {
    id: 'table',
    label: '표 (GFM)',
    keywords: 'table 표 테이블',
    description: '3열 마크다운 표',
    snippet: '| 항목 | 내용 | 상태 |\n| --- | --- | --- |\n| 예시 | 설명 입력 | 진행 중 |\n',
  },
  {
    id: 'code',
    label: '코드 블록',
    keywords: 'code fence 코드',
    description: '언어 지정 코드 블록',
    snippet: '```ts\n// 코드를 입력하세요\n```\n',
    cursorOffset: 6,
  },
  {
    id: 'mermaid',
    label: 'Mermaid 플로우차트',
    keywords: 'mermaid diagram flowchart 다이어그램 순서도 머메이드',
    description: '실시간 Mermaid 다이어그램 블록',
    snippet: '```mermaid\nflowchart LR\n  A["시작"] --> B["처리"]\n  B --> C["완료"]\n```\n',
  },
  {
    id: 'mermaid-seq',
    label: 'Mermaid 시퀀스 다이어그램',
    keywords: 'mermaid sequence diagram 시퀀스 머메이드',
    description: '에이전트·사용자 흐름 시퀀스 다이어그램',
    snippet: '```mermaid\nsequenceDiagram\n  participant U as 사용자\n  participant A as 에이전트\n  U->>A: 작업 요청\n  A-->>U: 결과 보고\n```\n',
  },
  {
    id: 'math',
    label: '수식 블록 (LaTeX)',
    keywords: 'math latex katex formula 수식',
    description: 'KaTeX 블록 수식 ($$ ... $$)',
    snippet: '$$\nE = mc^2\n$$\n',
    cursorOffset: 3,
  },
  {
    id: 'obsidian-callout',
    label: '옵시디언 콜아웃 (> [!NOTE])',
    keywords: 'obsidian github alert callout note 콜아웃 옵시디언',
    description: '옵시디언·GitHub 호환 콜아웃 블록',
    snippet: '> [!NOTE] 참고\n> 핵심 내용을 입력하세요.\n',
  },
  {
    id: 'callout-info',
    label: '콜아웃 (정보)',
    keywords: 'callout info note 콜아웃 정보 참고',
    description: '정보 강조 박스',
    snippet: ':::callout info 참고\n핵심 안내 내용을 입력하세요.\n:::\n',
    cursorOffset: 20,
  },
  {
    id: 'callout-tip',
    label: '콜아웃 (팁)',
    keywords: 'callout tip 콜아웃 팁',
    description: '실용적인 팁 강조',
    snippet: ':::callout tip 팁\n작업에 도움이 되는 팁을 입력하세요.\n:::\n',
    cursorOffset: 18,
  },
  {
    id: 'callout-warn',
    label: '콜아웃 (주의)',
    keywords: 'callout warn warning 콜아웃 주의',
    description: '주의 사항 강조',
    snippet: ':::callout warn 주의\n주의해야 할 사항을 입력하세요.\n:::\n',
    cursorOffset: 20,
  },
  {
    id: 'callout-danger',
    label: '콜아웃 (경고)',
    keywords: 'callout danger caution 콜아웃 경고 위험',
    description: '중요한 위험 경고',
    snippet: ':::callout danger 경고\n중요한 경고 내용을 입력하세요.\n:::\n',
    cursorOffset: 22,
  },
  {
    id: 'toggle',
    label: '토글 (접기/펼치기)',
    keywords: 'toggle details collapse 토글 접기 펼치기',
    description: '접고 펼칠 수 있는 상세 블록',
    snippet: ':::toggle 세부 내용 펼치기\n여기에 상세 설명을 입력하세요.\n:::\n',
    cursorOffset: 22,
  },
  {
    id: 'columns',
    label: '2단 컬럼',
    keywords: 'columns layout grid 컬럼 단 나누기',
    description: '좌우 2단 레이아웃 블록',
    snippet: ':::columns\n:::col\n### 왼쪽 컬럼\n내용을 입력하세요.\n:::\n:::col\n### 오른쪽 컬럼\n내용을 입력하세요.\n:::\n:::\n',
  },
  {
    id: 'wikilink',
    label: '위키 링크',
    keywords: 'wiki link backlink 위키 링크 문서',
    description: '다른 문서로 연결 [[문서 제목]]',
    snippet: '[[문서 제목]]',
    cursorOffset: 2,
  },
  {
    id: 'quote',
    label: '인용구',
    keywords: 'quote blockquote 인용',
    description: '인용문 블록',
    snippet: '> ',
  },
  {
    id: 'divider',
    label: '구분선',
    keywords: 'hr divider line 구분선',
    description: '수평 구분선',
    snippet: '\n---\n\n',
  },
  {
    id: 'today',
    label: '오늘 날짜',
    keywords: 'date today 날짜 오늘',
    description: 'YYYY-MM-DD 형식 날짜',
    snippet: localDateIso(),
  },
];

function buildTemplates(): TemplateItem[] {
  const today = localDateIso();
  return [
  {
    id: 'meeting',
    name: '회의록',
    description: '안건, 결정 사항, 후속 액션 아이템 정리',
    title: `회의록 (${today})`,
    body: `# 회의록\n\n:::callout info 회의 개요\n- **일시**: ${today}\n- **참석자**: \n- **관련 문서**: 프로젝트 홈 (예시)\n:::\n\n## 주요 안건\n1. 현황 공유\n2. 이슈 논의\n\n## 결정 사항\n- \n\n## 액션 아이템\n- [ ] 담당자 / 기한 / 할 일\n\n:::toggle 참고 자료 및 메모\n추가 메모를 여기에 정리하세요.\n:::\n`,
  },
  {
    id: 'rfc',
    name: '기술 설계서 (RFC)',
    description: '배경, 목표, 대안 비교 및 마이그레이션 계획',
    title: '기술 설계서: 제목 입력',
    body: `# 기술 설계서\n\n:::callout warn 검토 상태\n초안 작성 중입니다. 관련 문서는 [[아키텍처 개요]]를 참고하세요.\n:::\n\n## 1. 배경 및 문제 정의\n현재 해결하려는 문제를 구체적으로 서술합니다.\n\n## 2. 제안 아키텍처\n\n:::columns\n:::col\n### 장점\n- 유지보수 용이\n- 확장성 확보\n:::\n:::col\n### 리스크 및 완화 방안\n- 초기 마이그레이션 비용\n- 단계적 롤아웃 적용\n:::\n:::\n\n## 3. 검증 체크리스트\n- [ ] 단위/통합 테스트 통과\n- [ ] 권한 및 보안 검토 완료\n- [ ] 모니터링 지표 설정\n`,
  },
  {
    id: 'weekly',
    name: '주간 업무 보고',
    description: '완료 업무, 진행 중 항목, 차주 계획 및 이슈',
    title: `주간 보고 (${today})`,
    body: `# 주간 업무 보고\n\n:::columns\n:::col\n## 이번 주 완료\n- [x] 핵심 기능 구현\n- [x] 코드 리뷰 반영\n:::\n:::col\n## 다음 주 계획\n- [ ] 통합 검증\n- [ ] 문서 업데이트\n:::\n:::\n\n## 주요 이슈 및 지원 요청\n:::callout tip 공유 사항\n차단 요소가 있으면 여기에 기록하세요.\n:::\n\n| 과제 | 상태 | 비고 |\n| --- | --- | --- |\n| 과제 A | 진행 중 | [[관련 스펙]] |\n`,
  },
  {
    id: 'postmortem',
    name: '장애 회고서',
    description: '타임라인, 근본 원인 분석, 재발 방지 대책',
    title: `장애 회고 (${localDateIso()})`,
    body: `# 장애 회고서\n\n:::callout danger 영향 요약\n- **발생 시각**: \n- **복구 시각**: \n- **영향 범위**: \n:::\n\n## 타임라인\n| 시각 | 이벤트 | 조치 |\n| --- | --- | --- |\n| 00:00 | 경보 발생 | 원인 파악 시작 |\n\n## 근본 원인\n\n:::toggle 상세 로그 및 근거\n\`\`\`text\n여기에 주요 로그를 첨부하세요.\n\`\`\`\n:::\n\n## 재발 방지 액션\n- [ ] 단기 조치\n- [ ] 구조적 개선\n`,
  },
  {
    id: 'wiki',
    name: '지식 베이스 문서',
    description: '요약, FAQ 토글, 관련 위키 링크 구성',
    title: '새 지식 문서',
    body: `# 문서 제목\n\n:::callout info 요약\n이 문서에서 다루는 핵심 개념을 한두 문장으로 요약합니다.\n:::\n\n## 핵심 개념\n내용을 작성하세요.\n\n## 자주 묻는 질문\n:::toggle Q. 언제 이 가이드를 사용하나요?\n관련 업무를 시작하기 전에 기본 절차로 참고합니다.\n:::\n\n## 관련 문서\n- [[시작 가이드]]\n`,
  },
];
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function analyzeTextFormat(raw: string): {
  text: string;
  hasBom: boolean;
  lineEnding: 'crlf' | 'lf';
} {
  const hasBom = raw.startsWith('\uFEFF');
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const lineEnding: 'crlf' | 'lf' = withoutBom.includes('\r\n') ? 'crlf' : 'lf';
  const text = withoutBom.replace(/\r\n/g, '\n');
  return { text, hasBom, lineEnding };
}

function formatTextForStorage(text: string, hasBom: boolean, lineEnding: 'crlf' | 'lf'): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const withEol = lineEnding === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized;
  return (hasBom ? '\uFEFF' : '') + withEol;
}

function decodeImportedBytes(bytes: Uint8Array): {
  text: string;
  hasBom: boolean;
  lineEnding: 'crlf' | 'lf';
} {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const slice = hasBom ? bytes.subarray(3) : bytes;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const decoded = decoder.decode(slice);
  const lineEnding: 'crlf' | 'lf' = decoded.includes('\r\n') ? 'crlf' : 'lf';
  const text = decoded.replace(/\r\n/g, '\n');
  return { text, hasBom, lineEnding };
}

function encodeExportBytes(currentText: string, meta?: ByteMeta): Uint8Array<ArrayBuffer> {
  if (meta && meta.rawBytes && currentText === meta.originalNormalized) {
    const exact = new Uint8Array(meta.rawBytes.byteLength);
    exact.set(meta.rawBytes);
    return exact;
  }
  const hasBom = meta?.hasBom ?? false;
  const lineEnding = meta?.lineEnding ?? 'lf';
  const normalized = currentText.replace(/\r\n/g, '\n');
  const withEol = lineEnding === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized;
  const encoded = new TextEncoder().encode(withEol);
  if (!hasBom) {
    const out = new Uint8Array(encoded.byteLength);
    out.set(encoded);
    return out;
  }
  const out = new Uint8Array(3 + encoded.byteLength);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(encoded, 3);
  return out;
}

function isConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /409|412|conflict|충돌|버전|잠금|만료|if-match|stale|precondition|fencing/i.test(msg);
}

function stripCodeForLinkScan(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push('');
      continue;
    }
    if (inFence) {
      out.push('');
      continue;
    }
    out.push(line.replace(/`[^`]*`/g, ''));
  }
  return out.join('\n');
}

function extractWikiLinks(body: string): { target: string; label: string }[] {
  const cleaned = stripCodeForLinkScan(body);
  const regex = /\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g;
  const results: { target: string; label: string }[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = regex.exec(cleaned)) !== null) {
    const target = match[1].trim();
    const label = (match[2] ?? match[1]).trim();
    if (!target) continue;
    const key = target.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ target, label });
    }
  }
  return results;
}

function preprocessWikiLinksForMarkdown(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const segments = line.split(/(`[^`]*`)/g);
      return segments
        .map((seg) => {
          if (seg.startsWith('`') && seg.endsWith('`')) return seg;
          return seg
            .replace(/(!?)\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, bang: string, rawTarget: string, rawLabel?: string) => {
              const target = rawTarget.replace(/\\$/, '').trim();
              const label = (rawLabel?.trim() || target).trim();
              if (!target) return _m;
              const scheme = bang === '!' ? '#embed:' : '#wikilink:';
              return `[${label}](${scheme}${encodeURIComponent(target)})`;
            })
            .replace(/==([^=\n]+)==/g, (_m, inner: string) => `[${inner}](#highlight)`);
        })
        .join('');
    })
    .join('\n');
}

function parseRichBlocks(text: string): RichBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: RichBlock[] = [];
  let mdBuf: string[] = [];

  const flushMd = () => {
    if (mdBuf.length > 0) {
      const joined = mdBuf.join('\n');
      if (joined.trim().length > 0) {
        blocks.push({ type: 'markdown', content: joined });
      }
      mdBuf = [];
    }
  };

  let i = 0;
  let inFence = false;

  // Obsidian / Markdown YAML Frontmatter (--- ... --- at start of document)
  if (lines.length >= 3 && lines[0].trim() === '---') {
    let fmEnd = -1;
    for (let k = 1; k < Math.min(lines.length, 60); k += 1) {
      if (lines[k].trim() === '---' || lines[k].trim() === '...') {
        fmEnd = k;
        break;
      }
    }
    if (fmEnd > 1) {
      const entries: Array<{ key: string; value: string }> = [];
      let validFm = true;
      for (let k = 1; k < fmEnd; k += 1) {
        const raw = lines[k];
        if (!raw.trim()) continue;
        const m = raw.match(/^([A-Za-z0-9_\-가-힣]+)\s*:\s*(.*)$/);
        if (m) {
          entries.push({ key: m[1].trim(), value: m[2].trim() });
        } else if (/^\s+-\s+(.*)$/.test(raw) && entries.length > 0) {
          const item = raw.replace(/^\s+-\s+/, '').trim();
          const last = entries[entries.length - 1];
          last.value = last.value ? `${last.value}, ${item}` : item;
        } else {
          validFm = false;
          break;
        }
      }
      if (validFm && entries.length > 0) {
        blocks.push({ type: 'frontmatter', entries });
        i = fmEnd + 1;
      }
    }
  }

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      mdBuf.push(line);
      i += 1;
      continue;
    }

    if (inFence) {
      mdBuf.push(line);
      i += 1;
      continue;
    }

    // Obsidian & GitHub callouts: > [!TYPE][+|-]? Title
    const ghAlert = line.match(
      /^>\s*\[!(NOTE|ABSTRACT|SUMMARY|INFO|TODO|TIP|HINT|IMPORTANT|SUCCESS|CHECK|DONE|QUESTION|HELP|FAQ|WARNING|CAUTION|ATTENTION|FAILURE|FAIL|DANGER|ERROR|BUG|EXAMPLE|QUOTE)\]([+-])?\s*(.*)$/i,
    );
    if (ghAlert) {
      flushMd();
      const kind = ghAlert[1].toUpperCase();
      const foldMark = ghAlert[2];
      const foldable: 'open' | 'closed' | undefined =
        foldMark === '-' ? 'closed' : foldMark === '+' ? 'open' : undefined;
      const variant: 'info' | 'tip' | 'warn' | 'danger' =
        ['TIP', 'HINT', 'SUCCESS', 'CHECK', 'DONE'].includes(kind)
          ? 'tip'
          : ['WARNING', 'ATTENTION', 'QUESTION', 'HELP', 'FAQ'].includes(kind)
            ? 'warn'
            : ['CAUTION', 'FAILURE', 'FAIL', 'DANGER', 'ERROR', 'BUG'].includes(kind)
              ? 'danger'
              : 'info';
      const defaultTitleMap: Record<string, string> = {
        NOTE: '참고', ABSTRACT: '요약', SUMMARY: '요약', INFO: '정보', TODO: '할 일',
        TIP: '팁', HINT: '힌트', IMPORTANT: '중요', SUCCESS: '완료', CHECK: '확인',
        DONE: '완료', QUESTION: '질문', HELP: '도움말', FAQ: '자주 묻는 질문',
        WARNING: '주의', CAUTION: '경고', ATTENTION: '주의', FAILURE: '실패',
        FAIL: '실패', DANGER: '위험', ERROR: '오류', BUG: '버그',
        EXAMPLE: '예시', QUOTE: '인용',
      };
      const title = ghAlert[3].trim() || defaultTitleMap[kind] || kind;
      const inner: string[] = [];
      i += 1;
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        inner.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'callout', variant, title, content: inner.join('\n'), foldable });
      continue;
    }

    // Custom :::callout [variant] [title]
    const calloutMatch = line.match(/^:::callout(?:\s+(info|tip|warn|danger))?(?:\s+(.*))?$/i);
    if (calloutMatch) {
      flushMd();
      const rawVar = (calloutMatch[1] ?? 'info').toLowerCase();
      const variant: 'info' | 'tip' | 'warn' | 'danger' =
        rawVar === 'tip' || rawVar === 'warn' || rawVar === 'danger' ? rawVar : 'info';
      const defaultTitle =
        variant === 'tip' ? '팁' : variant === 'warn' ? '주의' : variant === 'danger' ? '경고' : '참고';
      const title = (calloutMatch[2] ?? '').trim() || defaultTitle;
      const inner: string[] = [];
      i += 1;
      let depth = 1;
      let innerFence = false;
      while (i < lines.length && depth > 0) {
        if (/^\s*```/.test(lines[i])) innerFence = !innerFence;
        if (!innerFence) {
          if (/^:::(callout|toggle|columns|col)\b/i.test(lines[i])) {
            depth += 1;
          } else if (/^:::\s*$/.test(lines[i])) {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
        }
        inner.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'callout', variant, title, content: inner.join('\n') });
      continue;
    }

    // Custom :::toggle [summary]
    const toggleMatch = line.match(/^:::toggle(?:\s+(.*))?$/i);
    if (toggleMatch) {
      flushMd();
      const summary = (toggleMatch[1] ?? '').trim() || '세부 내용';
      const inner: string[] = [];
      i += 1;
      let depth = 1;
      let innerFence = false;
      while (i < lines.length && depth > 0) {
        if (/^\s*```/.test(lines[i])) innerFence = !innerFence;
        if (!innerFence) {
          if (/^:::(callout|toggle|columns|col)\b/i.test(lines[i])) {
            depth += 1;
          } else if (/^:::\s*$/.test(lines[i])) {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
        }
        inner.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'toggle', summary, content: inner.join('\n') });
      continue;
    }

    // Custom :::columns
    if (/^:::columns\s*$/i.test(line)) {
      flushMd();
      const inner: string[] = [];
      i += 1;
      let depth = 1;
      let innerFence = false;
      while (i < lines.length && depth > 0) {
        if (/^\s*```/.test(lines[i])) innerFence = !innerFence;
        if (!innerFence) {
          if (/^:::(callout|toggle|columns|col)\b/i.test(lines[i])) {
            depth += 1;
          } else if (/^:::\s*$/.test(lines[i])) {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
        }
        inner.push(lines[i]);
        i += 1;
      }

      // Parse :::col blocks inside :::columns (or ||| fallback)
      const cols: string[] = [];
      let ci = 0;
      let foundColDirectives = false;
      while (ci < inner.length) {
        if (/^:::col\s*$/i.test(inner[ci])) {
          foundColDirectives = true;
          const colLines: string[] = [];
          ci += 1;
          let colDepth = 1;
          let colFence = false;
          while (ci < inner.length && colDepth > 0) {
            if (/^\s*```/.test(inner[ci])) colFence = !colFence;
            if (!colFence) {
              if (/^:::(callout|toggle|columns|col)\b/i.test(inner[ci])) {
                colDepth += 1;
              } else if (/^:::\s*$/.test(inner[ci])) {
                colDepth -= 1;
                if (colDepth === 0) {
                  ci += 1;
                  break;
                }
              }
            }
            colLines.push(inner[ci]);
            ci += 1;
          }
          cols.push(colLines.join('\n'));
        } else {
          ci += 1;
        }
      }
      if (!foundColDirectives) {
        const splitByBar = inner.join('\n').split(/\n\|\|\|\n/);
        for (const chunk of splitByBar) {
          if (chunk.trim()) cols.push(chunk);
        }
      }
      blocks.push({ type: 'columns', columns: cols.length > 0 ? cols : [inner.join('\n')] });
      continue;
    }

    mdBuf.push(line);
    i += 1;
  }

  flushMd();
  return blocks;
}

function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  const m = a.length;
  const n = b.length;

  // Guard against huge quadratic DP tables
  if (m * n > 250_000) {
    const out: DiffLine[] = [];
    const maxLen = Math.max(m, n);
    for (let idx = 0; idx < maxLen; idx += 1) {
      const av = idx < m ? a[idx] : undefined;
      const bv = idx < n ? b[idx] : undefined;
      if (av === bv && av !== undefined) {
        out.push({ type: 'same', text: av, oldNum: idx + 1, newNum: idx + 1 });
      } else {
        if (av !== undefined) out.push({ type: 'del', text: av, oldNum: idx + 1 });
        if (bv !== undefined) out.push({ type: 'add', text: bv, newNum: idx + 1 });
      }
    }
    return out;
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ type: 'same', text: a[i], oldNum: i + 1, newNum: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: 'del', text: a[i], oldNum: i + 1 });
      i += 1;
    } else {
      result.push({ type: 'add', text: b[j], newNum: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    result.push({ type: 'del', text: a[i], oldNum: i + 1 });
    i += 1;
  }
  while (j < n) {
    result.push({ type: 'add', text: b[j], newNum: j + 1 });
    j += 1;
  }
  return result;
}

function getAllBlocks(doc: EditorState['doc']): { start: number; end: number }[] {
  const total = doc.lines;
  const blocks: { start: number; end: number }[] = [];
  let line = 1;

  while (line <= total) {
    const text = doc.line(line).text;
    if (text.trim() === '') {
      line += 1;
      continue;
    }

    // Fenced code block
    if (/^\s*```/.test(text)) {
      const start = line;
      line += 1;
      while (line <= total && !/^\s*```/.test(doc.line(line).text)) {
        line += 1;
      }
      const end = Math.min(line, total);
      blocks.push({ start, end });
      line = end + 1;
      continue;
    }

    // Custom container block (:::callout, :::toggle, :::columns)
    if (/^:::(callout|toggle|columns)\b/i.test(text)) {
      const start = line;
      let depth = 1;
      let fence = false;
      line += 1;
      while (line <= total && depth > 0) {
        const cur = doc.line(line).text;
        if (/^\s*```/.test(cur)) fence = !fence;
        if (!fence) {
          if (/^:::(callout|toggle|columns|col)\b/i.test(cur)) depth += 1;
          else if (/^:::\s*$/.test(cur)) depth -= 1;
        }
        if (depth === 0) break;
        line += 1;
      }
      const end = Math.min(line, total);
      blocks.push({ start, end });
      line = end + 1;
      continue;
    }

    // Contiguous non-empty lines (paragraph, list, table, blockquote)
    const start = line;
    line += 1;
    while (line <= total) {
      const cur = doc.line(line).text;
      if (
        cur.trim() === '' ||
        /^\s*```/.test(cur) ||
        /^:::(callout|toggle|columns)\b/i.test(cur)
      ) {
        break;
      }
      line += 1;
    }
    blocks.push({ start, end: line - 1 });
  }

  return blocks;
}

function moveLinesInView(view: EditorView, dir: 'up' | 'down'): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const sel = state.selection.main;
  const startLine = state.doc.lineAt(sel.from);
  const endLine = state.doc.lineAt(sel.to);

  if (dir === 'up') {
    if (startLine.number <= 1) return false;
    const prevLine = state.doc.line(startLine.number - 1);
    const movingText = state.doc.sliceString(startLine.from, endLine.to);
    const replacement = `${movingText}\n${prevLine.text}`;
    const shift = prevLine.text.length + 1;
    view.dispatch({
      changes: { from: prevLine.from, to: endLine.to, insert: replacement },
      selection: EditorSelection.range(sel.anchor - shift, sel.head - shift),
      scrollIntoView: true,
    });
    return true;
  }

  if (endLine.number >= state.doc.lines) return false;
  const nextLine = state.doc.line(endLine.number + 1);
  const movingText = state.doc.sliceString(startLine.from, endLine.to);
  const replacement = `${nextLine.text}\n${movingText}`;
  const shift = nextLine.text.length + 1;
  view.dispatch({
    changes: { from: startLine.from, to: nextLine.to, insert: replacement },
    selection: EditorSelection.range(sel.anchor + shift, sel.head + shift),
    scrollIntoView: true,
  });
  return true;
}

function moveBlockInView(view: EditorView, dir: 'up' | 'down'): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const sel = state.selection.main;
  const cursorLine = state.doc.lineAt(sel.head).number;
  const blocks = getAllBlocks(state.doc);
  if (blocks.length < 2) return false;

  const idx = blocks.findIndex((b) => cursorLine >= b.start && cursorLine <= b.end);
  if (idx === -1) return false;

  const targetIdx = dir === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= blocks.length) return false;

  const first = dir === 'up' ? blocks[targetIdx] : blocks[idx];
  const second = dir === 'up' ? blocks[idx] : blocks[targetIdx];

  const firstFrom = state.doc.line(first.start).from;
  const firstTo = state.doc.line(first.end).to;
  const secondFrom = state.doc.line(second.start).from;
  const secondTo = state.doc.line(second.end).to;

  const firstText = state.doc.sliceString(firstFrom, firstTo);
  const betweenText = state.doc.sliceString(firstTo, secondFrom);
  const secondText = state.doc.sliceString(secondFrom, secondTo);

  const inserted = `${secondText}${betweenText}${firstText}`;
  const cursorOffsetInCurrent =
    dir === 'up' ? sel.head - secondFrom : sel.head - firstFrom;
  const newCursor =
    dir === 'up'
      ? firstFrom + cursorOffsetInCurrent
      : firstFrom + secondText.length + betweenText.length + cursorOffsetInCurrent;

  view.dispatch({
    changes: { from: firstFrom, to: secondTo, insert: inserted },
    selection: EditorSelection.cursor(Math.max(firstFrom, Math.min(firstFrom + inserted.length, newCursor))),
    scrollIntoView: true,
  });
  return true;
}

interface RichPreviewProps {
  content: string;
  wikiLookup: WikiLookup<Note>;
  onNavigateWiki: (target: string, isEmbed?: boolean) => void;
  onToggleCheckbox?: (taskIndex: number) => void;
}

function extractReactText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractReactText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractReactText(node.props?.children);
  }
  return '';
}

function PreviewCodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const tokens = useMemo(() => tokenizeCode(code, lang), [code, lang]);
  return (
    <div className="md-code-block" data-lang={lang || 'text'}>
      <div className="md-code-block-head">
        <span className="md-code-lang">{formatCodeLangLabel(lang)}</span>
        <button
          type="button"
          className="md-code-action"
          onClick={() => {
            navigator.clipboard
              ?.writeText(code)
              .then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              })
              .catch(() => {});
          }}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '복사됨' : '복사'}</span>
        </button>
      </div>
      <pre>
        <code>
          {tokens.map((tok, idx) =>
            tok.type === 'plain' ? (
              <React.Fragment key={idx}>{tok.text}</React.Fragment>
            ) : (
              <span key={idx} className={`tok-${tok.type}`}>
                {tok.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}

const CALLOUT_STYLES: Record<
  'info' | 'tip' | 'warn' | 'danger',
  { border: string; bg: string; heading: string }
> = {
  info: { border: 'var(--syna-border-strong)', bg: 'var(--syna-accent-soft)', heading: 'var(--syna-accent-ink)' },
  tip: { border: 'var(--syna-success-border)', bg: 'var(--syna-success-bg)', heading: 'var(--syna-success)' },
  warn: { border: 'var(--syna-warning-border)', bg: 'var(--syna-warning-bg)', heading: 'var(--syna-warning)' },
  danger: { border: 'var(--syna-danger-border)', bg: 'var(--syna-danger-bg)', heading: 'var(--syna-danger)' },
};

function RichPreview({
  content,
  wikiLookup,
  onNavigateWiki,
  onToggleCheckbox,
}: RichPreviewProps) {
  const blocks = useMemo(() => parseRichBlocks(content), [content]);
  let taskCounter = 0;

  if (blocks.length === 0) {
    return <p className="muted">미리볼 내용이 없습니다.</p>;
  }

  return (
    <div className="stack" style={{ gap: '0.75rem' }}>
      {blocks.map((block, idx) => {
        if (block.type === 'frontmatter') {
          return (
            <details key={idx} className="md-frontmatter" open>
              <summary>문서 속성 ({block.entries.length})</summary>
              <dl className="md-frontmatter-grid">
                {block.entries.map((entry, ei) => (
                  <div key={ei} className="md-frontmatter-item">
                    <dt>{entry.key}</dt>
                    <dd>{entry.value || '—'}</dd>
                  </div>
                ))}
              </dl>
            </details>
          );
        }

        if (block.type === 'callout') {
          const palette = CALLOUT_STYLES[block.variant];
          const headingNode = (
            <span
              className="row"
              style={{
                alignItems: 'center',
                gap: '0.4rem',
                fontWeight: 600,
                color: palette.heading,
              }}
            >
              {block.variant === 'danger' || block.variant === 'warn' ? (
                <AlertTriangle size={15} aria-hidden="true" />
              ) : (
                <Info size={15} aria-hidden="true" />
              )}
              <span>{block.title}</span>
            </span>
          );
          if (block.foldable) {
            return (
              <details
                key={idx}
                open={block.foldable === 'open'}
                style={{
                  border: `1px solid ${palette.border}`,
                  background: palette.bg,
                  borderRadius: '8px',
                  padding: '0.7rem 1rem',
                }}
              >
                <summary style={{ cursor: 'pointer', listStyle: 'none' }}>{headingNode}</summary>
                <div style={{ marginTop: '0.45rem' }}>
                  <RichPreview
                    content={block.content}
                    wikiLookup={wikiLookup}
                    onNavigateWiki={onNavigateWiki}
                  />
                </div>
              </details>
            );
          }
          return (
            <div
              key={idx}
              role="note"
              style={{
                border: `1px solid ${palette.border}`,
                background: palette.bg,
                borderRadius: '8px',
                padding: '0.75rem 1rem',
              }}
            >
              <div style={{ marginBottom: '0.35rem' }}>{headingNode}</div>
              <RichPreview
                content={block.content}
                wikiLookup={wikiLookup}
                onNavigateWiki={onNavigateWiki}
              />
            </div>
          );
        }

        if (block.type === 'toggle') {
          return (
            <details
              key={idx}
              className="panel"
              style={{ padding: '0.6rem 0.9rem', borderRadius: '6px' }}
            >
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{block.summary}</summary>
              <div style={{ marginTop: '0.6rem' }}>
                <RichPreview
                  content={block.content}
                  wikiLookup={wikiLookup}
                  onNavigateWiki={onNavigateWiki}
                />
              </div>
            </details>
          );
        }

        if (block.type === 'columns') {
          return (
            <div
              key={idx}
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
                gap: '0.75rem',
              }}
            >
              {block.columns.map((col, colIdx) => (
                <div
                  key={colIdx}
                  className="panel"
                  style={{ padding: '0.75rem', borderRadius: '6px', minWidth: 0 }}
                >
                  <RichPreview
                    content={col}
                    wikiLookup={wikiLookup}
                    onNavigateWiki={onNavigateWiki}
                  />
                </div>
              ))}
            </div>
          );
        }

        const transformed = preprocessWikiLinksForMarkdown(block.content);
        return (
          <div key={idx} style={{ lineHeight: 1.65, overflowWrap: 'anywhere' }}>
            <Markdown
              remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[rehypeKatex]}
              components={{
                a: ({ href, children }) => {
                  if (href === '#highlight') {
                    return <mark className="md-highlight">{children}</mark>;
                  }
                  if (href && href.startsWith('#embed:')) {
                    const target = safeDecode(href.slice('#embed:'.length));
                    const resolved = resolveWikiTarget(wikiLookup, target);
                    const extMatch = target.match(/\.([a-zA-Z0-9]+)$/);
                    const badge = extMatch ? extMatch[1].toUpperCase() : 'EMBED';
                    return (
                      <button
                        type="button"
                        className={`md-embed-chip${resolved ? ' is-resolved' : ' is-external'}`}
                        onClick={() => onNavigateWiki(target, true)}
                        title={
                          resolved
                            ? `임베드 문서 열기: ${resolved.vault_path ?? resolved.title}`
                            : `Obsidian 임베드: ${target}`
                        }
                      >
                        <span className="md-embed-badge">{badge}</span>
                        <span className="md-embed-label">{children}</span>
                      </button>
                    );
                  }
                  if (href && href.startsWith('#wikilink:')) {
                    const target = safeDecode(href.slice('#wikilink:'.length));
                    const resolved = resolveWikiTarget(wikiLookup, target);
                    return (
                      <button
                        type="button"
                        className={`md-wikilink-btn${resolved ? '' : ' is-unresolved'}`}
                        onClick={() => onNavigateWiki(target, false)}
                        title={
                          resolved
                            ? `노트 바로가기: ${resolved.vault_path ?? resolved.title}`
                            : `볼트에서 "${target}" 문서를 찾지 못함`
                        }
                      >
                        {children}
                      </button>
                    );
                  }
                  return (
                    <a className="md-ext-link" href={href} target="_blank" rel="noopener noreferrer">
                      {children}
                    </a>
                  );
                },
                table: ({ children }) => (
                  <div className="md-table-wrap">
                    <table className="md-preview-table">{children}</table>
                  </div>
                ),
                th: ({ children }) => <th>{children}</th>,
                td: ({ children }) => <td>{children}</td>,
                pre: ({ children }) => {
                  const child = Array.isArray(children) ? children[0] : children;
                  if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
                    const cls = child.props?.className ?? '';
                    const langMatch = cls.match(/language-([a-zA-Z0-9_+-]+)/);
                    const lang = langMatch ? langMatch[1].toLowerCase() : '';
                    const rawCode = extractReactText(child.props?.children).replace(/\n$/, '');
                    if (lang === 'mermaid') {
                      return <MermaidBlock code={rawCode} />;
                    }
                    return <PreviewCodeBlock lang={lang} code={rawCode} />;
                  }
                  return (
                    <pre
                      style={{
                        overflowX: 'auto',
                        padding: '0.75rem',
                        borderRadius: '8px',
                        background: 'var(--syna-bg-subtle)',
                      }}
                    >
                      {children}
                    </pre>
                  );
                },
                input: ({ type, checked, ...rest }) => {
                  if (type === 'checkbox') {
                    const currentIdx = taskCounter++;
                    return (
                      <input
                        type="checkbox"
                        checked={Boolean(checked)}
                        disabled={!onToggleCheckbox}
                        onChange={() => onToggleCheckbox?.(currentIdx)}
                        style={{ cursor: onToggleCheckbox ? 'pointer' : 'default' }}
                        {...rest}
                      />
                    );
                  }
                  return <input type={type} checked={checked} {...rest} />;
                },
              }}
            >
              {transformed}
            </Markdown>
          </div>
        );
      })}
    </div>
  );
}

export default function Editor({ me }: { me: Me }) {
  const { sidebarCollapsed, toggleSidebar, traySlot, closeMobileDrawer } = useWorkspaceShell();
  const [allNotes, setAllNotes] = useState<Note[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('active');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [loadingList, setLoadingList] = useState(true);
  const [loadingBody, setLoadingBody] = useState(false);
  const [expandFolderTarget, setExpandFolderTarget] = useState<string | null>(null);
  const loadedBodiesRef = useRef<Map<string, { version: number; body: string }>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 방금 휴지통으로 옮긴 문서. 그 알림이 떠 있는 동안만 되돌릴 수 있다.
  const [trashUndo, setTrashUndo] = useState<Note | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice === TRASHED_NOTICE ? 8000 : 5000);
    return () => window.clearTimeout(timer);
  }, [notice, trashUndo]);

  const [viewMode, setViewMode] = useState<ViewMode>(
    me.preferences?.editor_mode === 'split' ? 'split' : 'edit',
  );
  const [lease, setLease] = useState<EditLease | null>(null);
  const [leaseStatus, setLeaseStatus] = useState<LeaseStatus>('none');
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [proposalSubmitting, setProposalSubmitting] = useState(false);
  const [proposalRevision, setProposalRevision] = useState(0);
  const [submittedProposal, setSubmittedProposal] = useState<{
    noteId: string;
    version: number;
    title: string;
    body: string;
  } | null>(null);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  /** 편집기에 본문이 올라와 있는 문서. 그 전에는 입력도 저장도 받지 않는다. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [conflictResolving, setConflictResolving] = useState(false);
  const [conflictServer, setConflictServer] = useState<Note | null>(null);
  const [conflictServerError, setConflictServerError] = useState(false);

  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versions, setVersions] = useState<NoteVersion[]>([]);
  const [compareVersion, setCompareVersion] = useState<number | null>(null);

  const [linksPanelOpen, setLinksPanelOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const templates = useMemo(buildTemplates, [templatesOpen]);
  const [newApprovalRequired, setNewApprovalRequired] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [replaceQuery, setReplaceQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatchIndex, setFindMatchIndex] = useState(0);

  const [slashMenu, setSlashMenu] = useState<{
    open: boolean;
    query: string;
    from: number;
    to: number;
    activeIndex: number;
  }>({ open: false, query: '', from: 0, to: 0, activeIndex: 0 });

  const [byteMetaMap, setByteMetaMap] = useState<Record<string, ByteMeta>>({});

  // Refs for stable closures, CodeMirror integration, and leak-free lease management
  const titleInput = useRef<HTMLTextAreaElement>(null);
  const newNoteId = useRef<string | null>(null);
  const [selectionPos, setSelectionPos] = useState<number | null>(null);
  const closePopup = useCallback(() => {
    setSelectionPos(null);
    setSlashMenu(prev => prev.open ? { ...prev, open: false } : prev);
  }, []);
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompRef = useRef<Compartment>(new Compartment());
  const editableCompRef = useRef<Compartment>(new Compartment());
  const liveBlocksCompRef = useRef<Compartment>(new Compartment());
  const MIN_DOC_WIDTH = 520;
  const MAX_DOC_WIDTH = 1600;
  const DEFAULT_DOC_WIDTH = { narrow: 680, normal: 760, wide: MAX_DOC_WIDTH }[
    me.preferences?.editor_line_width ?? 'normal'
  ];
  // 직접 끌어 맞춘 너비. 없으면 설정값을 그대로 따른다.
  const [manualWidth, setDocWidth] = useState<number | null>(() => {
    try {
      const raw = Number(localStorage.getItem('syna:editor:width'));
      if (Number.isFinite(raw) && raw >= MIN_DOC_WIDTH && raw <= MAX_DOC_WIDTH) {
        return Math.round(raw);
      }
    } catch {}
    return null;
  });
  const docWidth = manualWidth ?? DEFAULT_DOC_WIDTH;
  const [resizingWidth, setResizingWidth] = useState(false);
  const writingPageRef = useRef<HTMLDivElement | null>(null);
  const docWidthRef = useRef(docWidth);
  docWidthRef.current = docWidth;

  const resetDocWidth = useCallback(() => {
    setDocWidth(null);
    try { localStorage.removeItem('syna:editor:width'); } catch {}
  }, []);

  const startWidthResize = useCallback(
    (side: 'left' | 'right', event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.detail >= 2) {
        resetDocWidth();
        return;
      }
      const pageEl = writingPageRef.current;
      const startX = event.clientX;
      const startWidth = pageEl ? Math.round(pageEl.getBoundingClientRect().width) : docWidthRef.current;
      const parentEl = pageEl?.parentElement;
      const parentMax = parentEl
        ? Math.max(MIN_DOC_WIDTH, Math.floor(parentEl.clientWidth - 16))
        : MAX_DOC_WIDTH;
      const maxAllowed = Math.min(MAX_DOC_WIDTH, parentMax);

      setResizingWidth(true);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'ew-resize';
      document.body.style.userSelect = 'none';

      let latest = startWidth;
      const onMove = (e: PointerEvent) => {
        const dx = e.clientX - startX;
        const delta = side === 'right' ? dx * 2 : -dx * 2;
        latest = Math.round(Math.max(MIN_DOC_WIDTH, Math.min(maxAllowed, startWidth + delta)));
        setDocWidth(latest);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        setResizingWidth(false);
        try { localStorage.setItem('syna:editor:width', String(latest)); } catch {}
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [],
  );
  const [livePreviewEnabled, setLivePreviewEnabled] = useState<boolean>(() => {
    if (me.preferences?.editor_mode === 'source') return false;
    try { return localStorage.getItem('syna:editor:live') !== '0'; } catch { return true; }
  });
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<EditorContextMenuState | null>(null);

  const headings = useMemo(() => {
    const out: Array<{ level: number; text: string; line: number }> = [];
    const lines = body.replace(/\r\n/g, '\n').split('\n');
    let inFence = false;
    lines.forEach((line, idx) => {
      if (/^\s*```/.test(line)) { inFence = !inFence; return; }
      if (inFence) return;
      const m = line.match(/^(#{1,4})\s+(.+)$/);
      if (m) out.push({ level: m[1].length, text: m[2].trim(), line: idx + 1 });
    });
    return out;
  }, [body]);
  const externalSyncRef = useRef(false);
  const importNewInputRef = useRef<HTMLInputElement | null>(null);
  const importReplaceInputRef = useRef<HTMLInputElement | null>(null);
  const optionsMenuRef = useRef<HTMLDetailsElement | null>(null);
  const outlinePanelRef = useRef<HTMLElement | null>(null);
  const linksPanelRef = useRef<HTMLDivElement | null>(null);
  const versionsPanelRef = useRef<HTMLDivElement | null>(null);
  const closeOptionsMenu = useCallback(() => {
    if (optionsMenuRef.current) optionsMenuRef.current.open = false;
  }, []);
  const jumpToExtras = useCallback((id: string) => {
    closeOptionsMenu();
    window.requestAnimationFrame(() => {
      const target = document.getElementById(id);
      if (!target) return;
      const details = target.closest('details');
      if (details) details.open = true;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target.focus({ preventScroll: true });
    });
  }, [closeOptionsMenu]);
  useEffect(() => {
    if (!versionsOpen) return;
    const frame = window.requestAnimationFrame(() => {
      versionsPanelRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      versionsPanelRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [versionsOpen]);

  useEffect(() => {
    if (!outlineOpen && !linksPanelOpen) return;
    if (outlineOpen) outlinePanelRef.current?.focus();
    else linksPanelRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (outlineOpen) setOutlineOpen(false);
      if (linksPanelOpen) setLinksPanelOpen(false);
      window.requestAnimationFrame(() => {
        optionsMenuRef.current?.querySelector<HTMLElement>('summary')?.focus();
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [outlineOpen, linksPanelOpen]);
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const el = optionsMenuRef.current;
      if (el && el.open && !el.contains(e.target as Node)) el.open = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && optionsMenuRef.current?.open) {
        optionsMenuRef.current.open = false;
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const selectedIdRef = useRef<string | null>(null);
  const selectedNoteRef = useRef<Note | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const detachRef = useRef<() => void>(() => {});
  const leaseRef = useRef<EditLease | null>(null);
  const titleRef = useRef('');
  const bodyRef = useRef('');
  const byteMetaMapRef = useRef<Record<string, ByteMeta>>({});
  const lastActivityRef = useRef<number>(Date.now());
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const saveActionRef = useRef<() => void>(() => {});
  const armAutosaveRef = useRef<(save: () => void) => void>(() => {});
  const onUserActivityRef = useRef<() => void>(() => {});
  const onUserEditRef = useRef<() => void>(() => {});
  const acquireLeaseInFlightRef = useRef<{
    noteId: string;
    promise: Promise<EditLease | null>;
  } | null>(null);
  const onDocChangeRef = useRef<(nextText: string, view: EditorView) => void>(() => {});
  const onSlashKeyRef = useRef<(key: string) => boolean>(() => false);
  const findShortcutRef = useRef<() => void>(() => {});
  const tabSizeRef = useRef<number>(2);

  const selectedNote = useMemo(
    () =>
      allNotes.find((n) => n.id === selectedId) ??
      notes.find((n) => n.id === selectedId) ??
      null,
    [allNotes, notes, selectedId],
  );

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    selectedNoteRef.current = selectedNote;
  }, [selectedNote]);

  useEffect(() => {
    leaseRef.current = lease;
  }, [lease]);

  useEffect(() => {
    titleRef.current = title;
  }, [title]);

  useEffect(() => {
    bodyRef.current = body;
  }, [body]);

  useEffect(() => {
    byteMetaMapRef.current = byteMetaMap;
  }, [byteMetaMap]);

  const canModifyCurrent = Boolean(
    selectedNote && selectedNote.can_edit && !selectedNote.trashed,
  );
  const editorEditable = Boolean(
    canModifyCurrent &&
      editingId === selectedNote?.id &&
      !loadingBody &&
      (selectedNote?.approval_required ||
        leaseStatus === 'active' ||
        leaseStatus === 'idle_released' ||
        leaseStatus === 'none' ||
        leaseStatus === 'acquiring'),
  );

  const togglePreviewTaskAtIndex = useCallback(
    (taskIndex: number) => {
      if (!editorEditable) return;
      let count = 0;
      let inFence = false;
      const lines = bodyRef.current.replace(/\r\n/g, '\n').split('\n');
      let changed = false;
      const next = lines.map((line) => {
        if (/^\s*```/.test(line)) { inFence = !inFence; return line; }
        if (inFence) return line;
        const m = line.match(/^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\]\s.*)$/);
        if (!m) return line;
        if (count++ === taskIndex) {
          changed = true;
          return `${m[1]}${m[2] === ' ' ? 'x' : ' '}${m[3]}`;
        }
        return line;
      });
      if (!changed) return;
      const updated = next.join('\n');
      const view = viewRef.current;
      if (view) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: updated },
          userEvent: 'input.checkbox',
        });
      } else {
        bodyRef.current = updated;
        setBody(updated);
        if (sessionRef.current) sessionRef.current.touched = true;
        onUserEditRef.current();
        armAutosaveRef.current(() => saveActionRef.current());
      }
    },
    [editorEditable],
  );

  const currentByteMeta = selectedNote ? byteMetaMap[selectedNote.id] : undefined;
  const isUntouchedImportedBytes = Boolean(
    currentByteMeta?.rawBytes && body === currentByteMeta.originalNormalized,
  );

  const serverNormalizedBody = useMemo(
    () => (selectedNote ? analyzeTextFormat(selectedNote.body).text : ''),
    [selectedNote],
  );

  const isDirty = Boolean(
    selectedNote &&
      (title !==
        (submittedProposal?.noteId === selectedNote.id &&
        submittedProposal.version === selectedNote.version
          ? submittedProposal.title
          : selectedNote.title) ||
        body !==
          (submittedProposal?.noteId === selectedNote.id &&
          submittedProposal.version === selectedNote.version
            ? analyzeTextFormat(submittedProposal.body).text
            : serverNormalizedBody)),
  );

  const wikiLookup = useMemo(() => buildWikiLookup(allNotes), [allNotes]);
  const wikiLookupRef = useRef(wikiLookup);
  wikiLookupRef.current = wikiLookup;

  const outgoingLinks = useMemo(() => extractWikiLinks(body), [body]);

  const backlinks = useMemo<BacklinkEntry[]>(() => {
    if (!selectedNote) return [];
    const targetTitle = selectedNote.title.trim().toLowerCase();
    const targetId = selectedNote.id;
    const list: BacklinkEntry[] = [];

    for (const candidate of allNotes) {
      if (candidate.id === selectedNote.id || candidate.trashed) continue;
      const links = extractWikiLinks(candidate.body);
      const matched = links.some(
        (l) => l.target.toLowerCase() === targetTitle || l.target === targetId,
      );
      if (!matched) continue;

      const lines = candidate.body.replace(/\r\n/g, '\n').split('\n');
      const hitLine =
        lines.find((ln) => {
          const lower = ln.toLowerCase();
          return (
            lower.includes(`[[${targetTitle}]]`) ||
            lower.includes(`[[${targetTitle}|`) ||
            ln.includes(`[[${targetId}`)
          );
        }) ?? lines[0] ?? '';

      list.push({
        note: candidate,
        snippet: hitLine.trim().slice(0, 120),
      });
    }
    return list;
  }, [allNotes, selectedNote]);

  const filteredSlashItems = useMemo(() => {
    const q = slashMenu.query.trim().toLowerCase();
    if (!q) return SLASH_ITEMS;
    return SLASH_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q),
    );
  }, [slashMenu.query]);

  const visibleSidebarNotes = useMemo(() => {
    return notes.filter((n) => {
      if (sidebarTab === 'trash') return n.trashed;
      if (sidebarTab === 'shared') return !n.trashed && !n.owner;
      return !n.trashed;
    });
  }, [notes, sidebarTab]);

  const sidebarCounts = useMemo(() => {
    let active = 0;
    let shared = 0;
    let trash = 0;
    for (const n of notes) {
      if (n.trashed) trash += 1;
      else {
        active += 1;
        if (!n.owner) shared += 1;
      }
    }
    return { active, shared, trash };
  }, [notes]);

  const findMatches = useMemo(() => {
    if (!findOpen || !findQuery) return [];
    const haystack = findCaseSensitive ? body : body.toLowerCase();
    const needle = findCaseSensitive ? findQuery : findQuery.toLowerCase();
    const matches: { from: number; to: number }[] = [];
    if (!needle) return matches;
    let pos = 0;
    while (pos <= haystack.length) {
      const idx = haystack.indexOf(needle, pos);
      if (idx === -1) break;
      matches.push({ from: idx, to: idx + needle.length });
      pos = idx + Math.max(1, needle.length);
      if (matches.length >= 2000) break;
    }
    return matches;
  }, [body, findOpen, findQuery, findCaseSensitive]);

  useEffect(() => {
    if (!findOpen) return;
    const frame = requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [findOpen]);

  const currentConflictRaw = selectedNote ? drafts[`${CONFLICT_PREFIX}${selectedNote.id}`] : undefined;
  const currentConflict = useMemo(() => {
    if (!selectedNote || !currentConflictRaw) return null;
    return parseConflictDraft(currentConflictRaw, selectedNote.title);
  }, [selectedNote, currentConflictRaw]);

  useEffect(() => {
    if (!selectedNote || !currentConflictRaw) {
      setConflictServer(null);
      setConflictServerError(false);
      return;
    }
    let cancelled = false;
    setConflictServer(null);
    setConflictServerError(false);
    void api<Note>(`/notes/${encodeURIComponent(selectedNote.id)}`)
      .then((fresh) => {
        if (!cancelled && selectedIdRef.current === fresh.id) setConflictServer(fresh);
      })
      .catch(() => {
        if (!cancelled) setConflictServerError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [Boolean(currentConflictRaw), selectedNote?.id, selectedNote?.version]);

  const syncEditorContent = useCallback((nextText: string) => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === nextText) return;
    externalSyncRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: nextText },
        annotations: Transaction.addToHistory.of(false),
      });
    } finally {
      externalSyncRef.current = false;
    }
  }, []);

  const clearLeaseTimers = useCallback(() => {
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
    if (idleTimerRef.current) {
      clearInterval(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  const releaseLeaseApi = useCallback(async (noteId: string, targetLease: EditLease) => {
    try {
      await api(
        `/notes/${encodeURIComponent(noteId)}/edit-leases/${encodeURIComponent(targetLease.id)}`,
        'DELETE',
        undefined,
        { 'X-Edit-Lease': `${targetLease.id}:${targetLease.fencing}` },
      );
    } catch {
      // Best-effort release
    }
  }, []);

  // 화면에 있는 세션의 글은 editor ref에, 화면을 떠난 세션의 글은 세션에 있다.
  const textOf = useCallback(
    (s: Session) =>
      s === sessionRef.current
        ? { title: titleRef.current, body: bodyRef.current }
        : { title: s.title, body: s.body },
    [],
  );

  const storageBodyOf = useCallback((noteId: string, text: string) => {
    const meta = byteMetaMapRef.current[noteId];
    return meta ? formatTextForStorage(text, meta.hasBom, meta.lineEnding) : text;
  }, []);

  const differsFromBase = useCallback(
    (s: Session) => {
      const mine = textOf(s);
      return (
        (mine.title.trim() || s.base.title) !== s.base.title ||
        storageBodyOf(s.base.id, mine.body) !== s.base.body
      );
    },
    [textOf, storageBodyOf],
  );

  const recoveryDraftOf = useCallback((noteId: string) => {
    const raw = draftsRef.current[`${CONFLICT_PREFIX}${noteId}`];
    return raw ? parseConflictDraft(raw, '') : null;
  }, []);

  const saveConflictDraft = useCallback(
    async (noteId: string, copy: ConflictPayload, openPanel: boolean) => {
      // 로그아웃한 뒤 늦게 온 저장이 다른 계정의 초안에 쓰지 않게 한다.
      if (!mayKeepLocalText(me.id)) return false;
      const target = `${CONFLICT_PREFIX}${noteId}`;
      const serialized = serializeConflictDraft(copy);
      draftsRef.current = { ...draftsRef.current, [target]: serialized };
      setDrafts((prev) => ({ ...prev, [target]: serialized }));
      if (openPanel && selectedIdRef.current === noteId) {
        setConflictOpen(!window.matchMedia('(max-width: 900px)').matches);
      }
      try {
        await api('/drafts', 'PUT', { target, body: serialized });
        return true;
      } catch (err) {
        setError(
          `복구 초안을 서버에 저장하지 못해 이 브라우저에만 보관했습니다: ${err instanceof Error ? err.message : '알 수 없는 오류'}`,
        );
        return false;
      }
    },
    [me.id],
  );

  const removeDraft = useCallback(async (noteId: string) => {
    const target = `${CONFLICT_PREFIX}${noteId}`;
    // 요청 중에 다른 저장이 지운 초안을 다시 읽지 않도록 상태에서 먼저 뺀다(draftsRef는 렌더마다 상태를 따른다).
    const removed = draftsRef.current[target];
    const without = (all: Record<string, string>) => {
      const { [target]: _gone, ...rest } = all;
      return rest;
    };
    draftsRef.current = without(draftsRef.current);
    setDrafts(without);
    try {
      await api('/drafts', 'PUT', { target, body: '' });
    } catch (err) {
      if (removed) {
        draftsRef.current = { ...draftsRef.current, [target]: removed };
        setDrafts((prev) => ({ ...prev, [target]: removed }));
      }
      throw err;
    }
    if (selectedIdRef.current === noteId) setConflictOpen(false);
  }, []);

  /** 문서에 저장했거나 사용자가 해결한 글 하나를 뺀다. 그 아래의 앞 초안은 남는다. */
  const settleRecovery = useCallback(
    // 저장 성공과 사용자의 해결이 겹쳐도 서로가 지운 글을 되살리지 않게 문서별로 차례대로 한다.
    (noteId: string, done: Recovery) => enqueueSave(`recovery:${noteId}`, async () => {
      const local = readUnsaved(me.id, noteId);
      const draft = recoveryDraftOf(noteId);
      if (!holdsRecovery(local, done) && !holdsRecovery(draft, done)) return;
      const rest = stackRecovery(dropRecovery(local, done), dropRecovery(draft, done));
      if (!rest) {
        clearUnsaved(me.id, noteId);
        if (draft) await removeDraft(noteId);
      } else if (await saveConflictDraft(noteId, rest, false)) {
        clearUnsaved(me.id, noteId);
      } else {
        writeUnsaved(me.id, noteId, rest);
      }
    }),
    [me.id, recoveryDraftOf, removeDraft, saveConflictDraft],
  );

  const recoveryOf = useCallback(
    (s: Session): ConflictPayload => {
      const mine = textOf(s);
      const copy: ConflictPayload = {
        title: mine.title,
        body: mine.body,
        baseVersion: s.base.version,
        savedAt: new Date().toISOString(),
        writer: s.key,
      };
      return stackRecovery(copy, readUnsaved(me.id, s.base.id), recoveryDraftOf(s.base.id))!;
    },
    [me.id, textOf, recoveryDraftOf],
  );

  /** 문서에 저장하지 못한 글을 남긴다. 'draft'는 서버 복구 초안까지 만든다. */
  const keepUnsaved = useCallback(
    async (s: Session, where: 'browser' | 'draft', openPanel = false) => {
      const copy = recoveryOf(s);
      writeUnsaved(me.id, s.base.id, copy);
      if (where === 'draft') await saveConflictDraft(s.base.id, copy, openPanel);
    },
    [me.id, recoveryOf, saveConflictDraft],
  );

  /** 문서에 저장됐으므로 이 세션이 만든 복구본만 지운다. */
  const clearOwnRecovery = useCallback(
    async (s: Session) => {
      await settleRecovery(s.base.id, { title: '', body: '', baseVersion: 0, savedAt: '', writer: s.key })
        .catch(() => {});
    },
    [settleRecovery],
  );

  // Release active edit lease immediately on tab close/reload using keepalive fetch
  useEffect(() => {
    const unsaved = () => {
      const s = sessionRef.current;
      return s && s.touched && mayKeepLocalText(me.id) && differsFromBase(s) ? s : null;
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!unsaved()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onPageHide = () => {
      const s = unsaved();
      if (s && !s.base.approval_required) void keepUnsaved(s, 'browser');
      const held = leaseRef.current;
      const nid = selectedIdRef.current;
      if (!held || !nid) return;
      leaseRef.current = null;
      void fetch(
        `/api/v1/notes/${encodeURIComponent(nid)}/edit-leases/${encodeURIComponent(held.id)}`,
        {
          method: 'DELETE',
          keepalive: true,
          headers: {
            'X-SynaLogue': '1',
            'X-Edit-Lease': `${held.id}:${held.fencing}`,
          },
        },
      ).catch(() => {});
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [me.id, differsFromBase, keepUnsaved]);

  const fetchDrafts = useCallback(async () => {
    try {
      const list = await api<DraftRecord[]>('/drafts');
      const map: Record<string, string> = {};
      for (const item of list ?? []) {
        if (item.target && item.body) {
          map[item.target] = item.body;
        }
      }
      setDrafts(map);
    } catch {
      // Drafts fetch is non-blocking on initial render
    }
  }, []);

  const load = useCallback(
    async (qOverride?: string) => {
      const query = qOverride !== undefined ? qOverride : searchQ;
      setLoadingList(true);
      setError(null);
      const hydrateCached = (items: Note[]): Note[] =>
        items.map((item) => {
          if (item.body_loaded !== false) {
            loadedBodiesRef.current.set(item.id, { version: item.version, body: item.body });
            return item;
          }
          const cached = loadedBodiesRef.current.get(item.id);
          if (cached && cached.version === item.version) {
            return { ...item, body: cached.body, body_loaded: true };
          }
          return item;
        });

      try {
        const fetched = await api<Note[]>(`/notes?summary=1&q=${encodeURIComponent(query)}`);
        const safeList = hydrateCached(Array.isArray(fetched) ? fetched : []);
        setNotes(safeList);

        if (query.trim() === '') {
          setAllNotes(safeList);
        } else {
          try {
            const full = await api<Note[]>('/notes?summary=1&q=');
            if (Array.isArray(full)) setAllNotes(hydrateCached(full));
          } catch {
            // Keep prior allNotes if full fetch fails
          }
        }
        await fetchDrafts();

        setSelectedId((prev) => {
          if (prev && safeList.some((n) => n.id === prev)) return prev;
          const requested = location.hash.split("/")[1];
          if (!prev && safeList.some(n => n.id === requested)) return requested;
          const firstActive = safeList.find((n) => !n.trashed);
          return prev ?? firstActive?.id ?? safeList[0]?.id ?? null;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : '문서 목록을 불러오지 못했습니다.');
      } finally {
        setLoadingList(false);
      }
    },
    [searchQ, fetchDrafts],
  );

  // Initial load
  useEffect(() => {
    void load('');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync note selection when clicking recent docs in sidebar while on #문서
  useEffect(() => {
    const onHash = () => {
      const parts = safeDecode(location.hash.slice(1)).split('/');
      if (parts[0] === '문서' && parts[1]) setSelectedId(parts[1]);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Debounced sidebar search
  const handleSearchChange = (value: string) => {
    setSearchQ(value);
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => {
      void load(value);
    }, 280);
  };

  const acquireLease = useCallback(
    async (note: Note): Promise<EditLease | null> => {
      if (!note.can_edit || note.trashed || note.approval_required) {
        setLease(null);
        setLeaseStatus(note.approval_required && note.can_edit && !note.trashed ? 'proposal_mode' : 'none');
        return null;
      }

      if (leaseRef.current && selectedIdRef.current === note.id) {
        return leaseRef.current;
      }

      const inFlight = acquireLeaseInFlightRef.current;
      if (inFlight?.noteId === note.id) {
        return inFlight.promise;
      }

      setLeaseStatus('acquiring');
      const reqPromise = (async (): Promise<EditLease | null> => {
        try {
          const acquired = await api<EditLease>(
            `/notes/${encodeURIComponent(note.id)}/edit-leases`,
            'POST',
            {},
          );

          // 그사이 문서를 떠났으면 돌려준다. 떠난 세션의 저장은 따로 잠근다.
          if (sessionRef.current?.base.id !== note.id) {
            await releaseLeaseApi(note.id, acquired);
            return null;
          }

          leaseRef.current = acquired;
          setLease(acquired);
          setLeaseStatus('active');
          lastActivityRef.current = Date.now();

          if (acquired.version > sessionRef.current.base.version) {
            setNotice(`서버에 더 최신 버전(v${acquired.version})이 있어 문서를 새로 불러옵니다.`);
            void load();
          }
          return acquired;
        } catch (err) {
          if (selectedIdRef.current === note.id) {
            setLease(null);
            setLeaseStatus('error');
            setError(
              `편집 잠금 획득 실패: ${err instanceof Error ? err.message : '다른 사용자가 편집 중일 수 있습니다.'}`,
            );
          }
          return null;
        } finally {
          if (acquireLeaseInFlightRef.current?.noteId === note.id) {
            acquireLeaseInFlightRef.current = null;
          }
        }
      })();

      acquireLeaseInFlightRef.current = {
        noteId: note.id,
        promise: reqPromise,
      };
      return reqPromise;
    },
    [load, releaseLeaseApi],
  );

  const leaseFor = useCallback(
    async (s: Session, note: Note): Promise<EditLease | null> => {
      if (sessionRef.current === s) {
        const held = leaseRef.current ?? (await acquireLease(note));
        if (held || sessionRef.current === s) return held;
      }
      // 화면을 떠난 세션: 진행 중이던 획득이 정리된 뒤 직접 잠근다.
      const inFlight = acquireLeaseInFlightRef.current;
      if (inFlight?.noteId === note.id) await inFlight.promise;
      s.lease ??= await api<EditLease>(
        `/notes/${encodeURIComponent(note.id)}/edit-leases`,
        'POST',
        {},
      );
      return s.lease;
    },
    [acquireLease],
  );

  /** 세션 하나를 그 세션의 문서·기준 버전에 저장한다. 저장됐으면 true. */
  const saveSession = useCallback(
    async (s: Session, manual: boolean): Promise<boolean> => {
      const noteId = s.base.id;
      const active = () => sessionRef.current === s;
      if (!mayKeepLocalText(me.id)) return false;
      // 떠났고 남은 변경이 없는 세션(새로 읽은 본문으로 교체된 것 포함)은 아무것도 쓰지 않는다.
      if (!active() && !s.touched) return true;
      // 권한·휴지통 같은 상태는 목록의 최신값을, 내용과 버전은 세션의 기준을 쓴다.
      const flags = active() && selectedNoteRef.current?.id === noteId ? selectedNoteRef.current : s.base;
      const note: Note = { ...flags, title: s.base.title, body: s.base.body, version: s.base.version };
      const releaseHeld = () => {
        const held = leaseRef.current;
        if (!active() || !held) return;
        leaseRef.current = null;
        setLease(null);
        setLeaseStatus('none');
        void releaseLeaseApi(noteId, held);
      };

      if (!note.can_edit || note.trashed) {
        if (!active() && differsFromBase(s)) await keepUnsaved(s, 'draft');
        return false;
      }

      const sent = textOf(s);
      if ((!manual || sent.title.trim()) && !differsFromBase(s)) {
        s.touched = false;
        await clearOwnRecovery(s);
        if (active()) {
          setSaveStatus('saved');
          if (manual) {
            releaseHeld();
            setNotice(`변경된 내용이 없습니다 (v${note.version}).`);
          }
        }
        return true;
      }

      if (s.conflicted) {
        if (active()) setSaveStatus('error');
        if (s.touched) await keepUnsaved(s, 'draft', manual);
        if (manual && active()) {
          setNotice('서버 문서가 바뀌었습니다. 충돌 복구 초안을 비교해 해결해 주세요.');
        }
        return false;
      }

      const storageBody = storageBodyOf(noteId, sent.body);
      const unchangedSince = () => {
        const now = textOf(s);
        return now.title === sent.title && now.body === sent.body;
      };

      // Approval-required notes submit proposals manually, no edit lease
      if (note.approval_required) {
        if (!manual) return false;
        setProposalSubmitting(true);
        setError(null);
        try {
          await api(`/notes/${encodeURIComponent(noteId)}/proposals`, 'POST', {
            title: sent.title,
            body: storageBody,
            version: note.version,
          });
          if (unchangedSince()) {
            s.touched = false;
            await clearOwnRecovery(s);
          }
          setSaveStatus('saved');
          setLastSavedAt(new Date().toLocaleTimeString('ko-KR'));
          setSubmittedProposal({
            noteId,
            version: note.version,
            title: sent.title,
            body: sent.body,
          });
          setNotice('변경 제안이 제출되었습니다. 문서 소유자의 승인 후 반영됩니다.');
          setProposalRevision((v) => v + 1);
          void load();
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '변경 제안 제출에 실패했습니다.';
          setError(msg);
          setSaveStatus('error');
          if (isConflictError(err)) {
            await keepUnsaved(s, 'draft', true);
            void load();
          }
          return false;
        } finally {
          setProposalSubmitting(false);
        }
      }

      let activeLease: EditLease | null = null;
      try {
        activeLease = await leaseFor(s, note);
      } catch (err) {
        setError(
          `"${note.title}" 문서의 편집 잠금을 얻지 못했습니다: ${err instanceof Error ? err.message : '알 수 없는 오류'}`,
        );
      }
      if (!activeLease) {
        if (active()) setSaveStatus('error');
        await keepUnsaved(s, 'draft', true);
        return false;
      }

      if (active()) {
        setSaveStatus('saving');
        setError(null);
      }
      try {
        const updated = await api<Note>(
          `/notes/${encodeURIComponent(noteId)}`,
          'PUT',
          // 제목을 비운 채로는 저장이 거절되므로, 자동 저장은 이전 제목으로 본문을 지킨다.
          { title: !manual && !sent.title.trim() ? note.title : sent.title, body: storageBody },
          {
            'If-Match': String(note.version),
            'X-Edit-Lease': `${activeLease.id}:${activeLease.fencing}`,
            'Idempotency-Key': newIdempotencyKey(),
          },
        );

        const mergedUpdated: Note = {
          ...note,
          ...updated,
          body_loaded: true,
          vault_path: updated.vault_path ?? note.vault_path ?? null,
        };
        s.base = mergedUpdated;
        loadedBodiesRef.current.set(mergedUpdated.id, {
          version: mergedUpdated.version,
          body: mergedUpdated.body,
        });
        setNotes((prev) => prev.map((n) => (n.id === mergedUpdated.id ? mergedUpdated : n)));
        setAllNotes((prev) => prev.map((n) => (n.id === mergedUpdated.id ? mergedUpdated : n)));
        if (active()) selectedNoteRef.current = mergedUpdated;

        setByteMetaMap((prev) => {
          const existing = prev[updated.id];
          if (!existing) return prev;
          const analyzed = analyzeTextFormat(updated.body);
          return {
            ...prev,
            [updated.id]: {
              ...existing,
              rawBytes:
                existing.rawBytes && analyzed.text === existing.originalNormalized
                  ? existing.rawBytes
                  : null,
            },
          };
        });

        if (unchangedSince()) {
          s.touched = false;
          await clearOwnRecovery(s);
        }
        window.dispatchEvent(new Event('profile-updated'));
        if (active()) {
          setLastSavedAt(new Date().toLocaleTimeString('ko-KR'));
          const stillDirty =
            titleRef.current !== updated.title ||
            bodyRef.current !== analyzeTextFormat(updated.body).text;
          setSaveStatus(stillDirty ? 'dirty' : 'saved');
          if (manual) {
            if (!stillDirty) releaseHeld();
            setNotice(`저장되었습니다 (v${updated.version}).`);
          }
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '저장에 실패했습니다.';
        const conflicted = isConflictError(err);
        // 서버가 다른 버전이다. 새로 읽어 조용히 바꾸지 않고, 사용자가 해결할 때까지 멈춘다.
        if (/버전이 충돌/.test(msg)) s.conflicted = true;
        const wasActive = active();
        if (wasActive) {
          setError(msg);
          setSaveStatus('error');
        } else {
          setError(`"${note.title}" 문서를 저장하지 못해 복구 초안으로 보관했습니다: ${msg}`);
        }
        await keepUnsaved(s, conflicted || !wasActive ? 'draft' : 'browser', true);
        if (conflicted && active()) {
          if (msg.includes('잠금')) releaseHeld();
          setNotice('버전 충돌 또는 잠금 오류가 감지되어 복구 초안으로 안전하게 백업했습니다.');
          void load();
        }
        return false;
      }
    },
    [
      me.id,
      clearOwnRecovery,
      differsFromBase,
      keepUnsaved,
      leaseFor,
      load,
      releaseLeaseApi,
      storageBodyOf,
      textOf,
    ],
  );

  // 같은 문서의 저장은 앞 저장이 끝난 뒤에 실행되고, 그때의 최신 글을 보낸다.
  const performSave = useCallback(
    (manual = false): Promise<boolean> => {
      const s = sessionRef.current;
      if (!s) return Promise.resolve(false);
      return enqueueSave(s.base.id, () => saveSession(s, manual));
    },
    [saveSession],
  );

  useEffect(
    () =>
      registerFlush(async () => {
        const s = sessionRef.current;
        if (!s || !s.touched || !differsFromBase(s)) return;
        if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
        // 저장 요청이 끝나지 않아도 남도록 먼저 적는다. 승인 필요 문서는 복구 초안으로만 남긴다.
        await keepUnsaved(s, 'browser');
        if (!s.base.approval_required) await performSave();
      }),
    [differsFromBase, keepUnsaved, performSave],
  );

  // 5는 DB 기본값이자 "기본"이다: 입력을 멈춘 뒤 저장한다. 다른 값은 고른 간격이며,
  // 계속 입력해도 첫 미저장 입력부터 그 시간 안에 저장한다.
  const autosaveSec = me.preferences?.editor_auto_save_sec ?? 5;
  const autosaveSecRef = useRef<number>(autosaveSec);
  autosaveSecRef.current = autosaveSec;
  const armAutosave = useCallback((save: () => void) => {
    const interval = autosaveSecRef.current !== 5;
    if (autosaveTimerRef.current) {
      if (interval) return;
      clearTimeout(autosaveTimerRef.current);
    }
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      save();
    }, interval ? autosaveSecRef.current * 1000 : AUTOSAVE_DEBOUNCE_MS);
  }, []);

  armAutosaveRef.current = armAutosave;

  const scheduleAutosave = useCallback(() => {
    const note = selectedNoteRef.current;
    if (!note || !note.can_edit || note.trashed) return;
    if (sessionRef.current) sessionRef.current.touched = true;
    if (note.approval_required) {
      setSaveStatus('proposal_pending');
      return;
    }
    setSaveStatus('dirty');
    armAutosave(() => void performSave());
  }, [armAutosave, performSave]);

  const rememberNote = useCallback((note: Note) => {
    loadedBodiesRef.current.set(note.id, { version: note.version, body: note.body });
    setNotes((prev) => prev.map((n) => (n.id === note.id ? note : n)));
    setAllNotes((prev) => prev.map((n) => (n.id === note.id ? note : n)));
  }, []);

  /** 본문을 편집기에 올리고, 그 본문의 문서·버전에 묶인 새 세션을 시작한다. */
  const adopt = useCallback(
    (note: Note) => {
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      // 교체되는 세션은 더는 새로 저장하지 않는다. 진행 중인 저장이 옛 글을 복구 초안으로
      // 남기지 않도록 지금의 글을 세션에 옮겨 둔다.
      const replaced = sessionRef.current;
      if (replaced) {
        replaced.title = titleRef.current;
        replaced.body = bodyRef.current;
        replaced.touched = false;
      }

      const analyzed = analyzeTextFormat(note.body);
      const pending = readUnsaved(me.id, note.id);
      const alreadySaved =
        pending &&
        pending.title === note.title &&
        analyzeTextFormat(pending.body).text === analyzed.text;
      // 같은 버전에서 만든 복구본은 남의 변경을 덮지 않으므로 이어서 저장한다.
      const restore =
        pending &&
        !alreadySaved &&
        pending.writer &&
        pending.baseVersion === note.version &&
        note.can_edit &&
        !note.trashed &&
        !note.approval_required
          ? pending
          : null;
      const session: Session = {
        base: note,
        title: restore?.title ?? note.title,
        body: restore?.body ?? analyzed.text,
        touched: Boolean(restore),
        conflicted: false,
        key: restore?.writer ?? newIdempotencyKey(),
        lease: null,
      };
      sessionRef.current = session;
      titleRef.current = session.title;
      bodyRef.current = session.body;
      setTitle(session.title);
      setBody(session.body);
      syncEditorContent(session.body);
      setEditingId(note.id);

      // Record format metadata, keeping imported raw bytes while they still match
      setByteMetaMap((prev) => {
        const held = prev[note.id];
        if (
          held &&
          held.originalNormalized === analyzed.text &&
          held.hasBom === analyzed.hasBom &&
          held.lineEnding === analyzed.lineEnding
        ) {
          return prev;
        }
        return {
          ...prev,
          [note.id]: {
            rawBytes: new TextEncoder().encode(note.body),
            originalNormalized: analyzed.text,
            hasBom: analyzed.hasBom,
            lineEnding: analyzed.lineEnding,
          },
        };
      });

      if (restore) {
        setNotice('저장되지 않았던 입력을 복원했습니다.');
        scheduleAutosave();
        return;
      }
      setSaveStatus('saved');
      if (!pending) return;
      const draft = recoveryDraftOf(note.id);
      if (alreadySaved) {
        void settleRecovery(note.id, pending).catch(() => {});
      } else if (draft?.body !== pending.body) {
        // 서버가 그사이 바뀌었다. 덮어쓰지 않고 복구 초안으로 보여 준다.
        const copy = stackRecovery(pending, draft)!;
        writeUnsaved(me.id, note.id, copy);
        void saveConflictDraft(note.id, copy, true);
      }
    },
    [me.id, recoveryDraftOf, settleRecovery, saveConflictDraft, scheduleAutosave, syncEditorContent],
  );

  /** 문서를 떠날 때(전환·화면 이동)의 유일한 경로. 남은 변경은 여기서 저장한다. */
  detachRef.current = () => {
    const s = sessionRef.current;
    if (!s) return;
    s.title = titleRef.current;
    s.body = bodyRef.current;
    sessionRef.current = null;
    setEditingId(null);
    const noteId = s.base.id;
    s.lease = leaseRef.current;
    leaseRef.current = null;
    if (s.touched && !s.base.approval_required) {
      // 전송 중에 탭이 닫혀도 남도록 먼저 적어 둔다.
      if (differsFromBase(s)) void keepUnsaved(s, 'browser');
      void enqueueSave(noteId, () => saveSession(s, false));
    }
    void enqueueSave(noteId, async () => {
      const held = s.lease;
      s.lease = null;
      if (held) await releaseLeaseApi(noteId, held);
    });
  };

  // Manage lease lifecycle when switching notes
  useEffect(() => {
    clearLeaseTimers();
    setVersions([]);
    setCompareVersion(null);
    setVersionsOpen(false);
    setSlashMenu((prev) => (prev.open ? { ...prev, open: false } : prev));

    const note = selectedNote;
    if (!note) {
      setTitle('');
      setBody('');
      syncEditorContent('');
      setLease(null);
      setLeaseStatus('none');
      setSaveStatus('saved');
      return;
    }

    leaseRef.current = null;
    setLease(null);
    setLeaseStatus(
      note.can_edit && !note.trashed && note.approval_required ? 'proposal_mode' : 'none',
    );
    setLastSavedAt(null);

    let cancelled = false;
    const cleanup = () => {
      cancelled = true;
      setLoadingBody(false);
      clearLeaseTimers();
      detachRef.current();
    };

    // 저장 중인 문서는 목록의 본문이 낡았으므로, 저장이 끝난 뒤 다시 읽는다.
    const saving = pendingSave(note.id);
    if (note.body_loaded === false || saving) {
      setTitle(note.title);
      setBody('');
      syncEditorContent('');
      setLoadingBody(true);
      setSaveStatus('saved');
      void Promise.resolve(saving)
        .then(() => api<Note>(`/notes/${encodeURIComponent(note.id)}`))
        .then((fullNote) => {
          if (cancelled || selectedIdRef.current !== note.id) return;
          const hydrated: Note = { ...note, ...fullNote, body_loaded: true };
          selectedNoteRef.current = hydrated;
          rememberNote(hydrated);
          adopt(hydrated);
        })
        .catch((err) => {
          if (cancelled || selectedIdRef.current !== note.id) return;
          // 다시 읽지 못해도 가진 본문이 있으면 편집을 잇는다. 낡았다면 서버가 저장을 거절한다.
          const held = selectedNoteRef.current;
          if (held?.id === note.id && held.body_loaded !== false) adopt(held);
          setError(err instanceof Error ? err.message : '문서 본문을 불러오지 못했습니다.');
        })
        .finally(() => {
          if (!cancelled) setLoadingBody(false);
        });
      return cleanup;
    }

    setLoadingBody(false);
    adopt(note);
    const hasConflict = Boolean(drafts[`${CONFLICT_PREFIX}${note.id}`]);
    setConflictOpen(hasConflict && !window.matchMedia('(max-width: 900px)').matches);
    return cleanup;
  }, [selectedNote?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 목록 갱신으로 더 새 버전이 보이면: 손대지 않은 편집기는 새로 읽고, 손댄 편집기는 저장을 멈춘다.
  useEffect(() => {
    const s = sessionRef.current;
    if (!s || !selectedNote || s.base.id !== selectedNote.id) return;
    const { id, version } = selectedNote;
    if (s.conflicted || version <= s.base.version) return;
    void (async () => {
      await pendingSave(id); // 버전을 올린 것이 진행 중인 내 저장일 수 있다.
      if (sessionRef.current !== s || version <= s.base.version) return;
      const fresh = await api<Note>(`/notes/${encodeURIComponent(id)}`);
      if (sessionRef.current !== s || s.conflicted || fresh.version <= s.base.version) return;
      const mine = { title: titleRef.current, body: bodyRef.current };
      const matches = (title: string, body: string) =>
        mine.title === title && mine.body === analyzeTextFormat(body).text;
      const nothingToLose =
        !s.touched ||
        matches(fresh.title, fresh.body) ||
        matches(s.base.title, s.base.body) ||
        (submittedProposal?.noteId === id && matches(submittedProposal.title, submittedProposal.body));
      if (nothingToLose) {
        const hydrated: Note = { ...selectedNote, ...fresh, body_loaded: true };
        selectedNoteRef.current = hydrated;
        rememberNote(hydrated);
        adopt(hydrated);
        return;
      }
      s.conflicted = true;
      setSaveStatus('error');
      setNotice('서버 문서가 바뀌어 저장을 멈췄습니다. 입력한 내용은 복구 초안에 보관합니다.');
      await keepUnsaved(s, 'draft', true);
    })().catch(() => {
      // 읽지 못해도 저장은 이전 버전 기준이라 서버가 거절한다.
    });
  }, [selectedNote?.id, selectedNote?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  // Heartbeat (18s) & Idle release (10min) timers while lease is active
  useEffect(() => {
    if (!lease || !selectedNote || selectedNote.approval_required) return;

    const noteId = selectedNote.id;

    heartbeatTimerRef.current = setInterval(() => {
      const currentLease = leaseRef.current;
      if (!currentLease || selectedIdRef.current !== noteId) return;
      void api(
        `/notes/${encodeURIComponent(noteId)}/edit-leases/${encodeURIComponent(currentLease.id)}`,
        'PATCH',
        undefined,
        { 'X-Edit-Lease': `${currentLease.id}:${currentLease.fencing}` },
      ).catch(async (err) => {
        setLease(null);
        leaseRef.current = null;
        setLeaseStatus('error');
        setError(
          `편집 잠금 갱신 실패: ${err instanceof Error ? err.message : '잠금이 만료되었습니다.'}`,
        );
        const s = sessionRef.current;
        if (s?.base.id === noteId && s.touched && differsFromBase(s)) {
          await keepUnsaved(s, 'draft', true);
        }
      });
    }, HEARTBEAT_MS);

    idleTimerRef.current = setInterval(() => {
      const currentLease = leaseRef.current;
      if (!currentLease || selectedIdRef.current !== noteId) return;
      if (Date.now() - lastActivityRef.current >= IDLE_RELEASE_MS) {
        const releaseIdle = async () => {
          const s = sessionRef.current;
          if (s?.base.id === noteId && s.touched && differsFromBase(s)) await performSave();
          const latestLease = leaseRef.current;
          if (latestLease) {
            leaseRef.current = null;
            setLease(null);
            await releaseLeaseApi(noteId, latestLease);
          }
          setLeaseStatus('idle_released');
          setNotice(
            '10분 동안 입력이 없어 편집 잠금을 자동 해제했습니다. 편집을 재개하면 자동으로 다시 획득합니다.',
          );
        };
        void releaseIdle();
      }
    }, 10_000);

    return () => {
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
      if (idleTimerRef.current) {
        clearInterval(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [lease, selectedNote?.id, selectedNote?.approval_required, performSave, releaseLeaseApi, differsFromBase, keepUnsaved]);

  // Release held edit lease if user switches to preview mode with no unsaved edits
  useEffect(() => {
    if (viewMode !== 'preview') return;
    const note = sessionRef.current?.base;
    const held = leaseRef.current;
    if (!note || !held || pendingSave(note.id)) return;
    const srvText = analyzeTextFormat(note.body).text;
    const clean = titleRef.current.trim() === note.title && bodyRef.current === srvText;
    if (!clean) return;
    leaseRef.current = null;
    setLease(null);
    setLeaseStatus('none');
    void releaseLeaseApi(note.id, held);
  }, [viewMode, selectedNote?.id, releaseLeaseApi]);

  // Keep refs updated for CodeMirror callbacks
  saveActionRef.current = () => {
    void performSave(true);
  };

  // 떠나는 문서의 저장은 전환 effect의 cleanup이 맡으므로 바로 이동한다.
  const selectNote = useCallback((nextId: string | null) => {
    setSelectedId(nextId);
    if (!nextId) return;
    const nextHash = `문서/${nextId}`;
    if (safeDecode(location.hash.slice(1)) !== nextHash) location.hash = nextHash;
  }, []);

  // Cursor / selection movement only refreshes activity timestamp (never acquires a lease)
  onUserActivityRef.current = () => {
    lastActivityRef.current = Date.now();
  };

  // Acquire edit lease lazily on the very first actual content modification
  onUserEditRef.current = () => {
    lastActivityRef.current = Date.now();
    const note = selectedNoteRef.current;
    if (
      note &&
      note.can_edit &&
      !note.trashed &&
      !note.approval_required &&
      !leaseRef.current &&
      leaseStatus !== 'error'
    ) {
      void acquireLease(note);
    }
  };

  const applySlashItem = useCallback((item: SlashItem, customRange?: { from: number; to: number }) => {
    const view = viewRef.current;
    if (!view || view.state.readOnly || view.composing) return;
    const sel = view.state.selection.main;
    const from = customRange ? customRange.from : sel.from;
    const to = customRange ? customRange.to : sel.to;
    const insertText = item.id === 'today' ? localDateIso() : item.snippet;
    const cursorPos =
      item.cursorOffset !== undefined ? from + item.cursorOffset : from + insertText.length;

    view.dispatch({
      changes: { from, to, insert: insertText },
      selection: EditorSelection.cursor(cursorPos),
      scrollIntoView: true,
    });
    view.focus();
    setSlashMenu((prev) => ({ ...prev, open: false }));
  }, []);

  tabSizeRef.current = me.preferences?.editor_tab_size ?? 2;

  onSlashKeyRef.current = (key: string) => {
    if (!editorEditable || viewRef.current?.composing) return false;
    if (key === 'Escape' && selectionPos !== null) {
      closePopup();
      return true;
    }
    if (!slashMenu.open) return false;
    if (key === 'Escape') {
      setSlashMenu((prev) => ({ ...prev, open: false }));
      return true;
    }
    if (filteredSlashItems.length === 0) return false;
    if (key === 'ArrowDown') {
      setSlashMenu((prev) => ({
        ...prev,
        activeIndex: (prev.activeIndex + 1) % filteredSlashItems.length,
      }));
      return true;
    }
    if (key === 'ArrowUp') {
      setSlashMenu((prev) => ({
        ...prev,
        activeIndex:
          (prev.activeIndex - 1 + filteredSlashItems.length) % filteredSlashItems.length,
      }));
      return true;
    }
    if (key === 'Enter' || key === 'Tab') {
      const picked = filteredSlashItems[slashMenu.activeIndex] ?? filteredSlashItems[0];
      if (picked) {
        applySlashItem(picked, { from: slashMenu.from, to: slashMenu.to });
        return true;
      }
    }
    return false;
  };

  onDocChangeRef.current = (nextText: string, view: EditorView) => {
    bodyRef.current = nextText;
    setBody(nextText);
    onUserEditRef.current();
    scheduleAutosave();

    // Detect slash command trigger at cursor
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    const beforeCursor = line.text.slice(0, head - line.from);
    const slashMatch = beforeCursor.match(/(?:^|\s)(\/[^\s/]*)$/);
    if (slashMatch && view.state.selection.main.empty) {
      const token = slashMatch[1];
      setSlashMenu({
        open: true,
        query: token.slice(1),
        from: head - token.length,
        to: head,
        activeIndex: 0,
      });
    } else {
      setSlashMenu((prev) => (prev.open ? { ...prev, open: false } : prev));
    }
  };

  findShortcutRef.current = () => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  };

  // Mount CodeMirror 6 instance once when editor container is visible
  useEffect(() => {
    const host = editorHostRef.current;
    if (!host) return;
    if (viewRef.current) return;

    const updateListener = EditorView.updateListener.of((update: ViewUpdate) => {
      if (update.selectionSet || update.docChanged) {
        const range = update.state.selection.main;
        setSelectionPos(!range.empty && !update.state.readOnly && !update.view.composing ? range.from : null);
        if (!update.docChanged || externalSyncRef.current) {
          setSlashMenu(prev => prev.open ? { ...prev, open: false } : prev);
        }
      }
      if (update.selectionSet) {
        onUserActivityRef.current();
      }
      if (update.docChanged && !externalSyncRef.current) {
        onDocChangeRef.current(update.state.doc.toString(), update.view);
      }
    });

    const customKeymap = keymap.of([
      ...formats.map(({ key, marker }) => ({
        key: `Mod-${key}`, run: (view: EditorView) => formatSelection(view, marker),
      })),
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          saveActionRef.current();
          return true;
        },
      },
      {
        key: 'Mod-f',
        preventDefault: true,
        run: () => {
          findShortcutRef.current();
          return true;
        },
      },
      {
        key: 'Alt-ArrowUp',
        run: (view) => moveLinesInView(view, 'up'),
      },
      {
        key: 'Alt-ArrowDown',
        run: (view) => moveLinesInView(view, 'down'),
      },
      {
        key: 'Shift-Alt-ArrowUp',
        run: (view) => moveBlockInView(view, 'up'),
      },
      {
        key: 'Shift-Alt-ArrowDown',
        run: (view) => moveBlockInView(view, 'down'),
      },
      {
        key: 'ArrowDown',
        run: () => onSlashKeyRef.current('ArrowDown'),
      },
      {
        key: 'ArrowUp',
        run: () => onSlashKeyRef.current('ArrowUp'),
      },
      {
        key: 'Enter',
        run: () => onSlashKeyRef.current('Enter'),
      },
      {
        key: 'Tab',
        run: (view) => onSlashKeyRef.current('Tab') || indentListLines(view, 1, tabSizeRef.current),
      },
      {
        key: 'Shift-Tab',
        run: (view) => indentListLines(view, -1, tabSizeRef.current),
      },
      {
        key: 'Escape',
        run: () => onSlashKeyRef.current('Escape'),
      },
    ]);

    const state = EditorState.create({
      doc: bodyRef.current,
      extensions: [
        Prec.highest(customKeymap),
        minimalSetup,
        drawSelection(),
        highlightActiveLine(),
        codeBlockLinesField,
        wikiLinkHandlerFacet.of((target, isEmbed) => {
          void navigateWikiRef.current(target, isEmbed);
        }),
        wikiTargetExistsFacet.of((target) => Boolean(resolveWikiTarget(wikiLookupRef.current, target))),
        liveBlocksCompRef.current.of(livePreviewEnabled ? liveBlocks : []),
        writingStyle,
        EditorState.tabSize.of(tabSizeRef.current),
        selectionWrapExtension,
        EditorView.contentAttributes.of({"aria-label":"마크다운 본문"}),
        markdown({ base: markdownLanguage }),
        EditorView.lineWrapping,
        placeholder('내용을 입력하거나 / 로 블록을 추가하세요. 우클릭으로 빠른 서식 메뉴를 열 수 있습니다.'),
        readOnlyCompRef.current.of(EditorState.readOnly.of(!editorEditable)),
        editableCompRef.current.of(EditorView.editable.of(editorEditable)),
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      closePopup();
      view.destroy();
      viewRef.current = null;
    };
  }, [viewMode === 'preview' ? 'hidden' : 'shown', selectedNote?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reconfigure readOnly state dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        readOnlyCompRef.current.reconfigure(EditorState.readOnly.of(!editorEditable)),
        editableCompRef.current.reconfigure(EditorView.editable.of(editorEditable)),
      ],
    });
  }, [editorEditable]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: liveBlocksCompRef.current.reconfigure(livePreviewEnabled ? liveBlocks : []),
    });
  }, [livePreviewEnabled]);

  // Keep editor synced when returning from preview-only mode
  useEffect(() => {
    if (viewMode !== 'preview') {
      syncEditorContent(body);
    }
  }, [viewMode, body, syncEditorContent]);

  useEffect(() => {
    if (selectedNote && newNoteId.current === selectedNote.id && title === selectedNote.title && editorEditable) {
      titleInput.current?.select();
      newNoteId.current = null;
    }
  }, [selectedNote, title, editorEditable]);

  // 긴 제목은 잘리지 않고 줄바꿈되도록 내용 높이에 맞춘다.
  useLayoutEffect(() => {
    const el = titleInput.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [title, viewMode, selectedNote?.id]);

  const titleMissing = editorEditable && !title.trim();

  const handleTitleChange = (nextTitle: string) => {
    titleRef.current = nextTitle;
    setTitle(nextTitle);
    onUserEditRef.current();
    scheduleAutosave();
  };

  const createNote = useCallback(
    async (
      initialTitle: string,
      initialBody: string,
      approvalRequired: boolean,
      importedMeta?: ByteMeta,
      folderPath?: string,
    ) => {
      setError(null);
      try {
        const created = await api<Note>('/notes', 'POST', {
          title: initialTitle.trim() || '제목 없는 문서',
          body: initialBody,
          approval_required: approvalRequired,
        });

        const currentVaultPath = selectedNoteRef.current?.vault_path ?? '';
        const currentFolder = currentVaultPath.includes('/')
          ? currentVaultPath.split('/').slice(0, -1).join('/')
          : '';
        const targetFolder = folderPath ?? currentFolder;
        if (targetFolder) {
          const fileBase =
            created.title
              .trim()
              .replace(/[\\/]/g, '_')
              .replace(/\.md$/i, '') || 'document';
          const nextPath = `${targetFolder.replace(/^\/+|\/+$/g, '')}/${fileBase}.md`;
          try {
            await api(`/catalog/notes/${encodeURIComponent(created.id)}/move`, 'POST', {
              vault_path: nextPath,
            });
            created.vault_path = nextPath;
          } catch {
            setError('문서는 만들었지만 지정한 폴더로 이동하지 못했습니다.');
          }
        }

        if (importedMeta) {
          setByteMetaMap((prev) => ({ ...prev, [created.id]: importedMeta }));
        }

        setAllNotes((prev) => [created, ...prev]);
        setNotes((prev) => [created, ...prev]);
        setSidebarTab('active');
        if (!initialBody && !importedMeta && initialTitle === '새 문서') {
          newNoteId.current = created.id;
          setViewMode('edit');
        }
        selectNote(created.id);
        setNotice(`새 문서 "${created.title}"을(를) 만들었습니다.`);
        return created;
      } catch (err) {
        setError(err instanceof Error ? err.message : '문서 생성에 실패했습니다.');
        return null;
      }
    },
    [],
  );

  const [confirmPermanentDeleteNote, setConfirmPermanentDeleteNote] = useState<Note | null>(null);
  const [deletingPermanent, setDeletingPermanent] = useState(false);

  const handlePermanentDeleteNote = async (note: Note) => {
    if (!note.owner || !note.trashed) return;
    setDeletingPermanent(true);
    setError(null);
    try {
      await api(`/notes/${encodeURIComponent(note.id)}`, 'DELETE');
      setConfirmPermanentDeleteNote(null);
      if (selectedIdRef.current === note.id) {
        setSelectedId(null);
      }
      setNotice(`"${note.title}" 문서를 영구 삭제했습니다.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '문서를 영구 삭제하지 못했습니다.');
    } finally {
      setDeletingPermanent(false);
    }
  };

  const handleToggleTrash = async (note: Note, trashed: boolean) => {
    if (!note.owner) return;
    setError(null);
    try {
      if (trashed && leaseRef.current && selectedIdRef.current === note.id) {
        const held = leaseRef.current;
        leaseRef.current = null;
        setLease(null);
        await releaseLeaseApi(note.id, held);
      }
      await api(`/notes/${encodeURIComponent(note.id)}/trash`, 'POST', { trashed });
      setTrashUndo(trashed ? { ...note } : null);
      setNotice(trashed ? TRASHED_NOTICE : '문서를 휴지통에서 복원했습니다.');
      await load();
      if (!trashed) {
        setSidebarTab('active');
        selectNote(note.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '휴지통 처리에 실패했습니다.');
    }
  };

  const handleImportFile = async (file: File, mode: 'new' | 'replace') => {
    setError(null);
    if (
      mode === 'replace' &&
      selectedNote &&
      canModifyCurrent &&
      !(await confirmDialog({
        title: '문서 내용 바꾸기',
        message: `현재 문서 "${selectedNote.title}"의 제목과 본문을 "${file.name}" 내용으로 바꿉니다. 계속할까요?`,
        confirmLabel: '바꾸기',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      const rawBytes = new Uint8Array(buffer);
      const decoded = decodeImportedBytes(rawBytes);
      const baseName = file.name.replace(/\.(md|markdown|txt)$/i, '').trim() || '가져온 문서';

      const meta: ByteMeta = {
        rawBytes,
        originalNormalized: decoded.text,
        hasBom: decoded.hasBom,
        lineEnding: decoded.lineEnding,
        filename: file.name,
      };

      const storageBody = formatTextForStorage(decoded.text, decoded.hasBom, decoded.lineEnding);

      if (mode === 'new' || !selectedNote || !canModifyCurrent) {
        await createNote(baseName, storageBody, newApprovalRequired, meta);
      } else if (sessionRef.current?.base.id !== selectedNote.id) {
        setError('문서 본문이 준비된 뒤에 다시 불러와 주세요.');
      } else {
        setByteMetaMap((prev) => ({ ...prev, [selectedNote.id]: meta }));
        titleRef.current = baseName;
        setTitle(baseName);
        bodyRef.current = decoded.text;
        setBody(decoded.text);
        syncEditorContent(decoded.text);
        onUserEditRef.current();
        scheduleAutosave();
        setNotice(
          `"${file.name}" 파일을 불러왔습니다 (${decoded.hasBom ? 'UTF-8 BOM, ' : ''}${decoded.lineEnding.toUpperCase()} 보존).`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '마크다운 파일을 가져오지 못했습니다.');
    }
  };

  const handleExportFile = () => {
    if (!selectedNote) return;
    const meta = byteMetaMap[selectedNote.id];
    const bytes = encodeExportBytes(body, meta);
    const blob = new Blob([bytes], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const safeName = (title.trim() || 'document').replace(/[\\/:*?"<>|]/g, '_');
    const filename = `${safeName}.md`;

    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    setNotice(
      isUntouchedImportedBytes
        ? `"${filename}" 원본 바이트 그대로 내보냈습니다.`
        : `"${filename}" 내보내기 완료 (${meta?.hasBom ? 'BOM, ' : ''}${(meta?.lineEnding ?? 'lf').toUpperCase()}).`,
    );
  };

  const toggleFormatOption = (kind: 'bom' | 'eol') => {
    if (!selectedNote) return;
    const cur = byteMetaMap[selectedNote.id] ?? {
      rawBytes: null,
      originalNormalized: body,
      hasBom: false,
      lineEnding: 'lf' as const,
    };
    const next = {
      ...cur,
      rawBytes: null, // User explicitly altered format
      hasBom: kind === 'bom' ? !cur.hasBom : cur.hasBom,
      lineEnding:
        kind === 'eol' ? (cur.lineEnding === 'crlf' ? 'lf' : 'crlf') : cur.lineEnding,
    };
    setByteMetaMap((prev) => ({ ...prev, [selectedNote.id]: next }));
    setSaveStatus('dirty');
    scheduleAutosave();
    setNotice(
      kind === 'bom'
        ? `UTF-8 BOM을 ${next.hasBom ? '켰습니다' : '껐습니다'}. 저장·내보내기에 적용됩니다.`
        : `줄바꿈 형식을 ${next.lineEnding.toUpperCase()}로 변경했습니다. 저장·내보내기에 적용됩니다.`,
    );
  };

  const loadVersions = useCallback(async (noteId: string) => {
    setVersionsLoading(true);
    setError(null);
    try {
      const list = await api<NoteVersion[]>(`/notes/${encodeURIComponent(noteId)}/versions`);
      if (selectedIdRef.current !== noteId) return;
      const safe = Array.isArray(list) ? list : [];
      setVersions(safe);
      if (safe.length > 0) {
        setCompareVersion(safe[0].version);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '버전 이력을 불러오지 못했습니다.');
    } finally {
      setVersionsLoading(false);
    }
  }, []);

  const handleToggleVersions = () => {
    if (!selectedNote || !selectedNote.owner) return;
    const next = !versionsOpen;
    setVersionsOpen(next);
    if (next) {
      void loadVersions(selectedNote.id);
    }
  };

  const handleRestoreVersionAsNewNote = async (ver: NoteVersion) => {
    const created = await createNote(
      `${ver.title || '복원된 문서'} (v${ver.version} 복원)`,
      ver.body,
      false,
    );
    if (created) {
      setVersionsOpen(false);
    }
  };

  const handleApplyVersionToCurrent = async (ver: NoteVersion) => {
    if (!selectedNote || !canModifyCurrent) return;
    const session = sessionRef.current;
    if (session?.base.id !== selectedNote.id) return;
    const normalized = analyzeTextFormat(ver.body).text;
    titleRef.current = ver.title;
    bodyRef.current = normalized;
    setTitle(ver.title);
    setBody(normalized);
    syncEditorContent(normalized);
    session.touched = true;
    onUserEditRef.current();
    if (await performSave(true)) {
      await loadVersions(selectedNote.id);
      setNotice(`v${ver.version} 내용을 현재 문서의 새 버전으로 적용했습니다.`);
    }
  };

  const handleNavigateWiki = useCallback(
    async (target: string, isEmbed = false) => {
      const found = resolveWikiTarget(wikiLookupRef.current, target);
      if (found) {
        setSidebarTab(found.trashed ? 'trash' : 'active');
        selectNote(found.id);
        if (found.vault_path) {
          const parts = found.vault_path.split('/');
          if (parts.length > 1) {
            setExpandFolderTarget(parts.slice(0, -1).join('/'));
          }
        }
        return;
      }
      if (isEmbed || isNonMarkdownAssetTarget(target)) {
        setNotice(`"${target}"은(는) 옵시디언 전용 파일이거나 볼트에 없는 임베드입니다.`);
        return;
      }
      const ok = await confirmDialog({
        title: '새 문서 만들기',
        message: `"${target}" 문서를 볼트에서 찾을 수 없습니다. 새 문서로 만들까요?`,
        confirmLabel: '만들기',
      });
      if (!ok) return;
      const targetParts = target.split('/').filter(Boolean);
      const cleanName =
        targetParts[targetParts.length - 1]?.replace(/\.md$/i, '').trim() || target.trim();
      const targetFolder =
        targetParts.length > 1 ? targetParts.slice(0, -1).join('/') : undefined;
      const created = await createNote(
        cleanName,
        `# ${cleanName}\n\n`,
        false,
        undefined,
        targetFolder,
      );
      if (created) location.hash = `문서/${created.id}`;
    },
    [createNote],
  );
  const navigateWikiRef = useRef(handleNavigateWiki);
  navigateWikiRef.current = handleNavigateWiki;

  const handleApplyTemplate = async (tpl: TemplateItem, mode: 'new' | 'insert') => {
    setTemplatesOpen(false);
    if (mode === 'new' || !selectedNote || !canModifyCurrent) {
      await createNote(tpl.title, tpl.body, newApprovalRequired);
      return;
    }
    const view = viewRef.current;
    if (view && !view.state.readOnly) {
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: tpl.body },
        selection: EditorSelection.cursor(sel.from + tpl.body.length),
        scrollIntoView: true,
      });
      view.focus();
    } else {
      const next = body ? `${body}\n\n${tpl.body}` : tpl.body;
      bodyRef.current = next;
      setBody(next);
      syncEditorContent(next);
      scheduleAutosave();
    }
    setNotice(`"${tpl.name}" 템플릿을 삽입했습니다.`);
  };

  // Conflict resolution actions
  // 화면의 세션이 맨 위 초안을 쓴 세션이거나 충돌 중이면, 화면의 글이 그 초안보다 새것이다.
  const draftingSession = (noteId: string): Session | null => {
    const s = sessionRef.current;
    return s?.base.id === noteId && (s.conflicted || currentConflict?.writer === s.key) ? s : null;
  };
  const currentRecovery = (noteId: string): ConflictPayload | null => {
    const s = draftingSession(noteId);
    return s ? recoveryOf(s) : currentConflict;
  };

  /** 적용할 초안과는 별개로, 화면에 저장하지 않은 글이 있는 세션. */
  const unsavedBeside = (noteId: string): Session | null => {
    const s = sessionRef.current;
    return s?.base.id === noteId && !draftingSession(noteId) && s.touched && differsFromBase(s) ? s : null;
  };
  /** 앞 초안을 다루기 전에 화면의 글을 먼저 저장한다. 저장할 수 없으면 초안으로 남긴다. */
  const saveBeside = async (noteId: string) => {
    const s = unsavedBeside(noteId);
    if (!s) return;
    if (!s.base.approval_required && (await performSave())) return;
    await keepUnsaved(s, 'draft');
  };

  const handleResolveOverwrite = async () => {
    if (!selectedNote || !currentConflict || conflictResolving) return;
    const noteId = selectedNote.id;
    setError(null);
    await load();
    await saveBeside(noteId);
    let fresh: Note;
    try {
      fresh = await api<Note>(`/notes/${encodeURIComponent(noteId)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '최신 문서를 불러오지 못했습니다.');
      return;
    }

    // 기본 confirm과 달리 확인 창은 타이머를 멈추지 않는다. 열려 있는 동안 자동 저장이 버전을
    // 올리면 방금 안내한 버전에 덮어쓸 수 없으므로 미룬다.
    const heldAutosave = autosaveTimerRef.current !== null;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = null;
    if (
      !(await confirmDialog({
        title: '서버 문서 덮어쓰기',
        message: `현재 서버 v${fresh.version}에 복구 초안(기준 v${currentConflict.baseVersion})을 덮어씁니다. 최신 서버 변경이 사라질 수 있습니다. 계속할까요?`,
        confirmLabel: '덮어쓰기',
        danger: true,
      }))
    ) {
      if (heldAutosave) scheduleAutosave();
      return;
    }
    const mine = currentRecovery(noteId);
    if (selectedIdRef.current !== noteId || !mine) return;

    setConflictResolving(true);
    try {
      const hydrated: Note = { ...selectedNote, ...fresh, body_loaded: true };
      selectedNoteRef.current = hydrated;
      rememberNote(hydrated);
      // 저장을 기다리는 사이에 더 쓴 글은 따로 남긴다.
      const late = unsavedBeside(noteId);
      if (late) void keepUnsaved(late, 'draft');
      // 적용할 글과 앞 초안들을 서버 초안에 둔 뒤, 바로 아래에서 편집기로 옮겨 담는다.
      void saveConflictDraft(
        noteId,
        stackRecovery(mine, readUnsaved(me.id, noteId), recoveryDraftOf(noteId))!,
        false,
      );
      clearUnsaved(me.id, noteId);
      adopt(hydrated);
      const session = sessionRef.current!;
      session.key = mine.writer ?? session.key;
      const normalized = analyzeTextFormat(mine.body).text;
      session.touched = true;
      titleRef.current = mine.title;
      bodyRef.current = normalized;
      setTitle(mine.title);
      setBody(normalized);
      syncEditorContent(normalized);

      if (!hydrated.approval_required && !leaseRef.current) {
        const acquired = await acquireLease(hydrated);
        if (!acquired) {
          setError(
            '다른 세션이 편집 잠금을 보유 중입니다. 잠금이 해제된 뒤 다시 시도해 주세요. 충돌 초안은 유지됩니다.',
          );
          return;
        }
      }
      if (!(await performSave(true))) {
        setError('복구 초안을 최신 버전에 저장하지 못했습니다. 초안을 유지합니다.');
        return;
      }
      await settleRecovery(noteId, mine);
      await load();
      if (versionsOpen) await loadVersions(noteId);
      setNotice('복구 초안을 최신 버전에 반영하고 초안을 정리했습니다.');
    } finally {
      setConflictResolving(false);
    }
  };

  const handleResolveSaveAsNew = async () => {
    if (!selectedNote) return;
    const noteId = selectedNote.id;
    const mine = currentRecovery(noteId);
    if (!mine) return;
    // 화면의 글을 옮겨 담을 때는 원래 문서에 저장하지 않는다. 앞 초안이라면 화면의 글은 그대로 저장한다.
    const s = draftingSession(noteId);
    const sent = s ? textOf(s) : null;
    const touched = s?.touched ?? false;
    if (s) s.touched = false;
    const created = await createNote(`${mine.title} (충돌 복구)`, mine.body, false);
    if (!created) {
      if (s) s.touched = touched;
      return;
    }
    // 만드는 동안 더 쓴 글이 있으면 초안을 지우지 않고 그 글로 갱신한다.
    if (s && sent && (textOf(s).title !== sent.title || textOf(s).body !== sent.body)) {
      await keepUnsaved(s, 'draft');
      return;
    }
    await settleRecovery(noteId, mine);
  };

  const handleResolveKeepServer = async () => {
    if (!selectedNote) return;
    const noteId = selectedNote.id;
    setError(null);
    const drafting = draftingSession(noteId);
    const discarded = currentRecovery(noteId);
    if (!discarded) return;
    if (!drafting) await saveBeside(noteId);
    let fresh: Note;
    try {
      fresh = await api<Note>(`/notes/${encodeURIComponent(noteId)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '최신 문서를 불러오지 못했습니다.');
      return;
    }
    if (selectedIdRef.current !== noteId) return;

    // 버리기로 한 글이 뒤늦게 다시 초안이 되지 않게 먼저 멈춘다.
    if (drafting) {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
      drafting.touched = false;
    }
    await pendingSave(noteId);
    await settleRecovery(noteId, discarded);
    if (selectedIdRef.current !== noteId) return;
    const hydrated: Note = { ...selectedNote, ...fresh, body_loaded: true };
    const late = unsavedBeside(noteId);
    if (late && !drafting) void keepUnsaved(late, 'draft');
    selectedNoteRef.current = hydrated;
    rememberNote(hydrated);
    adopt(hydrated);
    await load();
    if (versionsOpen) await loadVersions(noteId);
    setNotice('서버 버전을 유지하고 충돌 복구 초안을 삭제했습니다.');
  };

  // In-document find & replace helpers
  const jumpToMatch = useCallback(
    (index: number) => {
      if (findMatches.length === 0) return;
      const wrapped = ((index % findMatches.length) + findMatches.length) % findMatches.length;
      setFindMatchIndex(wrapped);
      const target = findMatches[wrapped];
      const view = viewRef.current;
      if (view && target) {
        view.dispatch({
          selection: EditorSelection.range(target.from, target.to),
          scrollIntoView: true,
        });
      }
    },
    [findMatches],
  );

  const handleReplaceCurrent = () => {
    const view = viewRef.current;
    if (!view || view.state.readOnly || findMatches.length === 0) return;
    const target = findMatches[Math.min(findMatchIndex, findMatches.length - 1)];
    if (!target) return;
    view.dispatch({
      changes: { from: target.from, to: target.to, insert: replaceQuery },
      selection: EditorSelection.cursor(target.from + replaceQuery.length),
      scrollIntoView: true,
    });
  };

  const handleReplaceAll = () => {
    const view = viewRef.current;
    if (!view || view.state.readOnly || findMatches.length === 0) return;
    view.dispatch({
      changes: findMatches.map((m) => ({ from: m.from, to: m.to, insert: replaceQuery })),
    });
    setNotice(`${findMatches.length}개 항목을 바꿨습니다.`);
  };

  const selectedCompareVersionObj = useMemo(
    () => versions.find((v) => v.version === compareVersion) ?? null,
    [versions, compareVersion],
  );

  const versionDiff = useMemo(() => {
    if (!selectedCompareVersionObj) return null;
    const oldBody = analyzeTextFormat(selectedCompareVersionObj.body).text;
    const lines = computeLineDiff(oldBody, body);
    let added = 0;
    let removed = 0;
    for (const l of lines) {
      if (l.type === 'add') added += 1;
      if (l.type === 'del') removed += 1;
    }
    return { lines, added, removed };
  }, [selectedCompareVersionObj, body]);

  const conflictDiff = useMemo(() => {
    if (!currentConflict || !conflictServer) return null;
    const srv = analyzeTextFormat(conflictServer.body).text;
    const drf = analyzeTextFormat(currentConflict.body).text;
    return computeLineDiff(srv, drf);
  }, [currentConflict, conflictServer]);

  const docStats = useMemo(() => {
    const lines = body ? body.split('\n').length : 0;
    const chars = body.length;
    const words = body.trim() ? body.trim().split(/\s+/).length : 0;
    return { lines, chars, words };
  }, [body]);

  const leaseBadgeText = useMemo(() => {
    if (!selectedNote) return '';
    if (selectedNote.trashed) return '휴지통 (읽기 전용)';
    if (!selectedNote.can_edit) return '읽기 전용';
    if (selectedNote.approval_required) return '승인 필요 (제안 제출)';
    if (leaseStatus === 'active' && lease) return `잠금 활성 (#${lease.fencing})`;
    if (leaseStatus === 'acquiring') return '잠금 획득 중...';
    if (leaseStatus === 'idle_released') return '유휴 해제됨 (10분)';
    if (leaseStatus === 'error') return '잠금 오류';
    return '열람 중';
  }, [selectedNote, leaseStatus, lease]);

  const saveBadgeText = useMemo(() => {
    if (saveStatus === 'saving') return '저장 중...';
    if (proposalSubmitting) return '제안 제출 중...';
    if (saveStatus === 'error') return '저장 오류';
    if (selectedNote?.approval_required) {
      return isDirty ? '미제출 변경 있음' : '변경 없음';
    }
    if (isDirty || saveStatus === 'dirty') return '자동 저장 대기';
    return lastSavedAt ? `저장됨 (${lastSavedAt})` : '저장됨';
  }, [saveStatus, proposalSubmitting, selectedNote, isDirty, lastSavedAt]);

  return (
    <div className="document-workspace">
      {/* Hidden file inputs for Markdown import */}
      <input
        ref={importNewInputRef}
        type="file"
        accept=".md,.markdown,.txt,text/markdown,text/plain"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleImportFile(file, 'new');
          e.target.value = '';
        }}
      />
      <input
        ref={importReplaceInputRef}
        type="file"
        accept=".md,.markdown,.txt,text/markdown,text/plain"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleImportFile(file, 'replace');
          e.target.value = '';
        }}
      />

      {traySlot && createPortal(
      <aside
        className="stack document-tray"
        aria-label="문서 탐색기"
      >
        <div className="row tray-heading" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <FileText size={16} aria-hidden="true" />
            <span>문서 ({me.display_name})</span>
          </strong>
          <button
            type="button"
            onClick={() => void load()}
            aria-label="문서 목록 새로고침"
            title="새로고침"
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>

        {/* Create / Import controls */}
        <div className="stack" style={{ gap: '0.4rem' }}>
          <div className="row" style={{ gap: '0.4rem' }}>
            <button
              type="button"
              className="primary"
              style={{ flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.3rem' }}
              onClick={() => { closeMobileDrawer(); void createNote('새 문서', '', newApprovalRequired); }}
            >
              <Plus size={14} aria-hidden="true" />새 문서
            </button>
            <button
              type="button"
              onClick={() => { closeMobileDrawer(); setTemplatesOpen((v) => !v); }}
              aria-expanded={templatesOpen}
              title="템플릿 선택"
              aria-label="템플릿 선택"
            >
              <BookOpen size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => { importNewInputRef.current?.click(); closeMobileDrawer(); }}
              title="마크다운 파일 가져오기 (새 문서)"
              aria-label="마크다운 파일 새 문서로 가져오기"
            >
              <Upload size={14} aria-hidden="true" />
            </button>
          </div>

          <label className="row muted" style={{ fontSize: '0.8rem', alignItems: 'center', gap: '0.35rem' }}>
            <input
              type="checkbox"
              checked={newApprovalRequired}
              onChange={(e) => setNewApprovalRequired(e.target.checked)}
            />
            새 문서를 승인 필요로 생성
          </label>
        </div>

        {/* Search input */}
        <div className="row" style={{ position: 'relative', alignItems: 'center' }}>
          <Search
            size={14}
            aria-hidden="true"
            style={{ position: 'absolute', left: '0.55rem', pointerEvents: 'none', opacity: 0.6 }}
          />
          <input
            ref={searchInputRef}
            type="search"
            id="document-search-input"
            name="q"
            value={searchQ}
            onChange={(e) => handleSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void load(searchQ);
              if (e.key === 'Escape' && searchQ) {
                e.preventDefault();
                e.stopPropagation();
                handleSearchChange('');
              }
            }}
            placeholder="문서 제목/내용 검색..."
            aria-label="문서 검색"
            style={{ width: '100%', paddingLeft: '1.8rem', paddingRight: '1.8rem' }}
          />
          {searchQ && (
            <button
              type="button"
              aria-label="문서 검색어 지우기"
              onClick={() => {
                handleSearchChange('');
                searchInputRef.current?.focus();
              }}
              style={{
                position: 'absolute',
                right: '0.35rem',
                minHeight: 0,
                minWidth: 0,
                padding: '0.2rem',
                border: 0,
                background: 'transparent',
                boxShadow: 'none',
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        {/* Sidebar filter tabs */}
        <div
          className="row"
          role="tablist"
          aria-label="문서 분류"
          style={{ gap: '0.25rem' }}
          onKeyDown={(e) => {
            const keys = ['active', 'shared', 'trash'] as const;
            const current = keys.indexOf(sidebarTab);
            let next = current;
            if (e.key === 'ArrowRight') next = (current + 1) % keys.length;
            else if (e.key === 'ArrowLeft') next = (current - 1 + keys.length) % keys.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = keys.length - 1;
            else return;
            e.preventDefault();
            setSidebarTab(keys[next]);
            document.getElementById(`sidebar-tab-${keys[next]}`)?.focus();
          }}
        >
          {(
            [
              ['active', `전체 (${sidebarCounts.active})`],
              ['shared', `공유 (${sidebarCounts.shared})`],
              ['trash', `휴지통 (${sidebarCounts.trash})`],
            ] as const
          ).map(([tabKey, label]) => (
            <button
              key={tabKey}
              id={`sidebar-tab-${tabKey}`}
              type="button"
              role="tab"
              aria-selected={sidebarTab === tabKey}
              tabIndex={sidebarTab === tabKey ? 0 : -1}
              className={sidebarTab === tabKey ? 'selected' : ''}
              onClick={() => setSidebarTab(tabKey)}
              style={{ flex: 1, fontSize: '0.78rem', padding: '0.3rem 0.4rem' }}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Obsidian-style Borderless Folder & File Explorer */}
        {loadingList && notes.length === 0 ? (
          <SkeletonList rows={6} label="문서 목록을 불러오는 중…" />
        ) : visibleSidebarNotes.length === 0 ? (
          <div className="stack" style={{ padding: '0.4rem 0.2rem', gap: 6 }}>
            <p className="muted" style={{ fontSize: '0.84rem', margin: 0 }}>
              {sidebarTab === 'trash'
                ? '휴지통이 비어 있습니다.'
                : searchQ.trim()
                  ? '검색 결과가 없습니다.'
                  : '문서가 없습니다. 새 문서를 만들어보세요.'}
            </p>
            {sidebarTab === 'trash' && (
              <button type="button" onClick={() => setSidebarTab('active')} style={{ fontSize: '0.8rem' }}>
                전체 문서 보기
              </button>
            )}
          </div>
        ) : (
          <VaultFolderTree
            key={sidebarTab}
            className="syna-enter"
            notes={visibleSidebarNotes}
            selectedId={selectedId}
            searchQuery={searchQ}
            drafts={drafts}
            conflictPrefix={CONFLICT_PREFIX}
            externalExpandFolder={expandFolderTarget}
            onSelectNote={(n) => {
              selectNote(n.id);
              closeMobileDrawer();
            }}
          />
        )}
      </aside>, traySlot)}

      {/* Main Workspace */}
      <section className="stack" style={{ flex: 1, minWidth: 0, gap: '0.75rem' }}>
        {/* Notifications */}
        {(error || notice) && (
          <div className="workspace-toast-stack">
            {error && (
              <div role="alert" className="workspace-toast is-error">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                  <AlertTriangle size={16} style={{ color: "var(--syna-danger)" }} aria-hidden="true" />
                  {error}
                </span>
                <button type="button" onClick={() => setError(null)} aria-label="오류 닫기">
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            {notice && (
              <div role="status" aria-live="polite" className="workspace-toast">
                <span>{notice}</span>
                {notice === TRASHED_NOTICE && trashUndo && (
                  <button type="button" onClick={() => void handleToggleTrash(trashUndo, false)}>
                    실행 취소
                  </button>
                )}
                <button type="button" onClick={() => setNotice(null)} aria-label="알림 닫기">
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Template Picker Panel */}
        {templatesOpen && (
          <div className="panel stack" style={{ padding: '0.75rem', gap: '0.6rem' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>문서 템플릿</strong>
              <button
                type="button"
                onClick={() => setTemplatesOpen(false)}
                aria-label="템플릿 패널 닫기"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
                gap: '0.5rem',
              }}
            >
              {templates.map((tpl) => (
                <div
                  key={tpl.id}
                  className="panel stack"
                  style={{ padding: '0.6rem', gap: '0.4rem', borderRadius: '6px' }}
                >
                  <strong>{tpl.name}</strong>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    {tpl.description}
                  </span>
                  <div className="row" style={{ gap: '0.35rem', marginTop: 'auto' }}>
                    <button
                      type="button"
                      className="primary"
                      style={{ fontSize: '0.78rem' }}
                      onClick={() => void handleApplyTemplate(tpl, 'new')}
                    >
                      새 문서로
                    </button>
                    {selectedNote && canModifyCurrent && (
                      <button
                        type="button"
                        style={{ fontSize: '0.78rem' }}
                        onClick={() => void handleApplyTemplate(tpl, 'insert')}
                      >
                        현재 위치 삽입
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {!selectedNote ? (
          <div
            className="panel stack"
            style={{
              padding: '2.5rem 1.5rem',
              alignItems: 'center',
              justifyContent: 'center',
              textAlign: 'center',
              gap: '0.75rem',
            }}
          >
            <FileText size={32} className="muted" aria-hidden="true" />
            <strong>선택된 문서가 없습니다</strong>
            <p className="muted">
              왼쪽 목록에서 문서를 선택하거나 새 문서, 템플릿 또는 마크다운 파일 가져오기로 시작하세요.
            </p>
            <div className="row" style={{ gap: '0.5rem' }}>
              <button
                type="button"
                className="primary"
                onClick={() => void createNote('새 문서', '', newApprovalRequired)}
              >
                <Plus size={14} aria-hidden="true" /> 새 문서 만들기
              </button>
              <button type="button" onClick={() => setTemplatesOpen(true)}>
                <BookOpen size={14} aria-hidden="true" /> 템플릿 선택
              </button>
              <button type="button" onClick={() => importNewInputRef.current?.click()}>
                <Upload size={14} aria-hidden="true" /> 마크다운 가져오기
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Trashed Banner */}
            {selectedNote.trashed && (
              <div
                className="panel row"
                style={{
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  borderColor: 'var(--syna-warning-border)', background: 'var(--syna-warning-bg)',
                  padding: '0.6rem 0.85rem',
                }}
              >
                <span>이 문서는 휴지통에 있어 편집할 수 없습니다.</span>
                {selectedNote.owner && (
                  <div className="row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void handleToggleTrash(selectedNote, false)}
                    >
                      <RotateCcw size={14} aria-hidden="true" /> 문서 복원
                    </button>
                    <button
                      type="button"
                      className="danger"
                      onClick={() => setConfirmPermanentDeleteNote(selectedNote)}
                    >
                      <Trash2 size={14} aria-hidden="true" /> 영구 삭제
                    </button>
                  </div>
                )}
              </div>
            )}

            {confirmPermanentDeleteNote && (
              <div
                className="ls-modal-backdrop"
                role="dialog"
                aria-modal="true"
                aria-labelledby="note-perm-delete-title"
                onClick={(e) => {
                  if (e.target === e.currentTarget && !deletingPermanent) {
                    setConfirmPermanentDeleteNote(null);
                  }
                }}
              >
                <div className="ls-modal-card stack">
                  <div className="ls-modal-head">
                    <h3 id="note-perm-delete-title">문서 영구 삭제</h3>
                    <button
                      type="button"
                      className="ghost icon-btn"
                      aria-label="닫기"
                      onClick={() => setConfirmPermanentDeleteNote(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <p style={{ margin: 0, fontSize: '0.9rem' }}>
                    <strong>{confirmPermanentDeleteNote.title}</strong> 문서를 영구 삭제합니다.
                    삭제 후에는 복구할 수 없습니다.
                  </p>
                  <div className="ls-modal-foot">
                    <button
                      type="button"
                      disabled={deletingPermanent}
                      onClick={() => setConfirmPermanentDeleteNote(null)}
                    >
                      취소
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={deletingPermanent}
                      onClick={() => void handlePermanentDeleteNote(confirmPermanentDeleteNote)}
                    >
                      <Trash2 size={14} aria-hidden="true" /> 영구 삭제
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Conflict Recovery Banner & Diff */}
            {currentConflict && (
              <div
                className="panel stack"
                role="region"
                aria-label="충돌 복구 초안"
                style={{
                  borderColor: 'var(--syna-danger-border)', background: 'var(--syna-danger-bg)',
                  padding: '0.75rem',
                  gap: '0.6rem',
                }}
              >
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ color: 'var(--syna-danger)', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                    <AlertTriangle size={16} aria-hidden="true" />
                    충돌 복구 초안이 감지되었습니다 (기준 v{currentConflict.baseVersion || '?'})
                  </strong>
                  <button
                    type="button"
                    onClick={() => setConflictOpen((v) => !v)}
                    aria-expanded={conflictOpen}
                  >
                    {conflictOpen ? '비교 숨기기' : '비교 및 해결'}
                  </button>
                </div>
                {conflictOpen && <div className="row" style={{ gap: '0.4rem' }}>
                  {canModifyCurrent && (
                    <button
                      type="button"
                      className="primary"
                      disabled={conflictResolving}
                      aria-busy={conflictResolving}
                      onClick={() => void handleResolveOverwrite()}
                    >
                      {conflictResolving ? '최신 버전에 저장 중...' : '내 초안으로 최신 버전에 저장'}
                    </button>
                  )}
                  <button type="button" onClick={() => void handleResolveSaveAsNew()}>
                    초안을 새 문서로 저장
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => void handleResolveKeepServer()}
                  >
                    서버 버전 유지 (초안 삭제)
                  </button>
                </div>}

                {conflictOpen && currentConflict.older && (
                  <p className="muted">이 초안을 해결하면 이전 복구 초안이 이어서 표시됩니다.</p>
                )}

                {conflictOpen && !conflictDiff && (
                  <p className="muted" role="status">
                    {conflictServerError
                      ? '비교할 최신 서버 버전을 불러오지 못했습니다. 새로고침 후 다시 시도하세요.'
                      : '비교할 최신 서버 버전을 불러오는 중입니다.'}
                  </p>
                )}

                {conflictOpen && conflictDiff && (
                  <div
                    className="scroll"
                    style={{
                      maxHeight: '220px',
                      border: '1px solid var(--syna-border)',
                      borderRadius: '6px',
                      fontFamily: 'monospace',
                      fontSize: '0.82rem',
                    }}
                  >
                    {currentConflict.title !== selectedNote.title && (
                      <div style={{ padding: '0.35rem 0.6rem', borderBottom: '1px solid var(--syna-border)' }}>
                        제목 변경: <del>{selectedNote.title}</del> → <strong>{currentConflict.title}</strong>
                      </div>
                    )}
                    {conflictDiff.map((line, idx) => (
                      <div
                        key={idx}
                        style={{
                          padding: '0.1rem 0.5rem',
                          whiteSpace: 'pre-wrap',
                          background:
                            line.type === 'add'
                              ? 'var(--syna-diff-add-bg)'
                              : line.type === 'del'
                                ? 'var(--syna-diff-del-bg)'
                                : 'transparent',
                        }}
                      >
                        <span className="muted" style={{ display: 'inline-block', width: '1.2rem' }}>
                          {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                        </span>
                        {line.text}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="stack document-heading" style={{ gap: '0.5rem' }}>
              {/* Obsidian-style Vault Path Breadcrumb */}
              {selectedNote.vault_path && selectedNote.vault_path.includes('/') && (
                <nav className="vault-breadcrumb" aria-label="문서 폴더 경로">
                  {selectedNote.vault_path
                    .split('/')
                    .filter(Boolean)
                    .map((seg, idx, arr) => {
                      const isLast = idx === arr.length - 1;
                      const folderKey = arr.slice(0, idx + 1).join('/');
                      return (
                        <React.Fragment key={folderKey}>
                          {idx > 0 && <span className="vault-breadcrumb-sep" aria-hidden="true">/</span>}
                          {isLast ? (
                            <span className="vault-breadcrumb-leaf">{seg.replace(/\.[Mm][Dd]$/, '')}</span>
                          ) : (
                            <button
                              type="button"
                              className="vault-breadcrumb-btn"
                              onClick={() => setExpandFolderTarget(folderKey)}
                            >
                              {seg}
                            </button>
                          )}
                        </React.Fragment>
                      );
                    })}
                </nav>
              )}
              {loadingBody && (
                <span className="muted" style={{ fontSize: '0.78rem' }}>
                  문서 본문을 불러오는 중...
                </span>
              )}
              {/* Status & View Mode Bar */}
              <div
                className="row"
                style={{
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '0.5rem',
                  fontSize: '0.8rem',
                }}
              >
                <div className="row" style={{ gap: '0.6rem', alignItems: 'center' }}>
                  {canModifyCurrent && selectedNote.approval_required ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={proposalSubmitting}
                      onClick={() => void performSave(true)}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <Send size={14} aria-hidden="true" />
                      {proposalSubmitting ? '제출 중...' : '변경 제안 제출'}
                    </button>
                  ) : (
                    canModifyCurrent && (
                      <button
                        type="button"
                        className="primary"
                        disabled={saveStatus === 'saving'}
                        onClick={() => void performSave(true)}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                      >
                        <Save size={14} aria-hidden="true" />
                        저장
                      </button>
                    )
                  )}

                  {canModifyCurrent &&
                    !selectedNote.approval_required &&
                    (leaseStatus === 'error' || leaseStatus === 'idle_released') && (
                      <button
                        type="button"
                        onClick={() => void acquireLease(selectedNote)}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
                      >
                        <Lock size={14} aria-hidden="true" />
                        잠금 재획득
                      </button>
                    )}
                  <span>v{selectedNote.version}</span>
                  <span
                    className="muted"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  >
                    {leaseStatus === 'active' ? (
                      <Lock size={12} aria-hidden="true" />
                    ) : (
                      <Unlock size={12} aria-hidden="true" />
                    )}
                    {leaseBadgeText}
                  </span>
                  <span
                    className="muted"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  >
                    {saveStatus === 'saved' && !isDirty ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Clock size={12} aria-hidden="true" />
                    )}
                    {saveBadgeText}
                  </span>
                  {currentByteMeta && (
                    <span className="muted">
                      {currentByteMeta.hasBom ? 'UTF-8 BOM' : 'UTF-8'} ·{' '}
                      {currentByteMeta.lineEnding.toUpperCase()}
                      {isUntouchedImportedBytes ? ' (원본 바이트 유지)' : ''}
                    </span>
                  )}
                </div>

                <div className="row" style={{ gap: '0.3rem', alignItems: 'center' }}>
                  <div className="row" role="group" aria-label="보기 모드" style={{ gap: '0.2rem' }}>
                    {(
                      [
                        ['edit', '편집', Pencil],
                        ['split', '분할', Layers],
                        ['preview', '미리보기', Eye],
                      ] as const
                    ).map(([mode, label, Icon]) => (
                      <button
                        key={mode}
                        type="button"
                        className={viewMode === mode ? 'selected' : ''}
                        aria-pressed={viewMode === mode}
                        onClick={() => setViewMode(mode)}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.78rem' }}
                      >
                        <Icon size={13} aria-hidden="true" />
                        {label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    className={sidebarCollapsed ? 'selected' : ''}
                    aria-pressed={sidebarCollapsed}
                    onClick={toggleSidebar}
                    title={sidebarCollapsed ? '사이드바 펼치기 (Ctrl+\\)' : '집중 편집 (Ctrl+\\)'}
                    aria-label={sidebarCollapsed ? '집중 편집 해제' : '집중 편집'}
                  >
                    {sidebarCollapsed ? (
                      <Minimize2 size={13} aria-hidden="true" />
                    ) : (
                      <Maximize2 size={13} aria-hidden="true" />
                    )}
                  </button>

                  <button
                    type="button"
                    className={findOpen ? 'selected' : ''}
                    onClick={() => setFindOpen((v) => !v)}
                    title="문서 내 찾기/바꾸기 (Ctrl/Cmd+F)"
                    aria-label="문서 내 찾기"
                  >
                    <Search size={13} aria-hidden="true" />
                  </button>

                  <details className="document-options" ref={optionsMenuRef}>
                    <summary>
                      <MoreHorizontal size={14} aria-hidden="true" />
                      <span>더보기</span>
                    </summary>
                    <div className="row document-options-menu">
                      <button
                        type="button"
                        className={outlineOpen ? 'selected' : ''}
                        onClick={() => { setOutlineOpen((v) => !v); closeOptionsMenu(); }}
                      >
                        <BookOpen size={14} aria-hidden="true" />
                        <span>문서 목차 ({headings.length})</span>
                      </button>

                      <button
                        type="button"
                        className={livePreviewEnabled ? 'selected' : ''}
                        onClick={() => {
                          const next = !livePreviewEnabled;
                          setLivePreviewEnabled(next);
                          try { localStorage.setItem('syna:editor:live', next ? '1' : '0'); } catch {}
                          setNotice(`실시간 서식: ${next ? '켜짐' : '꺼짐'}`);
                          closeOptionsMenu();
                        }}
                      >
                        <Eye size={14} aria-hidden="true" />
                        <span>실시간 서식: {livePreviewEnabled ? '켜짐' : '꺼짐'}</span>
                      </button>

                      <div className="document-options-sep" aria-hidden="true" />

                      <button
                        type="button"
                        className={linksPanelOpen ? 'selected' : ''}
                        onClick={() => { setLinksPanelOpen((v) => !v); closeOptionsMenu(); }}
                      >
                        <Link2 size={14} aria-hidden="true" />
                        <span>링크 ({outgoingLinks.length}/{backlinks.length})</span>
                      </button>

                      <button type="button" onClick={() => jumpToExtras('note-attachments-section')}>
                        <Paperclip size={14} aria-hidden="true" />
                        <span>첨부파일로 이동</span>
                      </button>
                      <button type="button" onClick={() => jumpToExtras('note-shares-section')}>
                        <Share2 size={14} aria-hidden="true" />
                        <span>공유 관리로 이동</span>
                      </button>
                      <button type="button" onClick={() => jumpToExtras('note-proposals-section')}>
                        <Link2 size={14} aria-hidden="true" />
                        <span>수정 제안으로 이동</span>
                      </button>

                      {selectedNote.owner && (
                        <button
                          type="button"
                          className={versionsOpen ? 'selected' : ''}
                          aria-expanded={versionsOpen}
                          onClick={() => { handleToggleVersions(); closeOptionsMenu(); }}
                        >
                          <History size={14} aria-hidden="true" />
                          <span>버전</span>
                        </button>
                      )}

                      {canModifyCurrent && (
                        <button
                          type="button"
                          onClick={() => { closeOptionsMenu(); importReplaceInputRef.current?.click(); }}
                          title="현재 문서로 마크다운 파일 불러오기"
                        >
                          <Upload size={14} aria-hidden="true" />
                          <span>불러오기</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => { handleExportFile(); closeOptionsMenu(); }}
                        title="마크다운 파일로 내보내기 (미수정 시 원본 바이트 유지)"
                      >
                        <Download size={14} aria-hidden="true" />
                        <span>내보내기</span>
                      </button>
                      {selectedNote.owner && !selectedNote.trashed && (
                        <button
                          type="button"
                          className="danger"
                          onClick={() => { closeOptionsMenu(); void handleToggleTrash(selectedNote, true); }}
                          title="휴지통으로 이동"
                          aria-label="휴지통으로 이동"
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          <span>휴지통으로 이동</span>
                        </button>
                      )}
                    </div>
                  </details>
                </div>
              </div>

              {/* Editor Formatting & Block Toolbar */}
              {viewMode !== 'preview' && canModifyCurrent && (
                <details className="format-tools">
                  <summary>서식 및 블록 도구</summary>
                <div
                  className="row"
                  role="toolbar"
                  aria-label="편집 도구 모음"
                  style={{
                    gap: '0.3rem',
                    paddingTop: '0.45rem',
                    borderTop: '1px solid var(--syna-border)',
                    fontSize: '0.78rem',
                  }}
                >
                  <FormatButtons viewRef={viewRef} />
                  <button
                    type="button"
                    aria-label="슬래시 블록 삽입 메뉴"
                    onClick={() => {
                      const view = viewRef.current;
                      if (!view || view.state.readOnly) return;
                      view.focus();
                      setSelectionPos(null);
                      const sel = view.state.selection.main;
                      view.dispatch({ effects: EditorView.scrollIntoView(sel.to, { y: 'center' }) });
                      setSlashMenu((prev) => ({
                        open: !prev.open,
                        query: '',
                        from: sel.from,
                        to: sel.to,
                        activeIndex: 0,
                      }));
                    }}
                  >
                    / 삽입
                  </button>
                  <button
                    type="button"
                    aria-label="정보 콜아웃 삽입"
                    onClick={() => applySlashItem(SLASH_ITEMS.find((i) => i.id === 'callout-info')!)}
                  >
                    콜아웃
                  </button>
                  <button
                    type="button"
                    aria-label="토글 블록 삽입"
                    onClick={() => applySlashItem(SLASH_ITEMS.find((i) => i.id === 'toggle')!)}
                  >
                    토글
                  </button>
                  <button
                    type="button"
                    aria-label="2단 컬럼 블록 삽입"
                    onClick={() => applySlashItem(SLASH_ITEMS.find((i) => i.id === 'columns')!)}
                  >
                    2단 컬럼
                  </button>
                  <button
                    type="button"
                    aria-label="위키 링크 삽입"
                    onClick={() => applySlashItem(SLASH_ITEMS.find((i) => i.id === 'wikilink')!)}
                  >
                    [[링크]]
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (viewRef.current) moveLinesInView(viewRef.current, 'up');
                    }}
                    title="현재 줄 위로 이동 (Alt+↑)"
                    aria-label="현재 줄 위로 이동"
                  >
                    <ArrowUp size={12} aria-hidden="true" /> 줄
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (viewRef.current) moveLinesInView(viewRef.current, 'down');
                    }}
                    title="현재 줄 아래로 이동 (Alt+↓)"
                    aria-label="현재 줄 아래로 이동"
                  >
                    <ArrowDown size={12} aria-hidden="true" /> 줄
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (viewRef.current) moveBlockInView(viewRef.current, 'up');
                    }}
                    title="현재 블록 위로 이동 (Shift+Alt+↑)"
                    aria-label="현재 블록 위로 이동"
                  >
                    <ArrowUp size={12} aria-hidden="true" /> 블록
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (viewRef.current) moveBlockInView(viewRef.current, 'down');
                    }}
                    title="현재 블록 아래로 이동 (Shift+Alt+↓)"
                    aria-label="현재 블록 아래로 이동"
                  >
                    <ArrowDown size={12} aria-hidden="true" /> 블록
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleFormatOption('bom')}
                    aria-label="UTF-8 BOM 포함 여부 전환"
                    aria-pressed={Boolean(currentByteMeta?.hasBom)}
                    title="내보내기/저장 시 UTF-8 BOM 포함 여부 전환"
                  >
                    BOM: {currentByteMeta?.hasBom ? '켬' : '끔'}
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleFormatOption('eol')}
                    aria-label="줄바꿈 형식 전환"
                    title="내보내기/저장 시 줄바꿈 형식 전환"
                  >
                    줄바꿈: {(currentByteMeta?.lineEnding ?? 'lf').toUpperCase()}
                  </button>
                </div>
                </details>
              )}

              {/* In-document Find & Replace Bar */}
              {findOpen && (
                <div
                  className="row"
                  role="search"
                  aria-label="문서 내 찾기 및 바꾸기"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setFindOpen(false);
                      viewRef.current?.focus();
                    }
                  }}
                  style={{
                    gap: '0.4rem',
                    alignItems: 'center',
                    paddingTop: '0.45rem',
                    borderTop: '1px solid var(--syna-border)',
                  }}
                >
                  <input
                    ref={findInputRef}
                    type="text"
                    value={findQuery}
                    onChange={(e) => {
                      setFindQuery(e.target.value);
                      setFindMatchIndex(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        jumpToMatch(e.shiftKey ? findMatchIndex - 1 : findMatchIndex + 1);
                      }
                    }}
                    placeholder="문서 내 찾기..."
                    aria-label="찾을 문자열"
                  />
                  <span className="muted" style={{ fontSize: '0.8rem', minWidth: '52px' }}>
                    {findMatches.length > 0
                      ? `${Math.min(findMatchIndex + 1, findMatches.length)} / ${findMatches.length}`
                      : '0 / 0'}
                  </span>
                  <button
                    type="button"
                    disabled={findMatches.length === 0}
                    onClick={() => jumpToMatch(findMatchIndex - 1)}
                    aria-label="이전 일치 항목"
                  >
                    이전
                  </button>
                  <button
                    type="button"
                    disabled={findMatches.length === 0}
                    onClick={() => jumpToMatch(findMatchIndex + 1)}
                    aria-label="다음 일치 항목"
                  >
                    다음
                  </button>
                  <label className="row muted" style={{ fontSize: '0.78rem', gap: '0.25rem', alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={findCaseSensitive}
                      onChange={(e) => setFindCaseSensitive(e.target.checked)}
                    />
                    대소문자
                  </label>
                  {editorEditable && (
                    <>
                      <input
                        type="text"
                        value={replaceQuery}
                        onChange={(e) => setReplaceQuery(e.target.value)}
                        placeholder="바꿀 문자열..."
                        aria-label="바꿀 문자열"
                      />
                      <button
                        type="button"
                        disabled={findMatches.length === 0}
                        onClick={handleReplaceCurrent}
                      >
                        바꾸기
                      </button>
                      <button
                        type="button"
                        disabled={findMatches.length === 0}
                        onClick={handleReplaceAll}
                      >
                        모두 바꾸기
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => setFindOpen(false)}
                    aria-label="찾기 닫기"
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            {editorEditable && viewRef.current && viewMode !== 'preview' && (
              slashMenu.open ? (
                <WritingPopup view={viewRef.current} pos={slashMenu.to} close={closePopup}
                  active={filteredSlashItems.length ? slashMenu.activeIndex : undefined}>
                  <div className="row">
                    <span className="muted">↑ ↓ 선택 · Enter 삽입</span>
                    <button type="button" aria-label="슬래시 메뉴 닫기" onClick={closePopup}>
                      <X size={16} aria-hidden="true" />
                    </button>
                  </div>
                  {filteredSlashItems.length === 0 ? <p role="status">일치하는 블록이 없습니다.</p> : (
                    <div id="writing-options" role="listbox" aria-label="슬래시 블록 삽입 메뉴">
                      {filteredSlashItems.map((item, idx) => (
                        <button key={item.id} type="button" role="option" id={`writing-option-${idx}`}
                          tabIndex={-1} aria-selected={idx === slashMenu.activeIndex}
                          onClick={() => applySlashItem(item, { from: slashMenu.from, to: slashMenu.to })}>
                          <strong>{item.label}</strong>
                          <span className="muted">{item.description}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </WritingPopup>
              ) : selectionPos !== null && (
                <WritingPopup view={viewRef.current} pos={selectionPos} above close={closePopup}>
                  <div role="group" aria-label="선택 서식"><FormatButtons viewRef={viewRef} /></div>
                </WritingPopup>
              )
            )}

            {outlineOpen && (
              <nav className="writing-outline" aria-label="문서 목차" ref={outlinePanelRef} tabIndex={-1}>
                <div className="writing-outline-head">
                  <strong>목차</strong>
                  <button
                    type="button"
                    className="ghost"
                    style={{ minHeight: 26, padding: '2px 6px', fontSize: '0.78rem' }}
                    onClick={() => setOutlineOpen(false)}
                    aria-label="목차 닫기"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
                {headings.length === 0 ? (
                  <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                    제목(#, ##, ###)을 작성하면 목차가 자동으로 채워집니다.
                  </p>
                ) : (
                  <div className="writing-outline-list">
                    {headings.map((h, i) => (
                      <button
                        key={`${h.line}-${i}`}
                        type="button"
                        className={`writing-outline-item level-${h.level}`}
                        onClick={() => {
                          const view = viewRef.current;
                          if (!view) return;
                          const ln = Math.min(h.line, view.state.doc.lines);
                          const info = view.state.doc.line(ln);
                          view.dispatch({
                            selection: { anchor: info.from },
                            scrollIntoView: true,
                          });
                          view.focus();
                        }}
                      >
                        {h.text}
                      </button>
                    ))}
                  </div>
                )}
              </nav>
            )}

            {contextMenu && viewRef.current && viewMode !== 'preview' && (
              <EditorContextMenu
                pos={contextMenu}
                view={viewRef.current}
                editable={editorEditable}
                onMoveLine={(dir) => viewRef.current && moveLinesInView(viewRef.current, dir)}
                onClose={() => setContextMenu(null)}
              />
            )}

            <div
              ref={writingPageRef}
              className={`writing-page writing-${viewMode}${resizingWidth ? ' is-resizing' : ''}`}
              data-editor-font={me.preferences?.editor_font ?? 'sans'}
              style={
                {
                  '--doc-width': `${docWidth}px`,
                  display: 'grid',
                  gridTemplateColumns:
                    viewMode === 'split' ? 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' : '1fr',
                  gap: '0.75rem',
                  alignItems: 'stretch',
                } as React.CSSProperties
              }
            >
              {viewMode !== 'split' && (
                <>
                  <div
                    className="doc-resize-handle is-left"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="문서 왼쪽 너비 조절"
                    title="좌우로 드래그하여 문서 너비 조절 · 더블클릭 기본 너비"
                    onPointerDown={(e) => startWidthResize('left', e)}
                    onDoubleClick={resetDocWidth}
                  />
                  <div
                    className="doc-resize-handle is-right"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="문서 오른쪽 너비 조절"
                    title="좌우로 드래그하여 문서 너비 조절 · 더블클릭 기본 너비"
                    onPointerDown={(e) => startWidthResize('right', e)}
                    onDoubleClick={resetDocWidth}
                  />
                  {resizingWidth && (
                    <div className="doc-width-indicator" aria-live="polite">
                      {docWidth}px
                    </div>
                  )}
                </>
              )}
              {viewMode !== 'preview' && (
                <div className="stack syna-enter" style={{ minWidth: 0, gap: '0.35rem' }}>
                  <textarea
                    rows={1}
                    ref={titleInput}
                    className="writing-title"
                    value={title}
                    onChange={event => handleTitleChange(event.target.value.replace(/[\r\n]+/g, ' '))}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        event.preventDefault();
                        viewRef.current?.focus();
                      }
                    }}
                    readOnly={!editorEditable}
                    aria-label="문서 제목"
                    placeholder="제목 없음"
                    aria-invalid={titleMissing || undefined}
                    aria-describedby={titleMissing ? 'writing-title-error' : undefined}
                  />
                  {titleMissing && selectedNote && (
                    <div className="writing-title-error">
                      <span id="writing-title-error" className="danger">
                        제목이 비어 있습니다. 본문은 이전 제목 “{selectedNote.title}”(으)로 저장합니다.
                      </span>
                      <button type="button" onClick={() => handleTitleChange(selectedNote.title)}>
                        이전 제목 되돌리기
                      </button>
                    </div>
                  )}
                  <div
                    ref={editorHostRef}
                    aria-label="마크다운 편집기"
                    className="writing-body"
                    onClick={(e) => {
                      const view = viewRef.current;
                      if (!view || e.target !== e.currentTarget) return;
                      view.dispatch({ selection: { anchor: view.state.doc.length } });
                      view.focus();
                    }}
                    onContextMenu={(e) => {
                      if (e.shiftKey || !viewRef.current) return;
                      e.preventDefault();
                      setContextMenu({ x: e.clientX, y: e.clientY });
                    }}
                  />
                  <div className="row muted" style={{ fontSize: '0.76rem', justifyContent: 'space-between' }}>
                    <span>
                      {docStats.lines}줄 · {docStats.words}단어 · {docStats.chars}자
                    </span>
                    <span>
                      Ctrl/Cmd+B 굵게 · Ctrl/Cmd+I 기울임 · Ctrl/Cmd+S 저장 · Ctrl/Cmd+F 찾기 · Alt+↑/↓ 줄 이동 · Shift+Alt+↑/↓ 블록 이동
                    </span>
                  </div>
                </div>
              )}

              {viewMode !== 'edit' && (
                <div
                  className={`${viewMode === 'split' ? 'panel scroll md-preview md-preview-split' : 'md-preview md-preview-flow'} syna-enter`}
                  aria-label="마크다운 미리보기"
                  style={
                    viewMode === 'split'
                      ? {
                          padding: '1rem',
                          minHeight: '400px',
                          maxHeight: '72vh',
                          minWidth: 0,
                        }
                      : {
                          padding: '0.25rem 0 4rem',
                          minHeight: 'max(22rem, 48vh)',
                          minWidth: 0,
                        }
                  }
                >
                  <h1 className="writing-preview-title">
                    {title || '(제목 없음)'}
                  </h1>
                  <ErrorBoundary
                    resetKey={body}
                    message="미리보기를 표시하지 못했습니다. 편집 화면에서 내용을 확인해 주세요."
                  >
                    <RichPreview
                      content={body}
                      wikiLookup={wikiLookup}
                      onNavigateWiki={(target, isEmbed) => void handleNavigateWiki(target, isEmbed)}
                      onToggleCheckbox={editorEditable ? togglePreviewTaskAtIndex : undefined}
                    />
                  </ErrorBoundary>
                </div>
              )}
            </div>

            {/* Wiki Links & Backlinks Panel */}
            {linksPanelOpen && (
              <div className="panel stack link-panel" ref={linksPanelRef} tabIndex={-1} style={{ padding: '0.75rem', gap: '0.75rem' }}>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                    <Link2 size={15} aria-hidden="true" />
                    위키 링크 & 백링크
                  </strong>
                  <button
                    type="button"
                    onClick={() => setLinksPanelOpen(false)}
                    aria-label="링크 패널 닫기"
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
                    gap: '0.75rem',
                  }}
                >
                  <div className="stack" style={{ gap: '0.4rem' }}>
                    <span className="muted" style={{ fontSize: '0.82rem', fontWeight: 600 }}>
                      이 문서가 가리키는 링크 ({outgoingLinks.length})
                    </span>
                    {outgoingLinks.length === 0 ? (
                      <p className="muted" style={{ fontSize: '0.82rem' }}>
                        본문에 [[문서 제목]] 형식의 위키 링크가 없습니다.
                      </p>
                    ) : (
                      <div className="row" style={{ gap: '0.35rem' }}>
                        {outgoingLinks.map((lnk) => {
                          const exists = Boolean(resolveWikiTarget(wikiLookup, lnk.target));
                          return (
                            <button
                              key={lnk.target}
                              type="button"
                              onClick={() => void handleNavigateWiki(lnk.target)}
                              style={{ fontSize: '0.8rem' }}
                            >
                              {exists ? `[[${lnk.label}]]` : `+ [[${lnk.label}]] 생성`}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="stack" style={{ gap: '0.4rem' }}>
                    <span className="muted" style={{ fontSize: '0.82rem', fontWeight: 600 }}>
                      이 문서를 참조하는 백링크 ({backlinks.length})
                    </span>
                    {backlinks.length === 0 ? (
                      <p className="muted" style={{ fontSize: '0.82rem' }}>
                        이 문서를 연결한 다른 문서가 아직 없습니다.
                      </p>
                    ) : (
                      <div className="stack" style={{ gap: '0.35rem' }}>
                        {backlinks.map((bl) => (
                          <button
                            key={bl.note.id}
                            type="button"
                            onClick={() => selectNote(bl.note.id)}
                            className="panel stack"
                            style={{ textAlign: 'left', padding: '0.45rem 0.6rem', gap: '0.2rem' }}
                          >
                            <strong style={{ fontSize: '0.85rem' }}>{bl.note.title}</strong>
                            <span className="muted" style={{ fontSize: '0.76rem' }}>
                              {bl.snippet}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Version History & Diff Panel (Owner only) */}
            {versionsOpen && selectedNote.owner && (
              <div ref={versionsPanelRef} tabIndex={-1} className="panel stack" style={{ padding: '0.75rem', gap: '0.75rem' }}>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                    <History size={15} aria-hidden="true" />
                    버전 이력 및 비교 (소유자 전용)
                  </strong>
                  <div className="row" style={{ gap: '0.35rem' }}>
                    <button
                      type="button"
                      onClick={() => void loadVersions(selectedNote.id)}
                      disabled={versionsLoading}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setVersionsOpen(false)}
                      aria-label="버전 패널 닫기"
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {versionsLoading ? (
                  <SkeletonList rows={3} label="버전 목록을 불러오는 중…" />
                ) : versions.length === 0 ? (
                  <p className="muted">저장된 이전 버전이 없습니다.</p>
                ) : (
                  <div className="version-panel-grid">
                    <div
                      className="stack scroll"
                      style={{ maxHeight: '300px', gap: '0.3rem' }}
                      role="listbox"
                      aria-label="버전 목록"
                    >
                      {versions.map((v) => {
                        const active = v.version === compareVersion;
                        return (
                          <button
                            key={v.version}
                            type="button"
                            role="option"
                            aria-selected={active}
                            className={`stack ${active ? 'selected' : ''}`}
                            onClick={() => setCompareVersion(v.version)}
                            style={{ textAlign: 'left', padding: '0.45rem 0.6rem', gap: '0.15rem' }}
                          >
                            <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
                              <strong>v{v.version}</strong>
                              <span className="muted" style={{ fontSize: '0.74rem' }}>
                                {v.body.length}자
                              </span>
                            </div>
                            <span
                              className="muted"
                              style={{
                                fontSize: '0.78rem',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                width: '100%',
                              }}
                            >
                              {v.title || '(제목 없음)'}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedCompareVersionObj && versionDiff && (
                      <div className="stack" style={{ minWidth: 0, gap: '0.5rem' }}>
                        <div
                          className="row version-detail-head"
                          style={{ justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}
                        >
                          <span style={{ fontSize: '0.85rem' }}>
                            <strong>v{selectedCompareVersionObj.version}</strong> →{' '}
                            <strong>현재 편집본 (v{selectedNote.version})</strong>{' '}
                            <span style={{ color: 'var(--syna-success)' }}>+{versionDiff.added}</span>{' '}
                            <span style={{ color: 'var(--syna-danger)' }}>-{versionDiff.removed}</span>
                          </span>
                          <div className="row" style={{ gap: '0.35rem' }}>
                            <button
                              type="button"
                              className="primary"
                              onClick={() =>
                                void handleRestoreVersionAsNewNote(selectedCompareVersionObj)
                              }
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.8rem' }}
                            >
                              <Copy size={13} aria-hidden="true" />
                              새 문서로 복원
                            </button>
                            {canModifyCurrent && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleApplyVersionToCurrent(selectedCompareVersionObj)
                                }
                                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.8rem' }}
                              >
                                <RotateCcw size={13} aria-hidden="true" />
                                현재 문서에 새 버전으로 적용
                              </button>
                            )}
                          </div>
                        </div>

                        {selectedCompareVersionObj.title !== title && (
                          <div className="muted" style={{ fontSize: '0.82rem' }}>
                            제목 변경: <del>{selectedCompareVersionObj.title}</del> →{' '}
                            <strong>{title}</strong>
                          </div>
                        )}

                        <div
                          className="scroll version-diff"
                          style={{
                            maxHeight: '260px',
                            border: '1px solid var(--syna-border)',
                            borderRadius: '6px',
                            fontFamily: 'var(--syna-font-mono)',
                            fontSize: '0.8rem',
                          }}
                        >
                          {versionDiff.lines.map((line, idx) => (
                            <div
                              key={idx}
                              style={{
                                display: 'flex',
                                gap: '0.5rem',
                                padding: '0.1rem 0.5rem',
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                background:
                                  line.type === 'add'
                                    ? 'var(--syna-diff-add-bg)'
                                    : line.type === 'del'
                                      ? 'var(--syna-diff-del-bg)'
                                      : 'transparent',
                              }}
                            >
                              <span className="muted" style={{ minWidth: '2.2rem', textAlign: 'right' }}>
                                {line.oldNum ?? ''}
                              </span>
                              <span className="muted" style={{ minWidth: '2.2rem', textAlign: 'right' }}>
                                {line.newNum ?? ''}
                              </span>
                              <span style={{ fontWeight: 600, minWidth: '0.9rem' }}>
                                {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                              </span>
                              <span style={{ flex: 1 }}>{line.text}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Extras Component mounted whenever a note is selected */}
            <details open className="panel" style={{ padding: '0.75rem' }}>
              <summary
                style={{
                  cursor: 'pointer',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.35rem',
                }}
              >
                <ChevronDown size={14} aria-hidden="true" />
                <ChevronRight size={14} style={{ display: 'none' }} aria-hidden="true" />
                공유 · 댓글 · 승인 및 부가 기능
              </summary>
              <div style={{ marginTop: '0.6rem' }}>
                <Extras
                  me={me}
                  note={selectedNote}
                  refresh={() => void load()}
                  proposalRevision={proposalRevision}
                />
              </div>
            </details>
          </>
        )}
      </section>
    </div>
  );
}
