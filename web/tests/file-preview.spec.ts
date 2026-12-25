import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 첨부 파일 미리보기: 이미지와 PDF는 보기만 하고, 나머지는 내려받기만 한다.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');

/** 페이지마다 글자가 있고, 열면 alert를 띄우는 스크립트가 든 PDF. */
function makePdf(pages: number): Buffer {
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>',
    `<< /Type /Pages /Count ${pages} /Kids [${kids}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < pages; i += 1) {
    const stream = `BT /F1 36 Tf 40 700 Td (Page ${i + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

type Upload = [name: string, mimeType: string, buffer: Buffer];

async function post(page: Page, path: string, options: object) {
  const res = await page.request.post(`${API}/${path}`, { headers: H, ...options });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function signup(page: Page) {
  const username = `p${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  await post(page, 'signup', {
    data: { username, display_name: '미리보기', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
}

/** 스크립트 실행, CSP 위반, 외부 요청이 하나도 없어야 한다. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on('dialog', (d) => { problems.push(`dialog ${d.message()}`); void d.dismiss(); });
  page.on('console', (m) => { if (/Content Security Policy|unsafe-eval/i.test(m.text())) problems.push(m.text()); });
  page.on('request', (r) => {
    const url = r.url();
    if (!url.startsWith(BASE) && !/^(blob|data):/.test(url) && !url.includes('cloudflareinsights')) problems.push(`request ${url}`);
  });
  return problems;
}

async function openNote(page: Page, files: Upload[]) {
  const note = await post(page, 'notes', { data: { title: '미리보기 노트', body: '본문', approval_required: false } });
  for (const [name, mimeType, buffer] of files) {
    await post(page, `notes/${note.id}/attachments`, { multipart: { file: { name, mimeType, buffer } } });
  }
  await page.goto(`${BASE}/#문서/${note.id}`);
}

const preview = (page: Page, name: string) => page.getByRole('button', { name: `${name} 미리보기` });

async function expectFits(page: Page, width: number) {
  const box = (await page.getByRole('dialog').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
}

/** 캔버스에 글자가 실제로 그려졌는지 확인한다. */
const inked = (page: Page) =>
  page.getByRole('dialog').locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
    if (!canvas.width) return false;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    return data.some((v, i) => i % 4 === 0 && v < 100 && data[i + 3] === 255);
  });

for (const width of [1280, 360]) {
  test(`노트 첨부 이미지와 PDF를 미리 본다 (${width}px)`, async ({ page }) => {
    const problems = watch(page);
    await page.setViewportSize({ width, height: 740 });
    await page.addInitScript(() => {
      const revoked: string[] = [];
      const original = URL.revokeObjectURL.bind(URL);
      Object.assign(window, { revoked });
      URL.revokeObjectURL = (url) => { revoked.push(url); original(url); };
    });
    await signup(page);
    await openNote(page, [
      ['사진.png', 'image/png', PNG],
      ['문서.pdf', 'application/pdf', makePdf(2)],
    ]);

    await preview(page, '사진.png').click();
    const dialog = page.getByRole('dialog', { name: '사진.png' });
    const img = dialog.getByRole('img', { name: '사진.png' });
    await expect(img).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    await expect(dialog.getByRole('button', { name: '닫기' })).toBeFocused();
    await expectFits(page, width);
    // 포커스는 창 안에 갇힌다.
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('dialog')) || document.activeElement === document.body)).toBe(true);
    const src = (await img.getAttribute('src'))!;
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(preview(page, '사진.png')).toBeFocused();
    // 닫으면 object URL은 해제된다.
    await expect.poll(() => page.evaluate(() => (window as unknown as { revoked: string[] }).revoked)).toContain(src);

    await preview(page, '문서.pdf').click();
    const pdf = page.getByRole('dialog', { name: '문서.pdf' });
    await expect(pdf.getByText('1 / 2')).toBeVisible();
    await expect.poll(() => inked(page)).toBe(true);
    await expect(pdf.getByRole('button', { name: '이전 쪽' })).toBeDisabled();
    await pdf.getByRole('button', { name: '다음 쪽' }).click();
    await expect(pdf.getByText('2 / 2')).toBeVisible();
    await expectFits(page, width);
    await page.screenshot({ path: `/tmp/file-preview-${width}.png` });
    const download = page.waitForEvent('download');
    await pdf.getByRole('button', { name: '다운로드' }).click();
    expect((await download).suggestedFilename()).toBe('문서.pdf');
    await pdf.getByRole('button', { name: '닫기' }).click();
    await expect(pdf).toHaveCount(0);
    expect(problems).toEqual([]);
  });
}

test('위장 파일은 그리지 않고, SVG와 HTML에는 미리보기가 없다', async ({ page }) => {
  const problems = watch(page);
  await signup(page);
  await openNote(page, [
    ['위장.png', 'image/png', HTML],
    ['위장.pdf', 'application/pdf', SVG],
    ['깨짐.pdf', 'application/pdf', Buffer.from('%PDF-1.7\n고장')],
    ['그림.svg', 'image/svg+xml', SVG],
    ['문서.html', 'text/html', HTML],
  ]);
  for (const name of ['위장.png', '위장.pdf', '깨짐.pdf']) {
    await preview(page, name).click();
    const dialog = page.getByRole('dialog', { name });
    await expect(dialog.getByRole('alert')).toContainText('미리 볼 수 없');
    await expect(dialog.locator('img, iframe, object, embed')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '다운로드' })).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await expect(page.getByRole('button', { name: '그림.svg 다운로드' })).toBeVisible();
  await expect(preview(page, '그림.svg')).toHaveCount(0);
  await expect(preview(page, '문서.html')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('큰 파일은 받지 않고 다운로드를 안내한다', async ({ page }) => {
  await signup(page);
  const big = Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024)]);
  await openNote(page, [['큰사진.png', 'image/png', big]]);
  let fetched = 0;
  page.on('request', (r) => { if (/\/attachments\/[0-9a-f-]{36}$/.test(r.url())) fetched += 1; });
  await preview(page, '큰사진.png').click();
  const dialog = page.getByRole('dialog', { name: '큰사진.png' });
  await expect(dialog.getByRole('alert')).toContainText('20 MB');
  expect(fetched).toBe(0);
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '다운로드' }).click();
  expect((await download).suggestedFilename()).toBe('큰사진.png');
});

test('팀 채널 파일 모음과 메시지 첨부에서 미리 본다', async ({ page }) => {
  const problems = watch(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await signup(page);
  const server = await post(page, 'servers', { data: { name: '미리보기 서버' } });
  const detail = await (await page.request.get(`${API}/servers/${server.id}`, { headers: H })).json();
  const channel = `servers/${server.id}/channels/${detail.channels[0].id}`;
  const message = await post(page, `${channel}/messages`, { data: { body: '첨부', client_id: randomUUID() } });
  await post(page, `${channel}/messages/${message.id}/files`, {
    multipart: { file: { name: '팀.pdf', mimeType: 'application/pdf', buffer: makePdf(1) } },
  });
  await page.goto(`${BASE}/#서버/${server.id}/${detail.channels[0].id}`);

  const dialog = page.getByRole('dialog', { name: '팀.pdf' });
  const open = async (scope: ReturnType<Page['getByLabel']>) => {
    await scope.getByRole('button', { name: '팀.pdf 미리보기' }).click();
    await expect(dialog.getByText('1 / 1')).toBeVisible();
    await expect.poll(() => inked(page)).toBe(true);
    await expectFits(page, 360);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  };
  await open(page.getByLabel('메시지 첨부 파일'));
  await page.getByRole('button', { name: /채널 파일 모음/ }).click();
  await open(page.getByRole('region', { name: '채널 파일 모음' }));
  expect(problems).toEqual([]);
});
