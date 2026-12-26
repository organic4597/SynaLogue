import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, request, test, type Locator, type Page } from '@playwright/test';
import { HWP_SAMPLE, HWPX_SAMPLE, makeDocx, makePdf, makePptx, makeXlsx, zip } from './fixtures/documents';

// 문서함 파일: 목 없이 실제 서버와 빌드된 웹(운영 CSP)으로 처음부터 끝까지 확인한다.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';
const GIF = Buffer.from('R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');

type Upload = { name: string; mimeType: string; buffer: Buffer };
const upload = (name: string, buffer: Buffer): Upload => ({ name, mimeType: 'application/octet-stream', buffer });

async function signup(page: Page): Promise<string> {
  const username = `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const res = await page.request.post(`${API}/signup`, {
    headers: HEADERS,
    data: {
      username,
      display_name: '문서함 E2E',
      email: `${username}@example.test`,
      password: PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

/** CSP 위반, 페이지 오류, 외부 요청을 모은다. */
async function watch(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror ${e.message}`));
  page.on('popup', (p) => problems.push(`popup ${p.url()}`));
  page.on('console', (m) => {
    if (/content security policy/i.test(m.text())) problems.push(`console ${m.text()}`);
  });
  page.context().on('request', (r) => {
    const url = r.url();
    if (!url.startsWith(BASE) && !/^(blob|data):/.test(url)) problems.push(`request ${url}`);
  });
  await page.exposeFunction('__cspViolation', (text: string) => problems.push(`csp ${text}`));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __cspViolation: (t: string) => void }).__cspViolation(
        `${e.violatedDirective} ${e.blockedURI}`,
      );
    });
  });
  return problems;
}

async function image(page: Page, type: string): Promise<Buffer> {
  const url = await page.evaluate((mime) => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 80;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#c0392b';
    ctx.fillRect(10, 10, 100, 60);
    return canvas.toDataURL(mime);
  }, type);
  expect(url.startsWith(`data:${type}`)).toBe(true);
  return Buffer.from(url.split(',')[1], 'base64');
}

const inked = (dialog: Locator) =>
  dialog.evaluate((root) =>
    Array.from(root.querySelectorAll('canvas')).some((canvas) => {
      if (!canvas.width || !canvas.height || !canvas.getBoundingClientRect().width) return false;
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 0 && (data[i] < 180 || data[i + 1] < 180 || data[i + 2] < 180)) return true;
      }
      return false;
    }),
  );

const row = (page: Page, name: string) =>
  page.locator('[data-cat-file-id]').filter({ has: page.getByRole('button', { name: `${name} 작업 메뉴`, exact: true }) });
const folderRow = (page: Page, path: string) => page.locator(`[data-cat-folder-path="${path}"]`);

async function menu(page: Page, name: string, item: string) {
  await page.getByRole('button', { name: `${name} 작업 메뉴`, exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

async function submitModal(page: Page, value: string) {
  const form = page.locator('form').filter({ has: page.getByRole('button', { name: '확인' }) });
  await form.locator('input').fill(value);
  await form.getByRole('button', { name: '확인' }).click();
}

async function view(page: Page, name: string, pages?: number) {
  await row(page, name).dblclick();
  const dialog = page.getByRole('dialog', { name });
  await expect(dialog).toBeVisible();
  if (/\.(png|jpe?g|gif|webp)$/i.test(name)) {
    const img = dialog.getByRole('img', { name });
    await expect(img).toBeVisible();
    expect(await img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  } else {
    await expect.poll(() => inked(dialog), { message: `${name} 캔버스`, timeout: 60_000 }).toBe(true);
  }
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  if (pages) {
    await expect(dialog.getByText(`1 / ${pages}`)).toBeVisible();
    await dialog.getByRole('button', { name: '다음 쪽' }).click();
    await expect(dialog.getByText(`2 / ${pages}`)).toBeVisible();
    await expect.poll(() => inked(dialog), { message: `${name} 2쪽`, timeout: 30_000 }).toBe(true);
    await dialog.getByRole('button', { name: '이전 쪽' }).click();
    await expect(dialog.getByText(`1 / ${pages}`)).toBeVisible();
  }
  await dialog.getByRole('button', { name: '닫기' }).click();
  await expect(dialog).toHaveCount(0);
}

async function download(page: Page, name: string): Promise<Buffer> {
  const pending = page.waitForEvent('download', { timeout: 20_000 });
  await menu(page, name, '다운로드');
  return readFileSync(await (await pending).path());
}

test.setTimeout(300_000);

test('실제 서버: 업로드·보기·가져오기·이름 변경·이동·다운로드·휴지통·거부', async ({ page }) => {
  const problems = await watch(page);
  await signup(page);
  await page.goto(`${BASE}/#정리`);
  const picker = page.getByLabel('업로드할 파일 선택');
  const panel = page.getByRole('region', { name: '파일 업로드' });

  const files: Upload[] = [
    upload('문서.pdf', makePdf(2)),
    upload('그림.png', await image(page, 'image/png')),
    upload('사진.jpg', await image(page, 'image/jpeg')),
    upload('사진2.jpeg', await image(page, 'image/jpeg')),
    upload('움짤.gif', GIF),
    upload('웹.webp', await image(page, 'image/webp')),
    upload('한글.hwp', HWP_SAMPLE),
    upload('한글.hwpx', HWPX_SAMPLE),
    upload('워드.docx', makeDocx(false, 2)),
    upload('시트.xlsx', makeXlsx(false)),
    upload('발표.pptx', makePptx(false)),
  ];
  await picker.setInputFiles(files);
  await expect(panel.getByText(`완료 ${files.length}개`)).toBeVisible({ timeout: 60_000 });

  for (const file of files) {
    await view(page, file.name, /^(문서\.pdf|워드\.docx)$/.test(file.name) ? 2 : undefined);
  }
  for (const [index, file] of files.entries()) {
    // Chromium은 짧은 시간에 10개를 넘는 연속 내려받기를 버린다. 중간에 새로 열어 시험한다.
    if (index === 8) await page.reload();
    expect((await download(page, file.name)).equals(file.buffer), file.name).toBe(true);
  }

  // 이름 변경, 새 폴더로 이동
  await menu(page, '문서.pdf', '이름 변경');
  await submitModal(page, '보고서.pdf');
  await expect(row(page, '보고서.pdf')).toBeVisible();
  await menu(page, '보고서.pdf', '폴더 이동');
  await submitModal(page, '자료');
  await expect(folderRow(page, '자료')).toBeVisible();

  // .md는 선택한 폴더의 노트가 되고, CP949 .txt는 깨지지 않으며, 읽을 수 없는 글자는 거부한다.
  const chooser = page.waitForEvent('filechooser');
  await folderRow(page, '자료').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '이 폴더에 파일 업로드' }).click();
  const markdown = '# 회의록\r\n\r\n본문입니다.\r\n';
  await (await chooser).setFiles([
    upload('회의록.md', Buffer.from(markdown)),
    upload('옛한글.txt', Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])),
    upload('깨짐.txt', Buffer.from([0xff, 0xfe, 0x41, 0x00])),
  ]);
  await expect(panel.getByText('글자 인코딩을 알 수 없어', { exact: false })).toBeVisible();
  await expect(panel.getByText('노트로 가져왔습니다.')).toHaveCount(2);
  const notes = (await (await page.request.get(`${API}/notes`)).json()) as Array<{ id: string; title: string }>;
  expect(notes.map((n) => n.title).sort()).toEqual(['옛한글', '회의록']);
  for (const [title, body] of [['회의록', markdown], ['옛한글', '한글']]) {
    const id = notes.find((n) => n.title === title)!.id;
    const note = (await (await page.request.get(`${API}/notes/${id}`)).json()) as { body: string };
    expect(note.body).toBe(body);
    const item = (await (await page.request.get(`${API}/catalog/notes/${id}`)).json()) as { vault_path: string };
    expect(item.vault_path).toBe(`자료/${title}.md`);
  }

  // 폴더 이름 변경은 노트와 파일(휴지통 포함)을 함께 옮긴다.
  await menu(page, '그림.png', '폴더 이동');
  await submitModal(page, '자료');
  await expect.poll(async () => (await listFiles(page, false)).find((f) => f.name === '그림.png')?.folder).toBe('자료');
  await menu(page, '그림.png', '휴지통으로 이동');
  await expect(row(page, '그림.png')).toHaveCount(0);
  await folderRow(page, '자료').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '폴더 이름 / 경로 변경' }).click();
  await submitModal(page, '보관');
  await expect(folderRow(page, '보관')).toBeVisible();
  await expect.poll(async () => (await listFiles(page, false)).find((f) => f.name === '보고서.pdf')?.folder).toBe('보관');
  expect((await listFiles(page, true)).find((f) => f.name === '그림.png')?.folder).toBe('보관');

  // 휴지통 보기에서 복원, 영구 삭제
  await page.getByLabel(/휴지통/).first().check();
  await expect(row(page, '그림.png')).toBeVisible();
  await page.getByRole('button', { name: '그림.png 작업 메뉴' }).click();
  await expect(page.getByRole('menuitem', { name: '이름 변경' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: '휴지통에서 복원' }).click();
  await expect.poll(async () => (await listFiles(page, false)).some((f) => f.name === '그림.png')).toBe(true);
  await menu(page, '그림.png', '휴지통으로 이동');
  await expect(row(page, '그림.png')).toContainText('휴지통');
  await menu(page, '그림.png', '영구 삭제');
  await page.getByRole('button', { name: '영구 삭제' }).last().click();
  await expect(row(page, '그림.png')).toHaveCount(0);
  expect(await listFiles(page, true)).toEqual([]);

  // 거부되는 형식과 위장 파일은 한국어 이유를 보여 준다.
  await panel.getByRole('button', { name: '목록 지우기' }).click();
  const rejected = [
    upload('실행.exe', Buffer.from('MZ')),
    upload('그림.svg', Buffer.from('<svg/>')),
    upload('묶음.zip', zip({ a: 'b' })),
    upload('위장.pdf', Buffer.from('MZ\x90\x00')),
    upload('매크로.docx', zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<x/>', 'word/vbaProject.bin': 'x' })),
  ];
  const before = (await listFiles(page, false)).length;
  await picker.setInputFiles(rejected);
  await expect(panel.getByText(`실패 ${rejected.length}개`, { exact: false })).toBeVisible();
  for (const message of await panel.getByRole('alert').allTextContents()) expect(message).toMatch(/[가-힣]/);
  expect((await listFiles(page, false)).length).toBe(before);

  // 390px: 가로 넘침 없이 문서를 본다.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ['보고서.pdf', '한글.hwp', '워드.docx', '시트.xlsx', '발표.pptx']) {
    await row(page, name).dblclick();
    const dialog = page.getByRole('dialog', { name });
    await expect.poll(() => inked(dialog), { message: `390px ${name}`, timeout: 60_000 }).toBe(true);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    const wide = await dialog.evaluate((root) =>
      Array.from(root.querySelectorAll('canvas')).filter((c) => c.getBoundingClientRect().width > 390).length,
    );
    expect(wide, name).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await dialog.getByRole('button', { name: '닫기' }).click();
  }
  expect(problems).toEqual([]);
});

async function listFiles(page: Page, trashed: boolean) {
  const res = await page.request.get(`${API}/files?trashed=${trashed}`);
  return ((await res.json()) as { files: Array<{ name: string; folder: string }> }).files;
}

// 운영자 step-up(TOTP)으로 이 사용자의 용량을 줄여 서버의 실제 거부를 확인한다.
function totp(step: number): string {
  // base32("abcdefghij1234567890" 시험 비밀) — tests/web.sh의 시험 전용 값
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = Array.from('MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U', (c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('실제 서버: 용량이 부족하면 업로드를 거부한다', async ({ page }) => {
  const id = await signup(page);
  const operator = await request.newContext({ baseURL: `${API}/`, extraHTTPHeaders: HEADERS });
  try {
    const login = await operator.post('login', { data: { email: 'operator@example.test', password: PASSWORD } });
    expect(login.ok(), await login.text()).toBeTruthy();
    await expect(async () => {
      const res = await operator.post('stepup/verify', {
        data: { code: totp(Math.floor(Date.now() / 30_000)) },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
    }).toPass({ timeout: 70_000, intervals: [5_000] });
    const res = await operator.patch(`operator/users/${id}`, { data: { quota: 1000 } });
    expect(res.ok(), await res.text()).toBeTruthy();
  } finally {
    await operator.dispose();
  }
  await page.goto(`${BASE}/#정리`);
  await page.getByLabel('업로드할 파일 선택').setInputFiles([upload('큰.pdf', Buffer.concat([makePdf(1), Buffer.alloc(2000, 32)]))]);
  await expect(page.getByRole('region', { name: '파일 업로드' }).getByRole('alert')).toContainText('용량');
  expect(await listFiles(page, false)).toEqual([]);
});
