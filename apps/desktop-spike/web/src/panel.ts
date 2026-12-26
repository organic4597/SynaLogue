import { sha256Hex, toBytes } from './codec';
import { spikefileUrl, type SpikeRuntime } from './runtime';

type Info = {
  os: string;
  arch: string;
  webview: string;
  dbPath: string;
  noteCount: number;
};

type Conflict = {
  noteId: string;
  title: string;
  localTitle: string;
  localBody: string;
  serverTitle: string;
  serverBody: string;
};

type Recovery = {
  id: string;
  noteId: string;
  title: string;
  body: string;
  createdAt: string;
};

const FILE_NAME = 'spike-100mb.bin';
const FILE_BYTES = 100 * 1024 * 1024;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeDeterministicData(): Uint8Array {
  const block = new Uint8Array(1024 * 1024);
  for (let i = 0; i < block.length; i++) {
    block[i] = (i * 31 + (i >> 8) + 7) & 0xff;
  }
  const data = new Uint8Array(FILE_BYTES);
  for (let offset = 0; offset < FILE_BYTES; offset += block.length) {
    data.set(block, offset);
  }
  return data;
}

const STYLES = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .spike-toggle {
    position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
    min-height: 44px; padding: 0 18px; border-radius: 999px;
    border: 1px solid #1f2937; background: #1f2937; color: #fff;
    font: 600 14px/1 system-ui, sans-serif; cursor: pointer;
    box-shadow: 0 4px 14px rgba(0,0,0,.25);
  }
  .spike-toggle:hover { background: #111827; }
  .spike-toggle:focus-visible, button:focus-visible {
    outline: 3px solid #2563eb; outline-offset: 2px;
  }
  .spike-panel {
    position: fixed; right: 20px; bottom: 76px; z-index: 2147483647;
    width: min(600px, calc(100vw - 32px)); max-height: calc(100vh - 100px);
    overflow: auto; padding: 16px; border-radius: 12px;
    border: 1px solid #cbd5e1; background: #fff; color: #111827;
    font: 13px/1.45 system-ui, sans-serif;
    box-shadow: 0 12px 40px rgba(0,0,0,.28);
  }
  .spike-panel[hidden] { display: none; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h2 { margin: 0; font-size: 17px; }
  h3 { margin: 0 0 8px; font-size: 14px; }
  h4 { margin: 0 0 8px; font-size: 13px; }
  section { margin-top: 14px; padding-top: 12px; border-top: 1px solid #e2e8f0; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0; }
  dt { color: #475569; }
  dd { margin: 0; overflow-wrap: anywhere; }
  button {
    min-height: 34px; padding: 5px 10px; border-radius: 6px;
    border: 1px solid #94a3b8; background: #fff; color: #111827;
    font: inherit; cursor: pointer;
  }
  button:hover:not(:disabled) { background: #f1f5f9; }
  button:disabled { opacity: .55; cursor: default; }
  button.primary { background: #1f2937; border-color: #1f2937; color: #fff; }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .conflict { border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; margin-top: 8px; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .col { border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px; min-width: 0; }
  .col strong { display: block; margin-bottom: 4px; }
  .col p { margin: 0 0 4px; font-weight: 600; overflow-wrap: anywhere; }
  pre {
    margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
    font: 12px/1.4 ui-monospace, monospace; background: #f8fafc; padding: 6px; border-radius: 4px;
  }
  .recovery { border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px; margin-top: 6px; }
  .muted { color: #475569; }
  .result-line { margin: 6px 0 0; font-weight: 600; }
  .result-line[data-result="pass"] { color: #166534; }
  .result-line[data-result="fail"] { color: #b91c1c; }
  .error { color: #b91c1c; margin: 6px 0 0; }
`;

// The shared editor does not reload on outside changes (it would keep the old text and version),
// so leave the notes page and come back to it.
function reloadNotes() {
  const back = location.hash;
  if (!decodeURIComponent(back).startsWith('#문서')) return;
  location.hash = '#홈';
  setTimeout(() => (location.hash = back), 50);
}

export function mountPanel(runtime: SpikeRuntime): void {
  const host = document.createElement('div');
  host.id = 'spike-panel-root';
  document.body.append(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = STYLES;
  shadow.append(style);

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'spike-toggle';
  toggle.textContent = '시험';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'spike-panel');

  const panel = document.createElement('section');
  panel.id = 'spike-panel';
  panel.className = 'spike-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', '시험 패널');
  panel.hidden = true;

  panel.innerHTML = `
    <header>
      <h2>스파이크 시험</h2>
      <button type="button" class="close" aria-label="시험 패널 닫기">닫기</button>
    </header>
    <section>
      <h3>앱 정보</h3>
      <dl class="info"><dt>불러오는 중…</dt><dd></dd></dl>
    </section>
    <section>
      <h3>충돌</h3>
      <button type="button" class="create primary">충돌 만들기</button>
      <p class="conflict-error error" hidden></p>
      <div class="conflicts"></div>
    </section>
    <section>
      <h3>복구 목록</h3>
      <div class="recoveries"></div>
    </section>
    <section>
      <h3>파일</h3>
      <button type="button" class="file-test primary">100MB 파일 시험</button>
      <div class="file-result" role="status" aria-live="polite"></div>
    </section>
  `;

  shadow.append(toggle, panel);

  const closeBtn = panel.querySelector<HTMLButtonElement>('.close')!;
  const infoEl = panel.querySelector<HTMLDListElement>('.info')!;
  const createBtn = panel.querySelector<HTMLButtonElement>('.create')!;
  const conflictError = panel.querySelector<HTMLParagraphElement>('.conflict-error')!;
  const conflictsEl = panel.querySelector<HTMLDivElement>('.conflicts')!;
  const recoveriesEl = panel.querySelector<HTMLDivElement>('.recoveries')!;
  const fileBtn = panel.querySelector<HTMLButtonElement>('.file-test')!;
  const fileResult = panel.querySelector<HTMLDivElement>('.file-result')!;

  function setConflictError(text: string) {
    conflictError.textContent = text;
    conflictError.hidden = !text;
  }

  async function loadInfo() {
    infoEl.replaceChildren();
    try {
      const info = (await runtime.invoke('app_info')) as Info;
      const rows: Array<[string, string]> = [
        ['OS', info.os],
        ['아키텍처', info.arch],
        ['웹뷰', info.webview],
        ['DB', info.dbPath],
        ['문서 수', String(info.noteCount)],
      ];
      for (const [label, value] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = label;
        const dd = document.createElement('dd');
        dd.textContent = value;
        infoEl.append(dt, dd);
      }
    } catch (error) {
      const dt = document.createElement('dt');
      dt.textContent = '오류';
      const dd = document.createElement('dd');
      dd.textContent = message(error);
      infoEl.append(dt, dd);
    }
  }

  async function loadConflicts() {
    const list = (await runtime.invoke('conflict_list')) as Conflict[];
    conflictsEl.replaceChildren();
    if (list.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = '충돌 없음';
      conflictsEl.append(p);
      return;
    }
    for (const item of list) {
      const article = document.createElement('article');
      article.className = 'conflict';

      const title = document.createElement('h4');
      title.textContent = item.title;
      article.append(title);

      const cols = document.createElement('div');
      cols.className = 'cols';
      const makeCol = (label: string, titleText: string, bodyText: string) => {
        const col = document.createElement('div');
        col.className = 'col';
        const strong = document.createElement('strong');
        strong.textContent = label;
        const t = document.createElement('p');
        t.textContent = titleText;
        const pre = document.createElement('pre');
        pre.textContent = bodyText;
        col.append(strong, t, pre);
        return col;
      };
      cols.append(
        makeCol('이 PC의 내용', item.localTitle, item.localBody),
        makeCol('서버의 내용', item.serverTitle, item.serverBody),
      );
      article.append(cols);

      const actions = document.createElement('div');
      actions.className = 'actions';
      const choices: Array<[string, string]> = [
        ['local', '이 PC 내용 사용'],
        ['server', '서버 내용 사용'],
        ['both', '둘 다 보관'],
      ];
      for (const [choice, label] of choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.addEventListener('click', async () => {
          setConflictError('');
          button.disabled = true;
          try {
            await runtime.invoke('conflict_resolve', {
              noteId: item.noteId,
              choice,
            });
            reloadNotes();
            await Promise.all([loadConflicts(), loadRecoveries()]);
          } catch (error) {
            setConflictError(message(error));
            button.disabled = false;
          }
        });
        actions.append(button);
      }
      article.append(actions);
      conflictsEl.append(article);
    }
  }

  async function loadRecoveries() {
    const list = (await runtime.invoke('recovery_list')) as Recovery[];
    recoveriesEl.replaceChildren();
    if (list.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = '복구 항목 없음';
      recoveriesEl.append(p);
      return;
    }
    for (const item of list) {
      const div = document.createElement('div');
      div.className = 'recovery';
      const title = document.createElement('strong');
      title.textContent = item.title;
      const pre = document.createElement('pre');
      pre.textContent = item.body;
      const meta = document.createElement('p');
      meta.className = 'muted';
      meta.textContent = item.createdAt;
      div.append(title, pre, meta);
      recoveriesEl.append(div);
    }
  }

  function addResult(kind: string, label: string, passed: boolean, ms: number, detail: string) {
    const line = document.createElement('p');
    line.className = 'result-line';
    line.dataset.kind = kind;
    line.dataset.result = passed ? 'pass' : 'fail';
    line.textContent = `${label}: ${passed ? '통과' : '실패'} · ${ms} ms${detail ? ` · ${detail}` : ''}`;
    fileResult.append(line);
  }

  async function runFileTest() {
    fileBtn.disabled = true;
    fileResult.replaceChildren();
    const pending = document.createElement('p');
    pending.className = 'muted';
    pending.textContent = '100MB 시험 중…';
    fileResult.append(pending);

    try {
      const data = makeDeterministicData();
      const expectedSha = await sha256Hex(data);
      pending.remove();

      try {
        const started = performance.now();
        const put = (await runtime.invoke('file_put', data, {
          headers: { 'x-name': encodeURIComponent(FILE_NAME) },
        })) as { sha256: string; size: number };
        const raw = await runtime.invoke('file_get', { name: FILE_NAME });
        const read = toBytes(raw);
        const readSha = await sha256Hex(read);
        const passed =
          put.sha256 === expectedSha &&
          put.size === data.byteLength &&
          readSha === expectedSha &&
          read.byteLength === data.byteLength;
        addResult(
          'ipc',
          'file_put/file_get',
          passed,
          Math.round(performance.now() - started),
          `${read.byteLength}B ${readSha.slice(0, 12)}…`,
        );
      } catch (error) {
        addResult('ipc', 'file_put/file_get', false, 0, message(error));
      }

      try {
        const started = performance.now();
        const url = spikefileUrl(FILE_NAME);
        const putRes = await runtime.nativeFetch(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: data as unknown as BodyInit,
        });
        if (!putRes.ok) throw new Error(`PUT ${putRes.status}`);
        const put = (await putRes.json()) as { sha256: string; size: number };
        const getRes = await runtime.nativeFetch(url, { method: 'GET' });
        if (!getRes.ok) throw new Error(`GET ${getRes.status}`);
        const read = new Uint8Array(await getRes.arrayBuffer());
        const readSha = await sha256Hex(read);
        const passed =
          put.sha256 === expectedSha &&
          put.size === data.byteLength &&
          readSha === expectedSha &&
          read.byteLength === data.byteLength;
        addResult(
          'protocol',
          'spikefile',
          passed,
          Math.round(performance.now() - started),
          `${read.byteLength}B ${readSha.slice(0, 12)}…`,
        );
      } catch (error) {
        addResult('protocol', 'spikefile', false, 0, message(error));
      }
    } catch (error) {
      pending.remove();
      addResult('ipc', 'file_put/file_get', false, 0, message(error));
      addResult('protocol', 'spikefile', false, 0, message(error));
    } finally {
      fileBtn.disabled = false;
    }
  }

  async function refresh() {
    setConflictError('');
    await Promise.all([
      loadInfo().catch(() => {}),
      loadConflicts().catch((error) => setConflictError(message(error))),
      loadRecoveries().catch((error) => setConflictError(message(error))),
    ]);
  }

  function open() {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', onKey);
    closeBtn.focus();
    void refresh();
  }

  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', onKey);
    toggle.focus();
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  toggle.addEventListener('click', () => {
    if (panel.hidden) open();
    else close();
  });
  closeBtn.addEventListener('click', close);
  createBtn.addEventListener('click', async () => {
    setConflictError('');
    createBtn.disabled = true;
    try {
      await runtime.invoke('conflict_create');
      reloadNotes();
      await Promise.all([loadConflicts(), loadRecoveries()]);
    } catch (error) {
      setConflictError(message(error));
    } finally {
      createBtn.disabled = false;
    }
  });
  fileBtn.addEventListener('click', () => void runFileTest());
}
