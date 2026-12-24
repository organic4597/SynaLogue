import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { EditorView } from '@codemirror/view';
import './writing.css';

export const writingStyle = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.heading1, class: 'md-h1' },
    { tag: tags.heading2, class: 'md-h2' },
    { tag: tags.heading3, class: 'md-h3' },
    { tag: [tags.heading4, tags.heading5, tags.heading6, tags.strong], class: 'md-strong' },
    { tag: tags.emphasis, class: 'md-em' },
    { tag: tags.strikethrough, class: 'md-strike' },
    { tag: tags.monospace, class: 'md-code' },
    { tag: tags.quote, class: 'md-quote' },
    { tag: tags.list, class: 'md-list' },
    { tag: tags.link, class: 'md-link' },
    { tag: [tags.processingInstruction, tags.atom], class: 'md-marker' },
  ]),
);

export const formats = [
  { label: '굵게', marker: '**', key: 'b', symbol: <b>B</b> },
  { label: '기울임', marker: '*', key: 'i', symbol: <i>I</i> },
  { label: '취소선', marker: '~~', key: 'Shift-x', symbol: <s>S</s> },
  { label: '형광펜', marker: '==', key: 'Shift-h', symbol: <mark className="fmt-mark">H</mark> },
  { label: '인라인 코드', marker: '`', key: 'e', symbol: '<>' },
];

export type BlockKind =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'ordered'
  | 'todo'
  | 'quote';

const BLOCK_PREFIX_RE = /^(?:\s*)(?:#{1,6}\s+|-\s+\[[ xX]\]\s+|[-*+]\s+|\d+\.\s+|>\s+)/;

export function formatSelection(view: EditorView, marker: string) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const size = marker.length;
  const text = view.state.sliceDoc(from, to);
  const left = view.state.sliceDoc(Math.max(0, from - size), from);
  const right = view.state.sliceDoc(to, to + size);
  // A pair of adjacent closing/opening delimiters can belong to different words.
  const token = syntaxTree(view.state).resolveInner(from, -1);
  const pair = token.parent;
  const unwrap =
    left === marker &&
    right === marker &&
    (from === to ||
      marker === '==' ||
      (token.name.endsWith('Mark') &&
        token.from === from - size &&
        pair?.from === token.from &&
        pair.to === to + size));
  const offset = unwrap ? -size : size;
  view.dispatch({
    changes: unwrap
      ? { from: from - size, to: to + size, insert: text }
      : { from, to, insert: marker + text + marker },
    selection: { anchor: from + offset, head: to + offset },
    scrollIntoView: true,
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

export function turnLineInto(view: EditorView, kind: BlockKind) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const startLine = view.state.doc.lineAt(from).number;
  const endLine = view.state.doc.lineAt(to).number;
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let ord = 1;
  for (let ln = startLine; ln <= endLine; ln += 1) {
    const line = view.state.doc.line(ln);
    const stripped = line.text.replace(BLOCK_PREFIX_RE, '');
    let prefix = '';
    if (kind === 'h1') prefix = '# ';
    else if (kind === 'h2') prefix = '## ';
    else if (kind === 'h3') prefix = '### ';
    else if (kind === 'bullet') prefix = '- ';
    else if (kind === 'ordered') prefix = `${ord++}. `;
    else if (kind === 'todo') prefix = '- [ ] ';
    else if (kind === 'quote') prefix = '> ';
    changes.push({ from: line.from, to: line.to, insert: prefix + stripped });
  }
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.turn' });
  view.focus();
  return true;
}

export function insertLinkAroundSelection(view: EditorView) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to) || '링크 텍스트';
  const insert = `[${selected}](https://)`;
  const urlStart = from + selected.length + 3;
  const urlEnd = from + insert.length - 1;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: urlStart, head: urlEnd },
    scrollIntoView: true,
    userEvent: 'input.link',
  });
  view.focus();
  return true;
}

export function wrapWikiLink(view: EditorView) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  const label = selected || '문서 제목';
  const insert = `[[${label}]]`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + 2, head: from + 2 + label.length },
    scrollIntoView: true,
    userEvent: 'input.wikilink',
  });
  view.focus();
  return true;
}

export function insertBlockAtCursor(view: EditorView, snippet: string, cursorOffset?: number) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  const needLeadingNl = line.text.trim().length > 0 && from === to && from === line.to;
  const text = (needLeadingNl ? '\n' : '') + snippet;
  const anchor =
    cursorOffset !== undefined ? from + (needLeadingNl ? 1 : 0) + cursorOffset : from + text.length;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor },
    scrollIntoView: true,
    userEvent: 'input.block',
  });
  view.focus();
  return true;
}

export function duplicateCurrentLine(view: EditorView) {
  if (view.state.readOnly || view.composing) return false;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  view.dispatch({
    changes: { from: line.to, to: line.to, insert: '\n' + line.text },
    selection: { anchor: line.to + 1 + line.text.length },
    scrollIntoView: true,
    userEvent: 'input.duplicate',
  });
  view.focus();
  return true;
}

export function indentListLines(view: EditorView, dir: 1 | -1, size = 2) {
  if (view.state.readOnly || view.composing) return false;
  const { from, to } = view.state.selection.main;
  const startLine = view.state.doc.lineAt(from).number;
  const endLine = view.state.doc.lineAt(to).number;
  const listRe = /^\s*(?:[-*+]|\d+\.)\s/;
  let isList = false;
  for (let ln = startLine; ln <= endLine; ln += 1) {
    if (listRe.test(view.state.doc.line(ln).text)) {
      isList = true;
      break;
    }
  }
  if (!isList) return false;
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  for (let ln = startLine; ln <= endLine; ln += 1) {
    const line = view.state.doc.line(ln);
    if (dir === 1) {
      changes.push({ from: line.from, to: line.from, insert: ' '.repeat(size) });
      continue;
    }
    const spaces = Math.min(size, line.text.length - line.text.replace(/^ +/, '').length);
    const cut = spaces || (line.text.startsWith('\t') ? 1 : 0);
    if (cut) changes.push({ from: line.from, to: line.from + cut, insert: '' });
  }
  if (changes.length === 0) return false;
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.indent' });
  return true;
}

const WRAP_PAIRS: Record<string, [string, string]> = {
  '*': ['*', '*'],
  '_': ['_', '_'],
  '`': ['`', '`'],
  '~': ['~', '~'],
  '=': ['=', '='],
  '(': ['(', ')'],
  '[': ['[', ']'],
  '"': ['"', '"'],
};

export const selectionWrapExtension = EditorView.inputHandler.of((view, from, to, text) => {
  if (view.state.readOnly || view.composing || from === to) return false;
  const pair = WRAP_PAIRS[text];
  if (!pair) return false;
  const selected = view.state.sliceDoc(from, to);
  view.dispatch({
    changes: { from, to, insert: pair[0] + selected + pair[1] },
    selection: { anchor: from + pair[0].length, head: to + pair[0].length },
    userEvent: 'input.wrap',
  });
  return true;
});

export function FormatButtons({ viewRef }: { viewRef: RefObject<EditorView | null> }) {
  return (
    <>
      {formats.map(({ label, marker, key, symbol }) => (
        <button
          key={marker}
          type="button"
          aria-label={label}
          title={`${label} (Ctrl/Cmd+${key.toUpperCase()})`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => viewRef.current && formatSelection(viewRef.current, marker)}
        >
          {symbol}
        </button>
      ))}
      <button
        type="button"
        aria-label="링크 삽입"
        title="링크 삽입"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => viewRef.current && insertLinkAroundSelection(viewRef.current)}
      >
        링크
      </button>
      <button
        type="button"
        aria-label="위키 링크"
        title="위키 링크 [[문서]]"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => viewRef.current && wrapWikiLink(viewRef.current)}
      >
        [[]]
      </button>
    </>
  );
}

export function WritingPopup({
  view,
  pos,
  above,
  active,
  children,
  close,
}: {
  view: EditorView;
  pos: number;
  above?: boolean;
  active?: number;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    const viewport = window.visualViewport;
    function place() {
      const caret = pos <= view.state.doc.length && view.coordsAtPos(pos);
      const top = (viewport?.offsetTop ?? 0) + 8;
      const left = (viewport?.offsetLeft ?? 0) + 8;
      const bottom = top + (viewport?.height ?? innerHeight) - 16;
      panel.hidden = !caret || caret.bottom < top || caret.top > bottom;
      if (!caret || panel.hidden) return;
      const before = caret.top - top - 6;
      const after = bottom - caret.bottom - 6;
      const up = above ? before >= 54 : after < 260 && before > after;
      panel.style.maxHeight = `${Math.max(44, Math.min(280, up ? before : after))}px`;
      panel.style.maxWidth = `${(viewport?.width ?? innerWidth) - 16}px`;
      panel.style.left = `${Math.max(left, Math.min(caret.left, left + (viewport?.width ?? innerWidth) - 16 - panel.offsetWidth))}px`;
      panel.style.top = `${up ? caret.top - panel.offsetHeight - 6 : caret.bottom + 6}px`;
    }
    function outside(event: Event) {
      if (!panel.contains(event.target as Node) && event.target !== view.contentDOM) close();
    }
    place();
    panel.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    if (active !== undefined) {
      view.contentDOM.setAttribute('aria-controls', 'writing-options');
      view.contentDOM.setAttribute('aria-activedescendant', `writing-option-${active}`);
    }
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      view.contentDOM.removeAttribute('aria-controls');
      view.contentDOM.removeAttribute('aria-activedescendant');
    };
  }, [view, pos, above, active, close]);
  return createPortal(
    <div
      ref={ref}
      className="writing-popup"
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          close();
          view.focus();
        }
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
