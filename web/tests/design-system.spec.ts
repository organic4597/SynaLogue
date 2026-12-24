import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

function tag(): string {
  return `s${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

async function signup(ctx: APIRequestContext, username: string, displayName: string) {
  const res = await ctx.post(`${API}/signup`, {
    headers: HEADERS,
    data: {
      username,
      display_name: displayName,
      email: `${username}@example.test`,
      password: PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string };
}

async function loginPage(page: Page, username: string) {
  const res = await page.request.post(`${API}/login`, {
    headers: HEADERS,
    data: { email: `${username}@example.test`, password: PASSWORD },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

async function createNote(page: Page, title: string, body: string) {
  const res = await page.request.post(`${API}/notes`, {
    headers: HEADERS,
    data: { title, body, approval_required: false },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; version: number };
}

function contrastRatio(rgbA: string, rgbB: string): number {
  const parse = (value: string) => {
    const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!match) throw new Error(`cannot parse ${value}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const lum = (rgb: number[]) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(parse(rgbA)), lum(parse(rgbB))].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

test('다크 모드 알림 배지는 WCAG AA 대비를 충족한다', async ({ page }) => {
  const browserUser = await request.newContext({ baseURL: BASE, extraHTTPHeaders: HEADERS });
  const sender = await request.newContext({ baseURL: BASE, extraHTTPHeaders: HEADERS });
  const browserName = tag();
  const senderName = tag();
  const browserAccount = await signup(browserUser, browserName, '배지브라우저');
  await signup(sender, senderName, '배지발신자');
  const sent = await sender.post(`${API}/social/requests`, { data: { user_id: browserAccount.id } });
  expect(sent.ok(), await sent.text()).toBeTruthy();
  await loginPage(page, browserName);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#홈`);
  await expect(page.locator('.topbar-bell-badge')).toBeVisible();
  await page.locator('.topbar-theme-btn').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const colors = await page.locator('.topbar-bell-badge').evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, color: style.color };
  });
  expect(contrastRatio(colors.background, colors.color)).toBeGreaterThanOrEqual(4.5);
  await browserUser.dispose();
  await sender.dispose();
});

test('모바일 주요 컨트롤은 44px 터치 타깃과 테마 전환 경로를 제공한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '모바일터치 테스터');
  const note = await createNote(page, '모바일 터치 문서', '본문');
  const moved = await page.request.post(`${API}/catalog/notes/${note.id}/move`, {
    headers: HEADERS,
    data: { vault_path: `QA/모바일/모바일 터치 문서.md` },
  });
  expect(moved.ok(), await moved.text()).toBeTruthy();
  await loginPage(page, username);
  await page.setViewportSize({ width: 390, height: 844 });

  const assertMin = async (locator: ReturnType<Page['locator']>, min = 44) => {
    if ((await locator.count()) === 0) return;
    const box = await locator.first().boundingBox();
    expect(box?.height ?? 0, await locator.first().evaluate((el) => el.outerHTML.slice(0, 160))).toBeGreaterThanOrEqual(min);
  };

  await page.goto(`${BASE}/#홈`);
  await assertMin(page.locator('.mobile-menu-btn'));
  const menu = page.getByRole('button', { name: '메뉴 열기' });
  await menu.click();
  const dialog = page.getByRole('dialog', { name: '전체 메뉴' });
  await expect(dialog).toBeVisible();
  const close = dialog.getByRole('button', { name: '메뉴 닫기' });
  const closeBox = await close.boundingBox();
  expect(closeBox?.width ?? 0).toBeGreaterThanOrEqual(44);
  expect(closeBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  const themeToggle = dialog.getByRole('button', { name: /라이트 모드|다크 모드/ });
  await expect(themeToggle).toBeVisible();
  const beforeTheme = await page.locator('html').getAttribute('data-theme');
  await themeToggle.click();
  await expect
    .poll(() => page.locator('html').getAttribute('data-theme'))
    .not.toBe(beforeTheme);
  await close.click();

  await page.goto(`${BASE}/#문서/${note.id}`);
  await assertMin(page.locator('.vault-breadcrumb-btn'));
  await assertMin(page.locator('.document-options > summary'));
  await assertMin(page.locator('.document-heading button').first());

  await page.goto(`${BASE}/#정리`);
  await page.getByRole('searchbox', { name: '문서 및 폴더 검색' }).fill('모바일 터치 문서');
  await assertMin(page.locator('.cat-toolbar-btn'));
  await assertMin(page.locator('.cat-tree-row.is-file .cat-row-quick-btn'));

  await page.goto(`${BASE}/#검색`);
  await assertMin(page.getByRole('button', { name: '검색', exact: true }));
  await page.getByRole('searchbox', { name: '검색어 입력' }).fill('모바일 터치 문서');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await expect(page.getByRole('link', { name: /문서 열기/ }).first()).toBeVisible();
  await assertMin(page.getByRole('link', { name: /문서 열기/ }).first());

  const sender = await request.newContext({ baseURL: BASE, extraHTTPHeaders: HEADERS });
  const senderName = tag();
  const senderAccount = await signup(sender, senderName, '알림발신자');
  const meBefore = await page.request.get(`${API}/me`);
  const meData = (await meBefore.json()) as { id: string };
  const sent = await sender.post(`${API}/social/requests`, { data: { user_id: meData.id } });
  expect(sent.ok(), await sent.text()).toBeTruthy();
  await page.goto(`${BASE}/#알림함`);
  const feed = page.getByRole('feed', { name: '알림 목록' });
  await expect(feed).toBeVisible();
  await assertMin(feed.getByRole('button', { name: '읽음 표시' }).first());
  await assertMin(feed.getByRole('link', { name: /대화로 이동/ }).first());
  await sender.dispose();
});
