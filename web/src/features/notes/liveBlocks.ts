import { syntaxTree } from '@codemirror/language';
import { Facet, StateField, type EditorState, type Range } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import katex from 'katex';
import { renderMermaidSvg } from './MermaidBlock';
import { appendHighlightedCode, formatCodeLangLabel } from './codeHighlight';

const mermaidLiveCache = new Map<string, string>();

export const wikiLinkHandlerFacet = Facet.define<
  (target: string, isEmbed: boolean) => void,
  ((target: string, isEmbed: boolean) => void) | null
>({
  combine: (vals) => vals[vals.length - 1] ?? null,
});

export const wikiTargetExistsFacet = Facet.define<
  (target: string) => boolean,
  ((target: string) => boolean) | null
>({
  combine: (vals) => vals[vals.length - 1] ?? null,
});

/**
 * Safe DOM-only inline markdown renderer for live block widgets (callout, toggle, columns, table).
 * Never uses innerHTML on user text, preventing XSS while showing true live formatting.
 */
function createWikiChipEl(
  rawTarget: string,
  rawAlias: string | undefined,
  isEmbed: boolean,
  view?: EditorView,
): HTMLElement {
  const target = rawTarget.replace(/\\\|/g, '|').trim();
  const label = (rawAlias ? rawAlias.trim() : '') || target;
  const existsFn = view ? view.state.facet(wikiTargetExistsFacet) : null;
  const handler = view ? view.state.facet(wikiLinkHandlerFacet) : null;
  const exists = existsFn ? existsFn(target) : true;

  if (isEmbed) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `md-embed-chip${exists ? ' is-resolved' : ' is-external'}`;
    btn.title = exists ? `임베드 문서 열기: ${target}` : `Obsidian 임베드: ${target}`;
    const extMatch = target.match(/\.([a-zA-Z0-9]+)$/);
    const badge = document.createElement('span');
    badge.className = 'md-embed-badge';
    badge.textContent = extMatch ? extMatch[1].toUpperCase() : 'EMBED';
    const textSpan = document.createElement('span');
    textSpan.className = 'md-embed-label';
    textSpan.textContent = label;
    btn.append(badge, textSpan);
    if (handler) {
      btn.addEventListener('mousedown', (e) => {
        if (e.altKey) return;
        e.preventDefault();
        e.stopPropagation();
        handler(target, true);
      });
    }
    return btn;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `md-wikilink-btn${exists ? '' : ' is-unresolved'}`;
  btn.textContent = label;
  btn.title = exists
    ? `노트 바로가기: ${target} (Alt+클릭으로 원문 편집)`
    : `연결된 노트를 찾지 못함: ${target}`;
  if (handler) {
    btn.addEventListener('mousedown', (e) => {
      if (e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      handler(target, false);
    });
  }
  return btn;
}

function appendInlineFormatted(parent: HTMLElement, text: string, view?: EditorView) {
  const tokenRe =
    /(\*\*[^*\n]+\*\*|~~[^~\n]+~~|==[^=\n]+==|`[^`\n]+`|!?\[\[[^\]\n]+\]\]|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      const el = document.createElement('strong');
      el.textContent = tok.slice(2, -2);
      parent.appendChild(el);
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      const el = document.createElement('s');
      el.textContent = tok.slice(2, -2);
      parent.appendChild(el);
    } else if (tok.startsWith('==') && tok.endsWith('==')) {
      const el = document.createElement('mark');
      el.className = 'md-highlight';
      el.textContent = tok.slice(2, -2);
      parent.appendChild(el);
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const el = document.createElement('code');
      el.className = 'md-code';
      el.textContent = tok.slice(1, -1);
      parent.appendChild(el);
    } else if ((tok.startsWith('![[') || tok.startsWith('[[')) && tok.endsWith(']]')) {
      const isEmbed = tok.startsWith('![[');
      const inner = tok.slice(isEmbed ? 3 : 2, -2);
      const pipeIdx = inner.indexOf('|');
      const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).replace(/\\$/, '');
      const rawAlias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : undefined;
      parent.appendChild(createWikiChipEl(rawTarget, rawAlias, isEmbed, view));
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm) {
        const el = document.createElement('span');
        el.className = 'md-link';
        el.textContent = lm[1];
        parent.appendChild(el);
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      const el = document.createElement('em');
      el.textContent = tok.slice(1, -1);
      parent.appendChild(el);
    } else {
      parent.appendChild(document.createTextNode(tok));
    }
    last = m.index + tok.length;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

function renderMiniMarkdown(container: HTMLElement, raw: string, view?: EditorView) {
  const lines = raw.split('\n');
  let listEl: HTMLUListElement | HTMLOListElement | null = null;
  let listType: 'ul' | 'ol' | null = null;

  const closeList = () => {
    listEl = null;
    listType = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      closeList();
      const lvl = Math.min(4, heading[1].length);
      const h = document.createElement(`h${lvl}`);
      h.className = `cm-mini-h${lvl}`;
      appendInlineFormatted(h, heading[2], view);
      container.appendChild(h);
      continue;
    }

    const task = trimmed.match(/^[-*+]\s+\[([ xX])\]\s*(.*)$/);
    if (task) {
      if (listType !== 'ul') {
        closeList();
        listEl = document.createElement('ul');
        listEl.className = 'cm-mini-list cm-mini-tasks';
        container.appendChild(listEl);
        listType = 'ul';
      }
      const li = document.createElement('li');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = task[1] !== ' ';
      box.disabled = true;
      li.appendChild(box);
      const span = document.createElement('span');
      appendInlineFormatted(span, task[2], view);
      li.appendChild(span);
      listEl!.appendChild(li);
      continue;
    }

    const bullet = trimmed.match(/^[-*+]\s+(.*)$/);
    if (bullet) {
      if (listType !== 'ul') {
        closeList();
        listEl = document.createElement('ul');
        listEl.className = 'cm-mini-list';
        container.appendChild(listEl);
        listType = 'ul';
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, bullet[1]);
      listEl!.appendChild(li);
      continue;
    }

    const ordered = trimmed.match(/^\d+\.\s+(.*)$/);
    if (ordered) {
      if (listType !== 'ol') {
        closeList();
        listEl = document.createElement('ol');
        listEl.className = 'cm-mini-list';
        container.appendChild(listEl);
        listType = 'ol';
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, ordered[1]);
      listEl!.appendChild(li);
      continue;
    }

    closeList();
    const p = document.createElement('p');
    p.className = 'cm-mini-p';
    appendInlineFormatted(p, trimmed, view);
    container.appendChild(p);
  }
}

function focusBlockForEdit(view: EditorView, pos: number) {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  view.dispatch({ selection: { anchor: clamped }, scrollIntoView: true });
  view.focus();
}

// CodeMirror measures a block widget's border box, so vertical margins on the
// widget root make its height map drift from the rendered DOM. Keep the same
// visual spacing as padding on a wrapper, which is included in that measurement.
function withBlockSpacing(el: HTMLElement, space: string): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'cm-live-block';
  wrapper.style.padding = `${space} 0`;
  wrapper.appendChild(el);
  return wrapper;
}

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
    return withBlockSpacing(hr, '0.65em');
  }
}

class WikiLinkWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly alias: string | undefined,
    readonly isEmbed: boolean,
    readonly editPos: number,
  ) {
    super();
  }

  eq(other: WikiLinkWidget) {
    return (
      this.target === other.target &&
      this.alias === other.alias &&
      this.isEmbed === other.isEmbed &&
      this.editPos === other.editPos
    );
  }

  toDOM(view: EditorView) {
    const el = createWikiChipEl(this.target, this.alias, this.isEmbed, view);
    el.addEventListener('mousedown', (e) => {
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        focusBlockForEdit(view, this.editPos);
      }
    });
    return el;
  }

  ignoreEvent() {
    return true;
  }
}

class MermaidLiveWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly editPos: number,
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
    const left = document.createElement('span');
    left.textContent = 'Mermaid 실시간 미리보기';
    const right = document.createElement('small');
    right.textContent = '클릭하여 편집';
    header.append(left, right);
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
      if ((e.target as HTMLElement | null)?.closest('.md-wikilink-btn, .md-embed-chip')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });

    return withBlockSpacing(wrap, '0.6rem');
  }

  ignoreEvent() {
    return true;
  }
}

class CodeBlockLiveWidget extends WidgetType {
  constructor(
    readonly lang: string,
    readonly code: string,
    readonly editPos: number,
  ) {
    super();
  }

  eq(other: CodeBlockLiveWidget) {
    return (
      this.lang === other.lang &&
      this.code === other.code &&
      this.editPos === other.editPos
    );
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-code';
    wrap.dataset.lang = this.lang || 'text';

    const head = document.createElement('div');
    head.className = 'cm-live-code-head';

    const langEl = document.createElement('span');
    langEl.className = 'cm-live-code-lang';
    langEl.textContent = formatCodeLangLabel(this.lang);

    const actions = document.createElement('div');
    actions.className = 'cm-live-code-actions';

    const hint = document.createElement('span');
    hint.className = 'cm-live-edit-hint';
    hint.textContent = '클릭하여 편집';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'cm-live-code-copy';
    copyBtn.textContent = '복사';
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    copyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      navigator.clipboard
        ?.writeText(this.code)
        .then(() => {
          copyBtn.textContent = '복사됨';
          copyBtn.classList.add('is-copied');
          window.setTimeout(() => {
            if (copyBtn.isConnected) {
              copyBtn.textContent = '복사';
              copyBtn.classList.remove('is-copied');
            }
          }, 1500);
        })
        .catch(() => {});
    });

    actions.append(hint, copyBtn);
    head.append(langEl, actions);
    wrap.appendChild(head);

    const pre = document.createElement('pre');
    pre.className = 'cm-live-code-pre';
    const codeEl = document.createElement('code');
    if (this.code.length > 0) {
      appendHighlightedCode(codeEl, this.code, this.lang);
    } else {
      codeEl.textContent = ' ';
    }
    pre.appendChild(codeEl);
    wrap.appendChild(pre);

    wrap.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.cm-live-code-copy')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });

    return withBlockSpacing(wrap, '0.65rem');
  }

  ignoreEvent() {
    return true;
  }
}

class MathLiveWidget extends WidgetType {
  constructor(readonly expr: string, readonly editPos: number) {
    super();
  }

  eq(other: MathLiveWidget) {
    return this.expr === other.expr;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-math';
    wrap.title = '클릭하여 수식 편집';
    try {
      wrap.innerHTML = katex.renderToString(this.expr, {
        displayMode: true,
        throwOnError: false,
      });
    } catch {
      wrap.textContent = this.expr;
    }
    wrap.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.md-wikilink-btn, .md-embed-chip')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });
    return withBlockSpacing(wrap, '0.6rem');
  }

  ignoreEvent() {
    return true;
  }
}

class CalloutLiveWidget extends WidgetType {
  constructor(
    readonly variant: 'info' | 'tip' | 'warn' | 'danger',
    readonly title: string,
    readonly content: string,
    readonly editPos: number,
    readonly foldable?: 'open' | 'closed',
  ) {
    super();
  }

  eq(other: CalloutLiveWidget) {
    return (
      this.variant === other.variant &&
      this.title === other.title &&
      this.content === other.content &&
      this.foldable === other.foldable
    );
  }

  toDOM(view: EditorView) {
    const badgeLabels = { info: '참고', tip: '팁', warn: '주의', danger: '경고' };

    if (this.foldable) {
      const details = document.createElement('details');
      details.className = `cm-live-callout is-${this.variant}`;
      details.open = this.foldable === 'open';

      const summary = document.createElement('summary');
      summary.className = 'cm-live-callout-head-row';
      const titleEl = document.createElement('strong');
      titleEl.textContent = this.title || badgeLabels[this.variant];
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'cm-live-edit-chip';
      editBtn.textContent = '편집';
      editBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        focusBlockForEdit(view, this.editPos);
      });
      summary.append(titleEl, editBtn);
      details.appendChild(summary);

      const body = document.createElement('div');
      body.className = 'cm-live-callout-body';
      renderMiniMarkdown(body, this.content, view);
      body.addEventListener('mousedown', (e) => {
        e.preventDefault();
        focusBlockForEdit(view, this.editPos);
      });
      details.appendChild(body);
      return withBlockSpacing(details, '0.55rem');
    }

    const wrap = document.createElement('div');
    wrap.className = `cm-live-callout is-${this.variant}`;
    wrap.setAttribute('role', 'note');
    wrap.title = '클릭하여 콜아웃 편집';

    const head = document.createElement('div');
    head.className = 'cm-live-callout-head-row';
    const titleEl = document.createElement('strong');
    titleEl.textContent = this.title || badgeLabels[this.variant];
    const hint = document.createElement('small');
    hint.className = 'cm-live-edit-hint';
    hint.textContent = '클릭하여 편집';
    head.append(titleEl, hint);
    wrap.appendChild(head);

    const body = document.createElement('div');
    body.className = 'cm-live-callout-body';
    renderMiniMarkdown(body, this.content, view);
    wrap.appendChild(body);

    wrap.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.md-wikilink-btn, .md-embed-chip')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });
    return withBlockSpacing(wrap, '0.55rem');
  }

  ignoreEvent() {
    return true;
  }
}

class ToggleLiveWidget extends WidgetType {
  constructor(
    readonly summaryText: string,
    readonly content: string,
    readonly editPos: number,
  ) {
    super();
  }

  eq(other: ToggleLiveWidget) {
    return this.summaryText === other.summaryText && this.content === other.content;
  }

  toDOM(view: EditorView) {
    const details = document.createElement('details');
    details.className = 'cm-live-toggle';
    details.open = true;

    const summary = document.createElement('summary');
    summary.className = 'cm-live-toggle-head';
    const label = document.createElement('span');
    label.textContent = this.summaryText || '토글 세부 내용';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-live-edit-chip';
    editBtn.textContent = '편집';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusBlockForEdit(view, this.editPos);
    });
    summary.append(label, editBtn);
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'cm-live-toggle-body';
    renderMiniMarkdown(body, this.content, view);
    body.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.md-wikilink-btn, .md-embed-chip')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });
    details.appendChild(body);

    return withBlockSpacing(details, '0.55rem');
  }

  ignoreEvent() {
    return true;
  }
}

class ColumnsLiveWidget extends WidgetType {
  constructor(readonly columns: string[], readonly editPos: number) {
    super();
  }

  eq(other: ColumnsLiveWidget) {
    return (
      this.columns.length === other.columns.length &&
      this.columns.every((c, idx) => c === other.columns[idx])
    );
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-columns';
    wrap.title = '클릭하여 2단 컬럼 편집';

    for (const col of this.columns) {
      const cell = document.createElement('div');
      cell.className = 'cm-live-column-card';
      renderMiniMarkdown(cell, col, view);
      wrap.appendChild(cell);
    }

    wrap.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.md-wikilink-btn, .md-embed-chip')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });
    return withBlockSpacing(wrap, '0.65rem');
  }

  ignoreEvent() {
    return true;
  }
}

class TableLiveWidget extends WidgetType {
  constructor(
    readonly headers: string[],
    readonly rows: string[][],
    readonly rawKey: string,
    readonly editPos: number,
  ) {
    super();
  }

  eq(other: TableLiveWidget) {
    return this.rawKey === other.rawKey;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-table-wrap';
    wrap.title = '클릭하여 표 편집';

    const table = document.createElement('table');
    table.className = 'cm-live-table';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    for (const h of this.headers) {
      const th = document.createElement('th');
      appendInlineFormatted(th, h, view);
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const r of this.rows) {
      const tr = document.createElement('tr');
      for (let i = 0; i < this.headers.length; i += 1) {
        const td = document.createElement('td');
        appendInlineFormatted(td, r[i] ?? '', view);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);

    wrap.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.md-wikilink-btn, .md-embed-chip')) return;
      e.preventDefault();
      focusBlockForEdit(view, this.editPos);
    });
    return withBlockSpacing(wrap, '0.65rem');
  }

  ignoreEvent() {
    return true;
  }
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  let wikiDepth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];
    if (ch === '\\' && next === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (!inCode) {
      if (ch === '[' && next === '[') {
        wikiDepth += 1;
        cur += '[[';
        i += 1;
        continue;
      }
      if (ch === ']' && next === ']' && wikiDepth > 0) {
        wikiDepth -= 1;
        cur += ']]';
        i += 1;
        continue;
      }
      if (ch === '|' && wikiDepth === 0) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function buildRichBlockDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const selection = state.selection.main;
  const doc = state.doc;
  const themeKey =
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
      ? 'dark'
      : 'light';

  const cursorOverlaps = (from: number, to: number) =>
    selection.from <= to && selection.to >= from;

  let ln = 1;
  while (ln <= doc.lines) {
    const line = doc.line(ln);
    const text = line.text;

    // 1. Fenced code block (Mermaid live diagram + styled code blocks with syntax highlight)
    const openFence = text.match(/^\s*(`{3,}|~{3,})\s*([^`~\s]*)/);
    if (openFence) {
      const fenceChar = openFence[1][0];
      const fenceLen = openFence[1].length;
      const lang = (openFence[2] ?? '').trim();
      const isMermaid = lang.toLowerCase() === 'mermaid';
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      let endLn = ln + 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        if (closeRe.test(doc.line(endLn).text)) {
          foundClose = true;
          break;
        }
        endLn += 1;
      }
      if (foundClose) {
        const endLine = doc.line(endLn);
        const overlaps = cursorOverlaps(line.from, endLine.to);
        if (!overlaps) {
          const innerRaw =
            endLine.from > line.to + 1 ? state.sliceDoc(line.to + 1, endLine.from - 1) : '';
          if (isMermaid) {
            const innerTrimmed = innerRaw.trim();
            if (innerTrimmed) {
              ranges.push(
                Decoration.replace({
                  widget: new MermaidLiveWidget(innerTrimmed, line.to + 1, themeKey),
                  block: true,
                }).range(line.from, endLine.to),
              );
            }
          } else {
            ranges.push(
              Decoration.replace({
                widget: new CodeBlockLiveWidget(lang, innerRaw, Math.min(line.to + 1, endLine.from)),
                block: true,
              }).range(line.from, endLine.to),
            );
          }
        }
        ln = endLn + 1;
        continue;
      }
    }

    // 2. LaTeX Block Math ($$ ... $$)
    if (text.trim() === '$$') {
      let endLn = ln + 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        if (doc.line(endLn).text.trim() === '$$') {
          foundClose = true;
          break;
        }
        endLn += 1;
      }
      if (foundClose) {
        const endLine = doc.line(endLn);
        if (!cursorOverlaps(line.from, endLine.to)) {
          const expr = state.sliceDoc(line.to + 1, endLine.from).trim();
          if (expr) {
            ranges.push(
              Decoration.replace({
                widget: new MathLiveWidget(expr, line.to + 1),
                block: true,
              }).range(line.from, endLine.to),
            );
          }
        }
        ln = endLn + 1;
        continue;
      }
    }

    // 3. Template :::callout [info|tip|warn|danger] Title ... :::
    const calloutMatch = text.match(/^:::callout(?:\s+(info|tip|warn|danger))?(?:\s+(.*))?$/i);
    if (calloutMatch) {
      let endLn = ln + 1;
      let depth = 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        const t = doc.line(endLn).text;
        if (/^:::(callout|toggle|columns|col)\b/i.test(t)) depth += 1;
        else if (/^:::\s*$/.test(t)) {
          depth -= 1;
          if (depth === 0) {
            foundClose = true;
            break;
          }
        }
        endLn += 1;
      }
      if (foundClose) {
        const endLine = doc.line(endLn);
        if (!cursorOverlaps(line.from, endLine.to)) {
          const rawVar = (calloutMatch[1] ?? 'info').toLowerCase();
          const variant: 'info' | 'tip' | 'warn' | 'danger' =
            rawVar === 'tip' || rawVar === 'warn' || rawVar === 'danger' ? rawVar : 'info';
          const title = (calloutMatch[2] ?? '').trim();
          const inner = state.sliceDoc(line.to + 1, endLine.from);
          ranges.push(
            Decoration.replace({
              widget: new CalloutLiveWidget(variant, title, inner, line.to + 1),
              block: true,
            }).range(line.from, endLine.to),
          );
        }
        ln = endLn + 1;
        continue;
      }
    }

    // 4. Template :::toggle Summary ... :::
    const toggleMatch = text.match(/^:::toggle(?:\s+(.*))?$/i);
    if (toggleMatch) {
      let endLn = ln + 1;
      let depth = 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        const t = doc.line(endLn).text;
        if (/^:::(callout|toggle|columns|col)\b/i.test(t)) depth += 1;
        else if (/^:::\s*$/.test(t)) {
          depth -= 1;
          if (depth === 0) {
            foundClose = true;
            break;
          }
        }
        endLn += 1;
      }
      if (foundClose) {
        const endLine = doc.line(endLn);
        if (!cursorOverlaps(line.from, endLine.to)) {
          const summary = (toggleMatch[1] ?? '').trim() || '세부 내용';
          const inner = state.sliceDoc(line.to + 1, endLine.from);
          ranges.push(
            Decoration.replace({
              widget: new ToggleLiveWidget(summary, inner, line.to + 1),
              block: true,
            }).range(line.from, endLine.to),
          );
        }
        ln = endLn + 1;
        continue;
      }
    }

    // 5. Template :::columns ... :::col ... ::: :::
    if (/^:::columns\s*$/i.test(text)) {
      let endLn = ln + 1;
      let depth = 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        const t = doc.line(endLn).text;
        if (/^:::(callout|toggle|columns|col)\b/i.test(t)) depth += 1;
        else if (/^:::\s*$/.test(t)) {
          depth -= 1;
          if (depth === 0) {
            foundClose = true;
            break;
          }
        }
        endLn += 1;
      }
      if (foundClose) {
        const endLine = doc.line(endLn);
        if (!cursorOverlaps(line.from, endLine.to)) {
          const innerLines = state.sliceDoc(line.to + 1, endLine.from).split('\n');
          const cols: string[] = [];
          let curCol: string[] | null = null;
          let colDepth = 0;
          for (const il of innerLines) {
            if (/^:::col\s*$/i.test(il) && colDepth === 0) {
              curCol = [];
              colDepth = 1;
            } else if (curCol !== null) {
              if (/^:::(callout|toggle|columns|col)\b/i.test(il)) {
                colDepth += 1;
                curCol.push(il);
              } else if (/^:::\s*$/.test(il)) {
                colDepth -= 1;
                if (colDepth === 0) {
                  cols.push(curCol.join('\n').trim());
                  curCol = null;
                } else {
                  curCol.push(il);
                }
              } else {
                curCol.push(il);
              }
            }
          }
          if (cols.length > 0) {
            ranges.push(
              Decoration.replace({
                widget: new ColumnsLiveWidget(cols, line.to + 1),
                block: true,
              }).range(line.from, endLine.to),
            );
          }
        }
        ln = endLn + 1;
        continue;
      }
    }

    // 6. Obsidian & GitHub Callout (> [!TYPE][+-]? Title)
    const ghAlert = text.match(
      /^>\s*\[!(NOTE|ABSTRACT|SUMMARY|INFO|TODO|TIP|HINT|IMPORTANT|SUCCESS|CHECK|DONE|QUESTION|HELP|FAQ|WARNING|CAUTION|ATTENTION|FAILURE|FAIL|DANGER|ERROR|BUG|EXAMPLE|QUOTE)\]([+-])?\s*(.*)$/i,
    );
    if (ghAlert) {
      let endLn = ln;
      const bodyLines: string[] = [];
      while (endLn + 1 <= doc.lines && /^>\s?/.test(doc.line(endLn + 1).text)) {
        endLn += 1;
        bodyLines.push(doc.line(endLn).text.replace(/^>\s?/, ''));
      }
      const endLine = doc.line(endLn);
      if (!cursorOverlaps(line.from, endLine.to)) {
        const kind = ghAlert[1].toUpperCase();
        const foldMark = ghAlert[2];
        const foldable: 'open' | 'closed' | undefined =
          foldMark === '-' ? 'closed' : foldMark === '+' ? 'open' : undefined;
        const variant: 'info' | 'tip' | 'warn' | 'danger' = [
          'TIP',
          'HINT',
          'SUCCESS',
          'CHECK',
          'DONE',
        ].includes(kind)
          ? 'tip'
          : ['WARNING', 'ATTENTION', 'QUESTION', 'HELP', 'FAQ'].includes(kind)
            ? 'warn'
            : ['CAUTION', 'FAILURE', 'FAIL', 'DANGER', 'ERROR', 'BUG'].includes(kind)
              ? 'danger'
              : 'info';
        const title = ghAlert[3].trim() || kind;
        ranges.push(
          Decoration.replace({
            widget: new CalloutLiveWidget(
              variant,
              title,
              bodyLines.join('\n'),
              line.from,
              foldable,
            ),
            block: true,
          }).range(line.from, endLine.to),
        );
      }
      ln = endLn + 1;
      continue;
    }

    // 7. GFM Table (header row + separator row + >=1 data rows)
    if (text.includes('|') && ln + 1 <= doc.lines && isTableSeparator(doc.line(ln + 1).text)) {
      const headers = splitTableRow(text);
      const rows: string[][] = [];
      let endLn = ln + 1;
      while (endLn + 1 <= doc.lines) {
        const nextText = doc.line(endLn + 1).text;
        if (!nextText.trim() || !nextText.includes('|')) break;
        rows.push(splitTableRow(nextText));
        endLn += 1;
      }
      const endLine = doc.line(endLn);
      if (headers.length >= 2 && !cursorOverlaps(line.from, endLine.to)) {
        const rawKey = state.sliceDoc(line.from, endLine.to);
        ranges.push(
          Decoration.replace({
            widget: new TableLiveWidget(headers, rows, rawKey, line.from),
            block: true,
          }).range(line.from, endLine.to),
        );
      }
      ln = endLn + 1;
      continue;
    }

    ln += 1;
  }

  return Decoration.set(ranges, true);
}

const liveRichBlocksField = StateField.define<DecorationSet>({
  create(state) {
    return buildRichBlockDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged || tr.selection) {
      return buildRichBlockDecorations(tr.state);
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
          if (startLine.number > 1) {
            ranges.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to));
          }
        }
      },
    });

    // Scan visible lines for Obsidian ==highlight==, [[wikilink]], and blockquote styling
    let pos = from;
    let inFence = false;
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

        if (/^>\s?/.test(lineText)) {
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

        // Obsidian ![[embed]] and [[target|alias]] wikilink
        const wlRe = /(!?)\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g;
        while ((m = wlRe.exec(lineText)) !== null) {
          const mFrom = line.from + m.index;
          const mTo = mFrom + m[0].length;
          const isEmbed = m[1] === '!';
          const target = m[2].trim();
          const alias = m[3]?.trim();
          if (!isCursorLine) {
            ranges.push(
              Decoration.replace({
                widget: new WikiLinkWidget(target, alias, isEmbed, mFrom),
              }).range(mFrom, mTo),
            );
          } else {
            ranges.push(Decoration.mark({ class: 'md-wikilink-raw' }).range(mFrom, mTo));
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

function buildCodeBlockLineDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const doc = state.doc;
  let ln = 1;
  while (ln <= doc.lines) {
    const line = doc.line(ln);
    const openFence = line.text.match(/^\s*(`{3,}|~{3,})/);
    if (openFence) {
      const fenceChar = openFence[1][0];
      const fenceLen = openFence[1].length;
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      let endLn = ln + 1;
      let foundClose = false;
      while (endLn <= doc.lines) {
        if (closeRe.test(doc.line(endLn).text)) {
          foundClose = true;
          break;
        }
        endLn += 1;
      }
      const lastLn = foundClose ? endLn : doc.lines;
      for (let k = ln; k <= lastLn; k += 1) {
        const cur = doc.line(k);
        const cls =
          k === ln
            ? 'cm-codeblock-line cm-codeblock-open'
            : foundClose && k === lastLn
              ? 'cm-codeblock-line cm-codeblock-close'
              : 'cm-codeblock-line';
        ranges.push(Decoration.line({ class: cls }).range(cur.from));
      }
      ln = lastLn + 1;
      continue;
    }
    ln += 1;
  }
  return Decoration.set(ranges, true);
}

export const codeBlockLinesField = StateField.define<DecorationSet>({
  create(state) {
    return buildCodeBlockLineDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged) {
      return buildCodeBlockLineDecorations(tr.state);
    }
    return decos;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const emptyLineClick = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (
      event.button !== 0 ||
      event.detail !== 1 ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return false;
    }
    const target = event.target;
    if (!(target instanceof Element)) return false;
    const lineEl = target.closest('.cm-line');
    if (!lineEl || !view.contentDOM.contains(lineEl)) return false;
    const pos = view.posAtDOM(lineEl, 0);
    const line = view.state.doc.lineAt(pos);
    if (line.from !== pos || line.text !== '') return false;
    event.preventDefault();
    view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' });
    view.focus();
    return true;
  },
});

export const liveBlocks = [liveInlinePlugin, liveRichBlocksField, emptyLineClick];
