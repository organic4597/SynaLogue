// The production web build against the real Rust core, over core/examples/serve.rs.
// Needs `npm run build` first. Tauri's webview, IPC and spikefile protocol are not covered.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';

const core = fileURLToPath(new URL('../../core', import.meta.url));
const unhandled = new Set<string>();

// Runs before the app, so it keeps the fetch that the app's bridge later replaces.
function shim() {
  const send = window.fetch.bind(window);
  document.addEventListener('securitypolicyviolation', (e) =>
    console.error(`Content Security Policy: ${e.effectiveDirective} ${e.blockedURI}`),
  );
  (window as any).__TAURI_INTERNALS__ = {
    async invoke(cmd: string, args: any, options?: { headers?: Record<string, string> }) {
      const raw = args instanceof Uint8Array || args instanceof ArrayBuffer;
      const res = await send(`/__invoke/${cmd}`, {
        method: 'POST',
        headers: options?.headers,
        body: raw ? (args as BodyInit) : JSON.stringify(args ?? {}),
      });
      if (!res.ok) throw await res.text();
      if (res.headers.get('content-type') === 'application/octet-stream') return res.arrayBuffer();
      return res.json();
    },
  };
}

async function harness(dir: string) {
  const child = spawn(`${core}/target/release/examples/serve`, [dir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (data) => {
    for (const [, request] of String(data).matchAll(/unhandled (.+)/g)) unhandled.add(request);
  });
  const port = await new Promise<string>((resolve, reject) => {
    child.on('exit', (code) => reject(new Error(`harness exited ${code}`)));
    child.stdout.on('data', (data) => {
      const found = /PORT (\d+)/.exec(String(data));
      if (found) resolve(found[1]);
    });
  });
  return {
    url: `http://127.0.0.1:${port}/`,
    // SIGKILL: the same as the app being force-quit.
    kill: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve(null);
        child.on('exit', resolve);
        child.kill('SIGKILL');
      }),
  };
}

type App = { dir: string; open: (hash?: string) => Promise<void>; restart: () => Promise<void> };

const test = base.extend<{ app: App }>({
  app: async ({ page }, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'spike-it-'));
    let server = await harness(dir);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(`uncaught: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.addInitScript(shim);
    await use({
      dir,
      open: async (hash = '') => {
        await page.goto(server.url + hash);
      },
      restart: async () => {
        await page.goto('about:blank');
        await server.kill();
        server = await harness(dir);
      },
    });
    await server.kill();
    rmSync(dir, { recursive: true, force: true });
    expect(errors, 'uncaught, console and CSP errors').toEqual([]);
  },
});

test.beforeAll(() => {
  test.setTimeout(300_000);
  execFileSync('cargo', ['build', '--release', '--example', 'serve'], { cwd: core, stdio: 'inherit' });
});

test.afterAll(() => {
  console.log(`404/501 api_request:\n${[...unhandled].sort().join('\n') || '(none)'}`);
});

const body = (page: Page) => page.locator('.cm-content');
const saved = (page: Page) => page.getByText(/저장됨 \(/);

async function openNote(page: Page, title: string) {
  await page.getByRole('tree').getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('textbox', { name: '문서 제목' })).toHaveValue(title);
}

async function typeAtEnd(page: Page, text: string) {
  await body(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

test('boots and lists 2,000 notes', async ({ page, app }) => {
  await app.open();
  await expect(page.getByRole('heading', { name: /문서 2000개/ })).toBeVisible();
  await app.open('#문서');
  await expect(page.getByRole('tab', { name: '전체 (2000)' })).toBeVisible();
  await expect(page.getByRole('tree').getByRole('button')).toHaveCount(2000);
});

test('typed Korean text survives a force-quit', async ({ page, app }) => {
  await app.open('#문서');
  await openNote(page, '한글 입력 시험');
  await typeAtEnd(page, '\n다람쥐 헌 쳇바퀴에 타고파');
  await expect(saved(page)).toBeVisible({ timeout: 15_000 });
  await app.restart();
  await app.open('#문서');
  await openNote(page, '한글 입력 시험');
  await expect(body(page)).toContainText('다람쥐 헌 쳇바퀴에 타고파');
});

test('creates a note with a Korean title', async ({ page, app }) => {
  await app.open('#문서');
  await page.getByRole('button', { name: '새 문서', exact: true }).click();
  const title = page.getByRole('textbox', { name: '문서 제목' });
  await expect(title).toHaveValue('새 문서');
  await title.fill('새로 만든 한글 제목');
  await expect(saved(page)).toBeVisible({ timeout: 15_000 });
  await app.restart();
  await app.open('#문서');
  await openNote(page, '새로 만든 한글 제목');
});

test('renders math, mermaid and the PDF attachment', async ({ page, app }) => {
  await app.open('#문서');
  await openNote(page, '수식 시험');
  await expect(body(page).locator('.katex').first()).toBeVisible();
  await openNote(page, '다이어그램 시험');
  await expect(body(page).locator('svg').first()).toBeVisible();
  await page.getByRole('button', { name: '미리보기', exact: true }).click();
  await expect(page.getByLabel('마크다운 미리보기').locator('.md-mermaid-canvas svg').first()).toBeVisible();
  await page.getByRole('button', { name: '편집', exact: true }).click();
  await openNote(page, 'PDF 시험');
  await page.getByRole('button', { name: 'sample.pdf 미리보기' }).click();
  const canvas = page.getByRole('dialog').getByRole('img', { name: 'sample.pdf 1쪽' });
  await expect(canvas).toBeVisible();
  // Something other than a blank page was drawn.
  const inked = await canvas.evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
    return data.some((v, i) => i % 4 !== 3 && v < 128);
  });
  expect(inked).toBe(true);
});

test('1MB note opens and accepts typing', async ({ page, app }) => {
  test.setTimeout(90_000);
  await app.open('#문서');
  let started = Date.now();
  await openNote(page, '큰 문서 1MB');
  await expect(body(page)).toContainText('큰 문서 입력 시험용 문장입니다.');
  const openMs = Date.now() - started;
  await body(page).click();
  const keys: number[] = [];
  for (const key of '가나다라마바사아자차카타파하거너더러머버') {
    started = Date.now();
    await page.keyboard.type(key);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
    keys.push(Date.now() - started);
  }
  await expect(body(page)).toContainText('가나다라마바사아자차카타파하거너더러머버');
  keys.sort((a, b) => a - b);
  console.log(`1MB note: open ${openMs} ms, key median ${keys[10]} ms, max ${keys.at(-1)} ms`);
  await expect(saved(page)).toBeVisible({ timeout: 30_000 });
});

test('a chat message is posted once', async ({ page, app }) => {
  await app.open('#서버');
  const composer = page.locator('textarea').last();
  await composer.fill('채팅 한글 시험입니다');
  await composer.press('Enter');
  const sent = page.getByRole('main').getByText('채팅 한글 시험입니다', { exact: true });
  await expect(sent).toHaveCount(1);
  await expect(composer).toHaveValue('');
  await app.restart();
  await app.open('#서버');
  await expect(sent).toHaveCount(1);
});

const PC = '이 PC에서 고친 줄';
const SERVER = '서버에서 고친 줄';

for (const [label, kept, dropped] of [
  ['이 PC 내용 사용', PC, SERVER],
  ['서버 내용 사용', SERVER, PC],
  ['둘 다 보관', SERVER, PC],
]) {
  test(`conflict: ${label}, with the note open`, async ({ page, app }) => {
    await app.open('#문서');
    await openNote(page, '충돌 시험');
    await page.getByRole('button', { name: '시험', exact: true }).click();
    const panel = page.getByRole('dialog', { name: '시험 패널' });
    await panel.getByRole('button', { name: '충돌 만들기' }).click();
    await expect(body(page)).toContainText(PC);
    await panel.getByRole('button', { name: label }).click();
    await expect(panel.getByText('충돌 없음')).toBeVisible();
    await expect(body(page)).toContainText(kept);
    await expect(body(page)).not.toContainText(dropped);
    // The editor holds the current version: the next save is accepted.
    await panel.getByRole('button', { name: '시험 패널 닫기' }).click();
    await typeAtEnd(page, '\n해결 뒤에 쓴 줄');
    await expect(saved(page)).toBeVisible({ timeout: 15_000 });
    await app.restart();
    await app.open('#문서');
    await openNote(page, '충돌 시험');
    await expect(body(page)).toContainText('해결 뒤에 쓴 줄');
    await expect(body(page)).toContainText(kept);
    if (label === '둘 다 보관') {
      await page.getByRole('tree').getByRole('button', { name: /^충돌 시험 \(이 PC 사본 / }).click();
      await expect(body(page)).toContainText(PC);
    }
  });
}

test('every page opens', async ({ page, app }) => {
  unhandled.clear();
  await app.open();
  for (const name of ['알림함', '정리', '검색', '지원', '설정', '에이전트', '소통/대화', '서버', '홈']) {
    await page.evaluate((hash) => (location.hash = hash), name);
    await page.waitForTimeout(800);
  }
  expect([...unhandled]).toEqual([]);
});
