import { syntaxTree } from '@codemirror/language';
import type { Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from '@codemirror/view';

class TaskBox extends WidgetType {
  constructor(readonly checked: boolean, readonly locked: boolean) { super(); }

  eq(other: TaskBox) { return this.checked === other.checked && this.locked === other.locked; }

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
      view.dispatch({ changes: { from: from + 1, to: from + 2, insert: box.checked ? 'x' : ' ' }, userEvent: 'input' });
    };
    return box;
  }
}

function renderBlocks(view: EditorView) {
  const { state } = view;
  const ranges: Range<Decoration>[] = [];
  const selection = state.selection.main;
  const start = state.doc.lineAt(selection.from).from;
  const end = state.doc.lineAt(selection.to).to;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({from, to, enter(node) {
      if (node.from < from || node.from >= to || (node.from >= start && node.from <= end)) return;
      if (node.name === 'TaskMarker') {
        const checked = state.sliceDoc(node.from + 1, node.from + 2) !== ' ';
        ranges.push(Decoration.replace({widget: new TaskBox(checked, state.readOnly)}).range(node.from, node.to));
      } else if (node.name === 'HeaderMark' || node.name === 'EmphasisMark' || node.name === 'StrikethroughMark') {
        const skipSpace = node.name === 'HeaderMark' && state.sliceDoc(node.to, node.to + 1) === ' ';
        ranges.push(Decoration.replace({}).range(node.from, node.to + Number(skipSpace)));
      }
    }});
  }
  return Decoration.set(ranges, true);
}

export const liveBlocks = ViewPlugin.fromClass(class {
  decorations: ReturnType<typeof renderBlocks>;
  constructor(view: EditorView) { this.decorations = renderBlocks(view); }
  update(change: ViewUpdate) {
    if (change.docChanged || change.selectionSet || change.viewportChanged ||
        change.state.readOnly !== change.startState.readOnly || syntaxTree(change.startState) !== syntaxTree(change.state)) {
      this.decorations = renderBlocks(change.view);
    }
  }
}, {decorations: plugin => plugin.decorations});
