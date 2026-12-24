import { randomUUID } from 'node:crypto';
import { expect, request, test, type Page } from '@playwright/test';

// 저장·전송하지 못한 글의 브라우저 사본은 로그아웃·계정 삭제·계정 전환 뒤에 남지 않아야 한다.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

type User = { id: string; email: string; username: string };

async function signup(page: Page): Promise<User> {
  const username = `p${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const email = `${username}@example.test`;
  const res = await page.request.post(`${API}/signup`, {
    headers: H,
    data: { username, display_name: '보관', email, password: PASSWORD, invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return { id: ((await res.json()) as { id: string }).id, email, username };
}

async function create(page: Page, title: string, body: string) {
  const res = await page.request.post(`${API}/notes`, { headers: H, data: { title, body, approval_required: false } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string };
}

/** 화면의 세션과 무관하게 그 계정의 서버 상태를 읽는다. */
async function serverState(user: User, noteId: string) {
  const ctx = await request.newContext();
  const login = await ctx.post(`${API}/login`, { headers: H, data: { email: user.email, password: PASSWORD } });
  expect(login.ok(), await login.text()).toBeTruthy();
  const note = (await (await ctx.get(`${API}/notes/${noteId}`)).json()) as { body: string };
  const drafts = await (await ctx.get(`${API}/drafts`)).text();
  await ctx.dispose();
  return { body: note.body, drafts };
}

const localText = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => /^syna:(editor:unsaved|social:drafts):/.test(k))
      .map((k) => `${k}=${localStorage.getItem(k)}`)
      .join('\n'));

const editor = (page: Page) => page.getByRole('textbox', { name: '마크다운 본문' });
const logoutButton = (page: Page) => page.getByRole('button', { name: '로그아웃', exact: true });
const loginEmail = (page: Page) => page.locator('input[name=email]');

async function openNote(page: Page, id: string, text: string) {
  await page.goto(`${BASE}/#문서/${id}`);
  await expect(editor(page)).toContainText(text);
}

async function typeAtEnd(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

async function login(page: Page, user: User) {
  await loginEmail(page).fill(user.email);
  await page.locator('input[name=password]').fill(PASSWORD);
  await page.locator('form button[type=submit], form button:not([type])').first().click();
  await expect(logoutButton(page)).toBeVisible();
}

const failWrites = async (page: Page, pattern: string) => {
  await page.route(pattern, (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()));
};

async function blocked(page: Page, patterns: string[]) {
  const user = await signup(page);
  const note = await create(page, '보관문서', '원본');
  await openNote(page, note.id, '원본');
  for (const p of patterns) await failWrites(page, p);
  await typeAtEnd(page, ' SECRET');
  await expect.poll(() => localText(page)).toContain('SECRET');
  return { user, note };
}

test('로그아웃은 저장 대기 중인 글을 먼저 저장하고 브라우저 사본을 남기지 않는다', async ({ page }) => {
  const user = await signup(page);
  const note = await create(page, '보관문서', '원본');
  await openNote(page, note.id, '원본');
  let asked = 0;
  page.on('dialog', (d) => { asked += 1; void d.dismiss(); });
  await typeAtEnd(page, ' PENDING');
  await logoutButton(page).click();
  await expect(loginEmail(page)).toBeVisible();
  await page.waitForTimeout(2000);
  expect(await localText(page)).toBe('');
  expect((await serverState(user, note.id)).body).toBe('원본 PENDING');
  expect(asked).toBe(0);
});

test('문서 저장이 안 되면 서버 복구 초안에 남기고 로그아웃한다', async ({ page }) => {
  const { user, note } = await blocked(page, ['**/api/v1/notes/*']);
  let asked = 0;
  page.on('dialog', (d) => { asked += 1; void d.dismiss(); });
  await logoutButton(page).click();
  await expect(loginEmail(page)).toBeVisible();
  await page.waitForTimeout(2000);
  expect(await localText(page)).toBe('');
  const state = await serverState(user, note.id);
  expect(state.body).toBe('원본');
  expect(state.drafts).toContain('원본 SECRET');
  expect(asked).toBe(0);
});

test('화면을 떠난 문서의 실패한 저장도 로그아웃 때 서버 초안으로 옮긴다', async ({ page }) => {
  const { user, note } = await blocked(page, ['**/api/v1/notes/*', '**/api/v1/drafts']);
  await page.evaluate(() => { location.hash = '홈'; });
  await expect(page.getByRole('heading', { name: '홈', level: 1 })).toBeVisible();
  await page.waitForTimeout(1500);
  await page.unroute('**/api/v1/notes/*');
  await page.unroute('**/api/v1/drafts');
  await logoutButton(page).click();
  await expect(loginEmail(page)).toBeVisible();
  expect(await localText(page)).toBe('');
  const state = await serverState(user, note.id);
  expect(`${state.body}\n${state.drafts}`).toContain('원본 SECRET');
});

test('서버에 남길 수 없으면 버리기 전에 확인한다', async ({ page }) => {
  const { user, note } = await blocked(page, ['**/api/v1/notes/*', '**/api/v1/drafts']);
  const messages: string[] = [];
  let accept = false;
  page.on('dialog', (d) => { messages.push(d.message()); void (accept ? d.accept() : d.dismiss()); });

  await logoutButton(page).click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toContain('삭제');
  await expect(editor(page)).toContainText('원본 SECRET');
  await expect(logoutButton(page)).toBeEnabled();
  expect(await localText(page)).toContain('SECRET');
  expect((await (await page.request.get(`${API}/me`)).json()).id).toBe(user.id);

  accept = true;
  await logoutButton(page).click();
  await expect(loginEmail(page)).toBeVisible();
  await page.waitForTimeout(2000);
  expect(messages).toHaveLength(2);
  expect(await localText(page)).toBe('');
  expect((await serverState(user, note.id)).body).toBe('원본');
});

test('로그아웃하면 보내지 않은 대화 초안도 지운다', async ({ page }) => {
  const user = await signup(page);
  await page.goto(`${BASE}/#홈`);
  await expect(logoutButton(page)).toBeVisible();
  await page.evaluate((id) => localStorage.setItem(`syna:social:drafts:${id}`, JSON.stringify({ c: 'DM-SECRET' })), user.id);
  await logoutButton(page).click();
  await expect(loginEmail(page)).toBeVisible();
  expect(await localText(page)).toBe('');
});

test('계정을 삭제하면 브라우저 사본을 지운다', async ({ page }) => {
  const { user } = await blocked(page, ['**/api/v1/notes/*']);
  await page.evaluate((id) => localStorage.setItem(`syna:social:drafts:${id}`, JSON.stringify({ c: 'DM-SECRET' })), user.id);
  page.on('dialog', (d) => void d.accept());
  await page.goto(`${BASE}/#설정`);
  await page.getByRole('tab', { name: /보안/ }).click();
  await page.getByRole('button', { name: '계정 삭제', exact: true }).first().click();
  await page.locator('#account-delete-password').fill(PASSWORD);
  await page.getByRole('region', { name: '계정 삭제 확인' }).locator('button[type=submit]').click();
  await expect(loginEmail(page)).toBeVisible();
  await page.waitForTimeout(1500);
  expect(await localText(page)).toBe('');
});

/** UI 로그아웃 없이 서버 세션만 끝난 상태(만료)를 만든다. */
async function expire(page: Page) {
  const res = await page.request.post(`${API}/logout`, { headers: H });
  expect(res.ok()).toBeTruthy();
  // 막아 둔 저장을 풀면 다음 자동 저장이 401을 받는다.
  await page.unroute('**/api/v1/notes/*');
  await typeAtEnd(page, '!');
  await expect(loginEmail(page)).toBeVisible();
}

test('세션이 만료되면 같은 사용자의 글은 남아 다시 로그인할 때 복원된다', async ({ page }) => {
  const { user, note } = await blocked(page, ['**/api/v1/notes/*']);
  await expire(page);
  expect(await localText(page)).toContain('SECRET');
  await login(page, user);
  await page.evaluate((id) => { location.hash = `문서/${id}`; }, note.id);
  await expect(editor(page)).toContainText('원본 SECRET');
});

test('다른 사용자가 로그인하면 앞 사용자의 사본은 지워진다', async ({ page, browser }) => {
  const { user, note } = await blocked(page, ['**/api/v1/notes/*']);
  await page.evaluate((id) => localStorage.setItem(`syna:social:drafts:${id}`, JSON.stringify({ c: 'DM-SECRET' })), user.id);
  const otherContext = await browser.newContext();
  const other = await signup(await otherContext.newPage());
  await otherContext.close();
  await expire(page);
  await login(page, other);
  await expect.poll(() => localText(page)).toBe('');
  await page.evaluate((id) => { location.hash = `문서/${id}`; }, note.id);
  await page.waitForTimeout(1500);
  await expect(page.getByText('SECRET')).toHaveCount(0);
  expect((await (await page.request.get(`${API}/drafts`)).text())).not.toContain('SECRET');
});

test('다른 탭에서 로그아웃한 뒤 남은 탭이 사본을 다시 만들지 않는다', async ({ page, context }) => {
  const user = await signup(page);
  const note = await create(page, '보관문서', '원본');
  const other = await context.newPage();
  await openNote(other, note.id, '원본');
  await failWrites(other, '**/api/v1/notes/*');
  await page.goto(`${BASE}/#홈`);
  await logoutButton(page).click();
  await expect(loginEmail(page)).toBeVisible();
  await typeAtEnd(other, ' SECRET');
  await other.waitForTimeout(3000);
  expect(await localText(other)).toBe('');
  await other.close();
  expect(await localText(page)).toBe('');
});
