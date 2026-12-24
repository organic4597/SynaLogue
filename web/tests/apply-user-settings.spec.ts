import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 저장만 되고 적용되지 않던 사용자 설정(SPEC-30 / WEB-D-17 / SOC-R-15).
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function call(page: Page, method: 'get' | 'post' | 'patch', path: string, data?: object) {
  const res = await page.request[method](`${API}/${path}`, { headers: H, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function signup(page: Page, preferences?: object) {
  const username = `a${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  await call(page, 'post', 'signup', {
    username, display_name: '설정', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only',
  });
  if (preferences) await call(page, 'patch', 'me/preferences', preferences);
  return username;
}

const create = (page: Page, title: string, body: string) =>
  call(page, 'post', 'notes', { title, body, approval_required: false }) as Promise<{ id: string }>;
const serverBody = async (page: Page, id: string) => (await call(page, 'get', `notes/${id}`)).body as string;
const editor = (page: Page) => page.getByRole('textbox', { name: '마크다운 본문' });

async function openNote(page: Page, id: string, text: string) {
  await page.goto(`${BASE}/#문서/${id}`);
  await expect(editor(page)).toContainText(text);
}

async function typeAtEnd(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

async function openWith(page: Page, preferences?: object, body = 'BASE') {
  await signup(page, preferences);
  const note = await create(page, '설정 문서', body);
  await openNote(page, note.id, body.split('\n')[0].replace(/^[#\- ]+/, ''));
  return note;
}

test('자동 저장: 바꾼 적 없으면 입력을 멈춘 뒤 곧바로 저장한다', async ({ page }) => {
  const note = await openWith(page);
  await typeAtEnd(page, ' TYPED');
  await expect.poll(() => serverBody(page, note.id), { timeout: 4000 }).toBe('BASE TYPED');
});

test('자동 저장: 10초를 고르면 그 간격 뒤에 저장한다', async ({ page }) => {
  const note = await openWith(page, { editor_auto_save_sec: 10 });
  await typeAtEnd(page, ' TYPED');
  await page.waitForTimeout(4000);
  expect(await serverBody(page, note.id)).toBe('BASE');
  await expect.poll(() => serverBody(page, note.id), { timeout: 12000 }).toBe('BASE TYPED');
});

test('자동 저장: 간격을 고르면 계속 입력해도 간격마다 저장한다', async ({ page }) => {
  const note = await openWith(page, { editor_auto_save_sec: 3 });
  await editor(page).click();
  await page.keyboard.press('Control+End');
  let saved = 'BASE';
  for (let i = 0; i < 8 && saved === 'BASE'; i += 1) {
    await page.keyboard.type('x');
    await page.waitForTimeout(800);
    saved = await serverBody(page, note.id);
  }
  expect(saved).toContain('BASEx');
});

for (const [name, leave] of [
  ['다른 문서로', (page: Page, other: string) => page.evaluate((id) => { location.hash = `문서/${id}`; }, other)],
  ['다른 화면으로', (page: Page) => page.evaluate(() => { location.hash = '홈'; })],
] as const) {
  test(`자동 저장 30초여도 ${name} 이동하면 바로 저장한다`, async ({ page }) => {
    await signup(page, { editor_auto_save_sec: 30 });
    const other = await create(page, '다른 문서', 'OTHER');
    const note = await create(page, '설정 문서', 'BASE');
    await openNote(page, note.id, 'BASE');
    await typeAtEnd(page, ' TYPED');
    await leave(page, other.id);
    await expect.poll(() => serverBody(page, note.id), { timeout: 5000 }).toBe('BASE TYPED');
  });
}

test('자동 저장 30초에서 탭을 닫아도 입력이 남는다', async ({ page, context }) => {
  const note = await openWith(page, { editor_auto_save_sec: 30 });
  await typeAtEnd(page, ' TYPED');
  let asked = false;
  page.on('dialog', (dialog) => { asked = true; void dialog.accept(); });
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => asked).toBe(true);
  const next = await context.newPage();
  await openNote(next, note.id, 'BASE TYPED');
});

test('편집기 보기: 분할을 고르면 분할 화면으로 연다', async ({ page }) => {
  await openWith(page, { editor_mode: 'split' });
  await expect(page.getByRole('button', { name: '분할', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('마크다운 미리보기')).toBeVisible();
});

test('편집기 보기: 원문을 고르면 실시간 서식을 끈다', async ({ page }) => {
  await openWith(page, { editor_mode: 'source' });
  await page.locator('.document-options summary').click();
  await expect(page.getByRole('button', { name: /실시간 서식: 꺼짐/ })).toBeVisible();
});

test('편집기 글꼴·폭: 고른 값이 본문에 적용된다', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  await openWith(page, { editor_font: 'mono', editor_line_width: 'narrow' });
  const font = () => page.locator('.writing-body .cm-scroller').evaluate((el) => getComputedStyle(el).fontFamily);
  const width = async () => Math.round((await page.locator('.writing-page').boundingBox())!.width);
  expect(await font()).toContain('monospace');
  expect(await width()).toBe(680);

  await page.goto(`${BASE}/#설정`);
  await page.getByRole('tab', { name: /문서|협업/ }).click();
  await page.getByLabel('편집기 글꼴').selectOption('serif');
  await page.getByLabel('문서 본문 폭').selectOption('wide');
  await page.getByRole('button', { name: '문서·협업 설정 저장' }).click();
  await expect(page.getByRole('status')).toContainText('서버에 저장했습니다');
  await page.goto(`${BASE}/#문서`);
  await expect(editor(page)).toContainText('BASE');
  expect(await font()).toMatch(/(^|, )serif$/);
  expect(await width()).toBeGreaterThan(900);
});

test('들여쓰기 4칸: Tab이 목록을 4칸 들여쓰고 Shift+Tab이 되돌린다', async ({ page }) => {
  const note = await openWith(page, { editor_tab_size: 4 }, '- item');
  await editor(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Tab');
  await expect.poll(() => serverBody(page, note.id)).toBe('    - item');
  await page.keyboard.press('Shift+Tab');
  await expect.poll(() => serverBody(page, note.id)).toBe('- item');
});

test('사이드바: 접힘 설정이면 접힌 채 시작하고 다시 펼칠 수 있다', async ({ page }) => {
  await signup(page, { sidebar_collapsed: true });
  await page.goto(`${BASE}/#홈`);
  await expect(page.locator('.shell')).toHaveClass(/is-sidebar-collapsed/);
  await page.keyboard.press('Control+\\');
  await expect(page.locator('.shell')).not.toHaveClass(/is-sidebar-collapsed/);
});

test('타임라인 2주 설정이면 2주 보기로 연다', async ({ page }) => {
  await signup(page, { timeline_default_weeks: 2 });
  const server = await call(page, 'post', 'servers', { name: '타임라인' });
  await page.goto(`${BASE}/#서버/${server.id}`);
  await page.getByRole('tab', { name: /타임라인/ }).click();
  await expect(page.getByRole('button', { name: '2주', exact: true })).toHaveClass(/is-active/);
});

test('일일 근무시간 기본값이 새로 만들거나 참여한 서버에 적용된다', async ({ page, browser }) => {
  await signup(page, { default_daily_hours: 6 });
  const mine = await call(page, 'post', 'servers', { name: '내 서버' });
  const owner = (await call(page, 'get', `servers/${mine.id}`)).members[0];
  expect(owner).toMatchObject({ daily_capacity_hours: 6, role_title: '리드' });

  const context = await browser.newContext();
  const other = await context.newPage();
  const username = await signup(other, { default_daily_hours: 4.5 });
  const { code } = await call(page, 'post', `servers/${mine.id}/invites`, {});
  await call(other, 'post', 'servers/join', { code });
  const members = (await call(page, 'get', `servers/${mine.id}`)).members as Array<{ username: string }>;
  expect(members.find((m) => m.username === username)).toMatchObject({ daily_capacity_hours: 4.5, role_title: '멤버' });
  await context.close();
});

test('멘션·답글 알림을 끄면 목록과 배지에서 빠진다', async ({ page, browser }) => {
  const me = await signup(page);
  const mine = await call(page, 'post', 'servers', { name: '알림' });
  const channel = (await call(page, 'get', `servers/${mine.id}`)).channels[0].id as string;
  const { code } = await call(page, 'post', `servers/${mine.id}/invites`, {});
  const messages = `servers/${mine.id}/channels/${channel}/messages`;
  const parent = await call(page, 'post', messages, { body: '원글', client_id: randomUUID() });
  const context = await browser.newContext();
  const other = await context.newPage();
  await signup(other);
  await call(other, 'post', 'servers/join', { code });
  await call(other, 'post', messages, { body: `@${me} 확인`, client_id: randomUUID() });
  await call(other, 'post', messages, { body: '답글', reply_to: parent.id ?? parent.message.id, client_id: randomUUID() });

  const counts = async () => (await call(page, 'get', 'notifications/summary')).counts;
  expect(await counts()).toMatchObject({ all: 2, mention: 1, reply: 1 });
  await call(page, 'patch', 'me/preferences', { notify_mentions: false });
  expect(await counts()).toMatchObject({ all: 1, mention: 0, reply: 1 });
  await call(page, 'patch', 'me/preferences', { notify_replies: false });
  expect(await counts()).toMatchObject({ all: 0, mention: 0, reply: 0 });
  expect((await call(page, 'get', 'notifications')).items).toHaveLength(0);
  await page.goto(`${BASE}/#홈`);
  await expect(page.locator('.rail-badge')).toHaveCount(0);
  await context.close();
});

test("기능이 없는 알림 설정은 보이지 않고, 저장해도 기존 값은 남는다", async ({ page }) => {
  await signup(page, { notify_handoffs: false, notify_sound: true, dnd_enabled: true });
  await page.goto(`${BASE}/#설정`);
  await page.getByRole("tab", { name: /화면/ }).click();
  await expect(page.getByLabel(/메시지 알림 받기/).first()).toBeVisible();
  for (const label of [/작업 인계/, /알림음 재생/, /방해 금지/]) await expect(page.getByLabel(label)).toHaveCount(0);
  await expect(page.getByText("방해 금지")).toHaveCount(0);
  await page.getByRole("button", { name: "환경설정 저장" }).click();
  await expect(page.getByRole("status")).toContainText("서버에 저장했습니다");
  const { preferences } = await call(page, "get", "me/settings");
  expect(preferences).toMatchObject({ notify_handoffs: false, notify_sound: true, dnd_enabled: true });
});
