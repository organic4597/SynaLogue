import { syntaxTree } from '@codemirror/language';
import { StateField, type EditorState, type Range } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { renderMermaidSvg } from './MermaidBlock';

const mermaidLiveCache = new Map<string, string>();

class TaskBox extends WidgetType {
  constructor(readonly checked: boolean, readonly locked: boolean) {
    super();
  }

  eq(other: TaskBox) {
    return this.checked === other.checked && this.locked === other.locked;
  }

  toDOM(view: EditorView) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.disabled = this.locked;
    box.setAttribute('aria-label', '할 일 완료');
    box.onchange = () => {
      const from = view.posAtDOM(box);
      if (view.state.readOnly || !/^\[[ xX]\]$/.test(view.state.sliceDoc(from, from + 3))) {
        box.checked = this.checked;
        return;
      }
      view.dispatch({
        changes: { from: from + 1, to: from + 2, insert: box.checked ? 'x' : ' ' },
        userEvent: 'input',
      });
    };
    return box;
  }
}

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const hr = document.createElement('div');
    hr.className = 'cm-live-hr';
    hr.setAttribute('aria-hidden', 'true');
    return hr;
  }
}

class MermaidLiveWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly blockFrom: number,
    readonly themeKey: string,
  ) {
    super();
  }

  eq(other: MermaidLiveWidget) {
    return this.code === other.code && this.themeKey === other.themeKey;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-mermaid';
    wrap.title = '클릭하여 Mermaid 코드 편집';

    const header = document.createElement('div');
    header.className = 'cm-live-mermaid-bar';
    header.innerHTML = '<span>Mermaid 실시간 미리보기</span><small>클릭하여 편집</small>';
    wrap.appendChild(header);

    const body = document.createElement('div');
    body.className = 'cm-live-mermaid-body';
    wrap.appendChild(body);

    const cacheKey = `${this.themeKey}:${this.code}`;
    const cached = mermaidLiveCache.get(cacheKey);
    if (cached) {
      body.innerHTML = cached;
    } else {
      body.textContent = '다이어그램을 그리는 중…';
      renderMermaidSvg(this.code, 'cm-live')
        .then((svg) => {
          mermaidLiveCache.set(cacheKey, svg);
          if (body.isConnected) body.innerHTML = svg;
        })
        .catch((err) => {
          if (body.isConnected) {
            body.classList.add('is-error');
            body.textContent = `Mermaid 구문 오류: ${(err as Error)?.message ?? '확인 필요'}`;
          }
        });
    }

    wrap.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const targetPos = Math.min(this.blockFrom + 11, view.state.doc.length);
      view.dispatch({ selection: { anchor: targetPos }, scrollIntoView: true });
      view.focus();
    });

    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function buildMermaidDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const selection = state.selection.main;
  const themeKey =
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
      ? 'dark'
      : 'light';

  const doc = state.doc;
  let ln = 1;
  while (ln <= doc.lines) {
    const line = doc.line(ln);
    if (/^\s*```+\s*mermaid\b/i.test(line.text)) {
      const startLine = line;
      let endLn = ln + 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        if (/^\s*```+\s*$/.test(doc.line(endLn).text)) {
          foundClose = true;
          break;
        }
        endLn += 1;
      }
      if (foundClose) {
        const endLine = doc.line(endLn);
        const cursorInside = selection.from >= startLine.from && selection.to <= endLine.to;
        if (!cursorInside) {
          const inner = state.sliceDoc(startLine.to + 1, endLine.from).trim();
          if (inner) {
            ranges.push(
              Decoration.replace({
                widget: new MermaidLiveWidget(inner, startLine.from, themeKey),
                block: true,
              }).range(startLine.from, endLine.to),
            );
          }
        }
        ln = endLn + 1;
        continue;
      }
    }
    ln += 1;
  }
  return Decoration.set(ranges, true);
}

const liveMermaidField = StateField.define<DecorationSet>({
  create(state) {
    return buildMermaidDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged || tr.selection) {
      return buildMermaidDecorations(tr.state);
    }
    return decos;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function renderInlineBlocks(view: EditorView) {
  const { state } = view;
  const ranges: Range<Decoration>[] = [];
  const selection = state.selection.main;
  const selStartLine = state.doc.lineAt(selection.from).from;
  const selEndLine = state.doc.lineAt(selection.to).to;

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        if (node.from < from || node.from >= to) return;
        const onCursorLine = node.from >= selStartLine && node.from <= selEndLine;
        if (onCursorLine) return;

        // Guard against any node spanning multiple lines in a ViewPlugin
        const startLine = state.doc.lineAt(node.from);
        if (node.to > startLine.to) return;

        if (node.name === 'TaskMarker') {
          const checked = state.sliceDoc(node.from + 1, node.from + 2) !== ' ';
          ranges.push(
            Decoration.replace({ widget: new TaskBox(checked, state.readOnly) }).range(
              node.from,
              node.to,
            ),
          );
        } else if (
          node.name === 'HeaderMark' ||
          node.name === 'EmphasisMark' ||
          node.name === 'StrikethroughMark'
        ) {
          const skipSpace =
            node.name === 'HeaderMark' && state.sliceDoc(node.to, node.to + 1) === ' ';
          ranges.push(Decoration.replace({}).range(node.from, node.to + Number(skipSpace)));
        } else if (node.name === 'CodeMark') {
          if (node.to - node.from === 1) {
            ranges.push(Decoration.replace({}).range(node.from, node.to));
          }
        } else if (node.name === 'HorizontalRule') {
          // Skip YAML frontmatter delimiters (--- at line 1)
          if (startLine.number > 1) {
            ranges.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to));
          }
        }
      },
    });

    // Scan visible lines for Obsidian ==highlight==, [[wikilink]], and callout/quote styling
    let pos = from;
    let inFence = false;
    // Check fence parity before visible range
    const startLineNum = state.doc.lineAt(from).number;
    for (let k = 1; k < startLineNum; k += 1) {
      if (/^\s*```/.test(state.doc.line(k).text)) inFence = !inFence;
    }

    while (pos <= to) {
      const line = state.doc.lineAt(pos);
      const lineText = line.text;
      if (/^\s*```/.test(lineText)) {
        inFence = !inFence;
      } else if (!inFence) {
        const isCursorLine = line.from >= selStartLine && line.from <= selEndLine;

        if (
          /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INFO|TODO|SUCCESS|QUESTION|EXAMPLE|QUOTE|BUG|ABSTRACT|DANGER)\]/i.test(
            lineText,
          )
        ) {
          ranges.push(Decoration.line({ class: 'cm-live-callout-head' }).range(line.from));
        } else if (/^>\s?/.test(lineText)) {
          ranges.push(Decoration.line({ class: 'cm-live-quote' }).range(line.from));
        }

        // Obsidian ==highlight==
        const hlRe = /==([^=\n]+)==/g;
        let m: RegExpExecArray | null;
        while ((m = hlRe.exec(lineText)) !== null) {
          const mFrom = line.from + m.index;
          const mTo = mFrom + m[0].length;
          if (!isCursorLine) {
            ranges.push(Decoration.replace({}).range(mFrom, mFrom + 2));
            ranges.push(Decoration.mark({ class: 'md-highlight' }).range(mFrom + 2, mTo - 2));
            ranges.push(Decoration.replace({}).range(mTo - 2, mTo));
          } else {
            ranges.push(Decoration.mark({ class: 'md-highlight' }).range(mFrom, mTo));
          }
        }

        // Obsidian [[wikilink]]
        const wlRe = /\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g;
        while ((m = wlRe.exec(lineText)) !== null) {
          const mFrom = line.from + m.index;
          const mTo = mFrom + m[0].length;
          if (!isCursorLine) {
            ranges.push(Decoration.replace({}).range(mFrom, mFrom + 2));
            ranges.push(Decoration.mark({ class: 'md-wikilink' }).range(mFrom + 2, mTo - 2));
            ranges.push(Decoration.replace({}).range(mTo - 2, mTo));
          } else {
            ranges.push(Decoration.mark({ class: 'md-wikilink' }).range(mFrom, mTo));
          }
        }
      }
      if (line.to >= to || line.to >= state.doc.length) break;
      pos = line.to + 1;
    }
  }

  return Decoration.set(ranges, true);
}

const liveInlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: ReturnType<typeof renderInlineBlocks>;
    constructor(view: EditorView) {
      this.decorations = renderInlineBlocks(view);
    }
    update(change: ViewUpdate) {
      if (
        change.docChanged ||
        change.selectionSet ||
        change.viewportChanged ||
        change.state.readOnly !== change.startState.readOnly ||
        syntaxTree(change.startState) !== syntaxTree(change.state)
      ) {
        this.decorations = renderInlineBlocks(change.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export const liveBlocks = [liveInlinePlugin, liveMermaidField];
