import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { EditorView } from '@codemirror/view';
import {
  ArrowDown,
  ArrowUp,
  Bold,
  CheckSquare,
  ChevronRight,
  Code,
  Copy,
  FileCode2,
  GitBranch,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  Info,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Scissors,
  Sigma,
  Strikethrough,
  Table,
  ClipboardPaste,
  CopyPlus,
} from 'lucide-react';
import {
  duplicateCurrentLine,
  formatSelection,
  insertBlockAtCursor,
  insertLinkAroundSelection,
  turnLineInto,
  wrapWikiLink,
  type BlockKind,
} from './WritingTools';

export interface EditorContextMenuState {
  x: number;
  y: number;
}

export function EditorContextMenu({
  pos,
  view,
  editable,
  onMoveLine,
  onClose,
}: {
  pos: EditorContextMenuState;
  view: EditorView;
  editable: boolean;
  onMoveLine: (dir: 'up' | 'down') => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const pad = 10;
    const rect = el.getBoundingClientRect();
    const maxX = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxY = Math.max(pad, window.innerHeight - rect.height - pad);
    el.style.left = `${Math.min(pos.x, maxX)}px`;
    el.style.top = `${Math.min(pos.y, maxY)}px`;
  }, [pos.x, pos.y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        view.focus();
      }
    };
    const onBlur = () => onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [onClose, view]);

  function run(fn: () => void) {
    fn();
    onClose();
    view.focus();
  }

  function handleTurn(kind: BlockKind) {
    run(() => turnLineInto(view, kind));
  }

  function handleInsert(snippet: string, cursorOffset?: number) {
    run(() => insertBlockAtCursor(view, snippet, cursorOffset));
  }

  async function handleCopy(cut: boolean) {
    const { from, to } = view.state.selection.main;
    const selected = from !== to ? view.state.sliceDoc(from, to) : view.state.doc.lineAt(from).text;
    try {
      await navigator.clipboard.writeText(selected);
      if (cut && editable && from !== to) {
        view.dispatch({ changes: { from, to, insert: '' }, userEvent: 'delete.cut' });
      }
    } catch {
      // ignore if clipboard blocked
    }
    onClose();
    view.focus();
  }

  async function handlePaste() {
    if (!editable) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
          scrollIntoView: true,
          userEvent: 'input.paste',
        });
      }
    } catch {
      // ignore if clipboard blocked
    }
    onClose();
    view.focus();
  }

  return createPortal(
    <div
      ref={menuRef}
      className="editor-context-menu"
      role="dialog"
      aria-label="문서 편집 빠른 메뉴"
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {editable && (
        <>
          <div className="ecm-section-label">서식</div>
          <div className="ecm-inline-bar">
            <button type="button" title="굵게 (Ctrl+B)" aria-label="굵게" onClick={() => run(() => formatSelection(view, '**'))}>
              <Bold size={14} aria-hidden="true" />
            </button>
            <button type="button" title="기울임 (Ctrl+I)" aria-label="기울임" onClick={() => run(() => formatSelection(view, '*'))}>
              <Italic size={14} aria-hidden="true" />
            </button>
            <button type="button" title="취소선 (Ctrl+Shift+X)" aria-label="취소선" onClick={() => run(() => formatSelection(view, '~~'))}>
              <Strikethrough size={14} aria-hidden="true" />
            </button>
            <button type="button" title="형광펜 (Ctrl+Shift+H)" aria-label="형광펜" onClick={() => run(() => formatSelection(view, '=='))}>
              <Highlighter size={14} aria-hidden="true" />
            </button>
            <button type="button" title="인라인 코드 (Ctrl+E)" aria-label="인라인 코드" onClick={() => run(() => formatSelection(view, '`'))}>
              <Code size={14} aria-hidden="true" />
            </button>
            <button type="button" title="링크 삽입" aria-label="링크 삽입" onClick={() => run(() => insertLinkAroundSelection(view))}>
              <Link2 size={14} aria-hidden="true" />
            </button>
            <button type="button" title="위키 링크 [[문서]]" aria-label="위키 링크" onClick={() => run(() => wrapWikiLink(view))}>
              <span style={{ fontSize: '0.72rem', fontWeight: 700 }}>[[]]</span>
            </button>
          </div>

          <div className="ecm-divider" />
          <div className="ecm-section-label">블록 전환</div>
          <div className="ecm-grid-2">
            <button type="button" onClick={() => handleTurn('paragraph')}>
              <Pilcrow size={14} aria-hidden="true" />
              <span>본문</span>
            </button>
            <button type="button" onClick={() => handleTurn('h1')}>
              <Heading1 size={14} aria-hidden="true" />
              <span>제목 1</span>
            </button>
            <button type="button" onClick={() => handleTurn('h2')}>
              <Heading2 size={14} aria-hidden="true" />
              <span>제목 2</span>
            </button>
            <button type="button" onClick={() => handleTurn('h3')}>
              <Heading3 size={14} aria-hidden="true" />
              <span>제목 3</span>
            </button>
            <button type="button" onClick={() => handleTurn('bullet')}>
              <List size={14} aria-hidden="true" />
              <span>글머리 목록</span>
            </button>
            <button type="button" onClick={() => handleTurn('ordered')}>
              <ListOrdered size={14} aria-hidden="true" />
              <span>번호 목록</span>
            </button>
            <button type="button" onClick={() => handleTurn('todo')}>
              <CheckSquare size={14} aria-hidden="true" />
              <span>체크리스트</span>
            </button>
            <button type="button" onClick={() => handleTurn('quote')}>
              <Quote size={14} aria-hidden="true" />
              <span>인용구</span>
            </button>
          </div>

          <div className="ecm-divider" />
          <div className="ecm-section-label">블록 삽입</div>
          <div className="ecm-list">
            <button
              type="button"
              onClick={() =>
                handleInsert(
                  '```mermaid\nflowchart LR\n  A["요청"] --> B["처리"]\n  B --> C["완료"]\n```\n',
                )
              }
            >
              <GitBranch size={14} aria-hidden="true" />
              <span>Mermaid 다이어그램</span>
              <span className="ecm-kbd">mermaid</span>
            </button>
            <button
              type="button"
              onClick={() =>
                handleInsert('| 항목 | 내용 | 상태 |\n| --- | --- | --- |\n| 예시 | 설명 | 진행 중 |\n')
              }
            >
              <Table size={14} aria-hidden="true" />
              <span>표 삽입 (GFM)</span>
            </button>
            <button
              type="button"
              onClick={() => handleInsert('```ts\n// 코드를 입력하세요\n```\n', 6)}
            >
              <FileCode2 size={14} aria-hidden="true" />
              <span>코드 블록</span>
            </button>
            <button
              type="button"
              onClick={() => handleInsert('> [!NOTE] 참고\n> 핵심 내용을 입력하세요.\n')}
            >
              <Info size={14} aria-hidden="true" />
              <span>콜아웃 (옵시디언/GitHub)</span>
            </button>
            <button
              type="button"
              onClick={() => handleInsert(':::toggle 세부 내용\n여기에 상세 내용을 입력하세요.\n:::\n')}
            >
              <ChevronRight size={14} aria-hidden="true" />
              <span>토글 접기 블록</span>
            </button>
            <button
              type="button"
              onClick={() => handleInsert('$$\nE = mc^2\n$$\n')}
            >
              <Sigma size={14} aria-hidden="true" />
              <span>수식 블록 (LaTeX)</span>
            </button>
            <button type="button" onClick={() => handleInsert('\n---\n\n')}>
              <Minus size={14} aria-hidden="true" />
              <span>구분선</span>
            </button>
          </div>

          <div className="ecm-divider" />
        </>
      )}

      <div className="ecm-section-label">편집</div>
      <div className="ecm-list">
        <button type="button" onClick={() => void handleCopy(false)}>
          <Copy size={14} aria-hidden="true" />
          <span>복사</span>
          <span className="ecm-kbd">Ctrl+C</span>
        </button>
        {editable && (
          <>
            <button type="button" onClick={() => void handleCopy(true)}>
              <Scissors size={14} aria-hidden="true" />
              <span>잘라내기</span>
              <span className="ecm-kbd">Ctrl+X</span>
            </button>
            <button type="button" onClick={() => void handlePaste()}>
              <ClipboardPaste size={14} aria-hidden="true" />
              <span>붙여넣기</span>
              <span className="ecm-kbd">Ctrl+V</span>
            </button>
            <button type="button" onClick={() => run(() => duplicateCurrentLine(view))}>
              <CopyPlus size={14} aria-hidden="true" />
              <span>현재 줄 복제</span>
            </button>
            <button type="button" onClick={() => run(() => onMoveLine('up'))}>
              <ArrowUp size={14} aria-hidden="true" />
              <span>줄 위로 이동</span>
              <span className="ecm-kbd">Alt+↑</span>
            </button>
            <button type="button" onClick={() => run(() => onMoveLine('down'))}>
              <ArrowDown size={14} aria-hidden="true" />
              <span>줄 아래로 이동</span>
              <span className="ecm-kbd">Alt+↓</span>
            </button>
          </>
        )}
      </div>

      <div className="ecm-hint">Shift+우클릭으로 브라우저 기본 메뉴 열기</div>
    </div>,
    document.body,
  );
}
