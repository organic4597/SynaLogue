import { createReadStream, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { HWP_SAMPLE, HWPX_SAMPLE, HWPX_MALICIOUS, PNG, makePdf, zip, makeDocx, makeXlsx, makePptx } from './fixtures/documents';

let server: ViteDevServer;
let BASE = '';

test.beforeAll(async () => {
  server = await createServer({
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [
      {
        name: 'viewer-test-page',
        configureServer(dev) {
          dev.middlewares.use((req, res, next) => {
            // vite.config.ts는 build에서만 pdf.js 자산을 복사하므로 개발 시험에서는 직접 제공한다.
            const asset = (req.url ?? '').split('?')[0];
            if (asset.startsWith('/pdfjs/')) {
              const rel = asset.slice('/pdfjs/'.length);
              const file = resolve(new URL('..', import.meta.url).pathname, 'node_modules/pdfjs-dist', rel);
              if (!rel.includes('..') && existsSync(file)) {
                res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
                createReadStream(file).pipe(res);
                return;
              }
            }
            // 운영 CSP와 같은 출처 제한. WebAssembly에는 wasm-unsafe-eval이 필요하다.
            res.setHeader(
              'content-security-policy',
              "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: blob: data:; worker-src 'self' blob:",
            );
            next();
          });
          dev.middlewares.use('/__viewer_test', (_req, res) => {
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.end('<!doctype html><html lang="ko"><meta charset="utf-8"><body><div id="root"></div></body></html>');
          });
        },
      },
    ],
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('vite server did not start');
  BASE = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await server?.close();
});

test.use({ viewport: { width: 1000, height: 800 } });
test.setTimeout(120_000);

async function openHarness(page: Page) {
  await page.goto(`${BASE}/__viewer_test`);
  await page.evaluate(async () => {
    (window as unknown as { viewers: unknown }).viewers = await import('/src/lib/viewers/index.ts');
  });
}

function watch(page: Page) {
  const problems: string[] = [];
  page.on('dialog', (d) => {
    problems.push(`dialog ${d.message()}`);
    void d.dismiss();
  });
  page.on('pageerror', (e) => problems.push(`pageerror ${e.message}`));
  page.on('popup', (p) => problems.push(`popup ${p.url()}`));
  page.on('request', (r) => {
    const url = r.url();
    if (!url.startsWith(BASE) && !/^(blob|data):/.test(url)) problems.push(`request ${url}`);
  });
  return problems;
}

type MountResult = { ok: boolean; message?: string };

async function mount(page: Page, name: string, bytes: Buffer): Promise<MountResult> {
  return page.evaluate(
    async ({ name, b64 }) => {
      const w = window as unknown as {
        viewers: { mountViewer: (root: HTMLElement, file: { name: string; data: ArrayBuffer }) => Promise<() => void> };
        dispose?: () => void;
      };
      w.dispose?.();
      w.dispose = undefined;
      const root = document.getElementById('root')!;
      root.replaceChildren();
      const bin = atob(b64);
      const data = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) data[i] = bin.charCodeAt(i);
      try {
        w.dispose = await w.viewers.mountViewer(root, { name, data: data.buffer });
        return { ok: true };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
    { name, b64: bytes.toString('base64') },
  );
}

const canvasInked = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('#root canvas');
    if (!canvas || !canvas.width || !canvas.height) return false;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && (data[i] < 180 || data[i + 1] < 180 || data[i + 2] < 180)) return true;
    }
    return false;
  });

test('viewerKind는 허용된 확장자만 연다', async ({ page }) => {
  await openHarness(page);
  const kinds = await page.evaluate(() => {
    const { viewerKind } = (window as unknown as { viewers: { viewerKind: (n: string) => string | null } }).viewers;
    return Object.fromEntries(
      ['a.pdf', 'A.JPEG', '사진.png', 'x.gif', 'x.webp', 'a.hwp', 'a.hwpx', 'a.docx', 'a.xlsx', 'a.pptx', 'a.svg', 'a.html', 'a.exe', 'a.zip', 'a.doc', 'a.xls', 'a.pptx.html', '.pdf'].map(
        (name) => [name, viewerKind(name)],
      ),
    );
  });
  expect(kinds).toEqual({
    'a.pdf': 'pdf',
    'A.JPEG': 'image',
    '사진.png': 'image',
    'x.gif': 'image',
    'x.webp': 'image',
    'a.hwp': 'hwp',
    'a.hwpx': 'hwp',
    'a.docx': 'docx',
    'a.xlsx': 'xlsx',
    'a.pptx': 'pptx',
    'a.svg': null,
    'a.html': null,
    'a.exe': null,
    'a.zip': null,
    'a.doc': null,
    'a.xls': null,
    'a.pptx.html': null,
    '.pdf': null,
  });
  expect(await mount(page, '악성.html', Buffer.from('<script>alert(1)</script>'))).toMatchObject({
    ok: false,
    message: '미리 볼 수 없는 형식입니다.',
  });
});

test('PDF와 이미지를 Canvas/object URL로 그린다', async ({ page }) => {
  const problems = watch(page);
  await openHarness(page);
  expect(await mount(page, '사진.png', PNG)).toEqual({ ok: true });
  const img = page.locator('#root img');
  await expect(img).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

  expect(await mount(page, '문서.pdf', makePdf(2))).toEqual({ ok: true });
  await expect(page.getByText('1 / 2')).toBeVisible();
  await expect.poll(() => canvasInked(page)).toBe(true);
  await page.getByRole('button', { name: '다음 쪽' }).click();
  await expect(page.getByText('2 / 2')).toBeVisible();

  // 확장자와 내용이 다르면 그리지 않는다.
  expect(await mount(page, '위장.png', Buffer.from('<!doctype html><script>alert(1)</script>'))).toMatchObject({
    ok: false,
    message: '미리 볼 수 없는 파일입니다. 내용이 확장자와 맞지 않습니다.',
  });
  expect(await mount(page, '위장.pdf', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toMatchObject({
    ok: false,
  });
  expect(await page.locator('#root canvas, #root img, #root iframe, #root a').count()).toBe(0);
  expect(problems).toEqual([]);
});

test('HWP·HWPX·DOCX·XLSX·PPTX 한글 문서를 그린다', async ({ page }) => {
  const problems = watch(page);
  await openHarness(page);
  const cases: Array<[string, Buffer]> = [
    ['한글.hwp', HWP_SAMPLE],
    ['한글.hwpx', HWPX_SAMPLE],
    ['문서.docx', makeDocx(false)],
    ['시트.xlsx', makeXlsx(false)],
    ['발표.pptx', makePptx(false)],
  ];
  for (const [name, bytes] of cases) {
    const result = await mount(page, name, bytes);
    expect(result, name).toEqual({ ok: true });
    await expect(page.locator('#root canvas').first()).toBeVisible();
    await expect.poll(() => canvasInked(page), { message: `${name} 캔버스`, timeout: 15_000 }).toBe(true);
  }
  expect(problems).toEqual([]);
});

test('악성 문서는 스크립트를 실행하거나 외부로 요청하지 않는다', async ({ page }) => {
  const problems = watch(page);
  await openHarness(page);
  const cases: Array<[string, Buffer]> = [
    ['악성.docx', makeDocx(true)],
    ['악성.xlsx', makeXlsx(true)],
    ['악성.pptx', makePptx(true)],
    ['악성.hwpx', HWPX_MALICIOUS],
  ];
  for (const [name, bytes] of cases) {
    await page.evaluate(() => {
      delete (window as unknown as { __pwned?: number }).__pwned;
    });
    const result = await mount(page, name, bytes);
    expect(result, name).toEqual({ ok: true });
    await expect.poll(() => canvasInked(page), { message: `${name} 캔버스`, timeout: 15_000 }).toBe(true);
    const box = await page.locator('#root canvas').first().boundingBox();
    if (box) await page.mouse.click(box.x + Math.min(100, box.width / 2), box.y + Math.min(100, box.height / 2));
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(await page.locator('#root a[href], #root iframe, #root object, #root embed').count()).toBe(0);
  }
  expect(problems).toEqual([]);
});

test('매크로 문서, 위장 압축 파일, 큰 파일은 거부한다', async ({ page }) => {
  await openHarness(page);
  const macro = zip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': '<w:document/>',
    'word/vbaProject.bin': Buffer.from('macro'),
  });
  expect(await mount(page, '매크로.docx', macro)).toMatchObject({ ok: false });
  expect(await mount(page, '가짜.hwpx', Buffer.from('<html><script>alert(1)</script></html>'))).toMatchObject({
    ok: false,
  });
  expect(await mount(page, '가짜.docx', makePptx(false))).toMatchObject({ ok: false });

  const big = await page.evaluate(async () => {
    const root = document.getElementById('root')!;
    root.replaceChildren();
    const w = window as unknown as {
      viewers: { mountViewer: (root: HTMLElement, file: { name: string; data: ArrayBuffer }) => Promise<() => void> };
    };
    try {
      const data = new Uint8Array(20 * 1024 * 1024 + 1);
      await w.viewers.mountViewer(root, { name: '큰.pdf', data: data.buffer });
      return 'mounted';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  expect(big).toContain('20 MB');
  expect(await page.locator('#root canvas, #root img, #root *').count()).toBe(0);
});
