import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// `소통` 드롭다운(대화/친구)과 친구 설정 안의 차단 관리.
const BASE = 'http://127.0.0.1:39743';

async function signup(page: Page) {
  const username = `n${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await page.request.post(`${BASE}/api/v1/signup`, {
    headers: { 'X-SynaLogue': '1' },
    data: { username, display_name: '소통', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

const tab = (page: Page, name: RegExp) => page.getByRole('tab', { name });

test('소통 메뉴를 펼쳐 친구·대화로 이동하고 새로고침해도 유지한다', async ({ page }) => {
  await signup(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#홈`);
  const nav = page.getByRole('navigation', { name: '작업 공간' });
  const toggle = nav.getByRole('button', { name: '소통', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await nav.getByRole('link', { name: '친구', exact: true }).click();
  await expect(page).toHaveURL(/#%EC%86%8C%ED%86%B5\/%EC%B9%9C%EA%B5%AC$|#소통\/친구$/);
  await expect(tab(page, /^친구 \(/)).toHaveAttribute('aria-selected', 'true');
  await expect(nav.getByRole('link', { name: '친구', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.reload();
  await expect(tab(page, /^친구 \(/)).toHaveAttribute('aria-selected', 'true');
  await nav.getByRole('link', { name: '대화', exact: true }).click();
  await expect(tab(page, /^대화 \(/)).toHaveAttribute('aria-selected', 'true');
  // 탭 버튼도 주소를 함께 바꾼다.
  await tab(page, /^친구 \(/).click();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toBe('#소통/친구');
  await tab(page, /^대화 \(/).click();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toBe('#소통/대화');
});

test('예전 #대화 주소와 시작 화면 설정은 소통으로 열린다', async ({ page }) => {
  await signup(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#대화`);
  await expect(tab(page, /^대화 \(/)).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('link', { name: '개인 대화' })).toHaveAttribute('aria-current', 'page');
  await page.request.patch(`${BASE}/api/v1/me/preferences`, { headers: { 'X-SynaLogue': '1' }, data: { start_page: '대화' } });
  await page.goto(`${BASE}/`);
  await expect(tab(page, /^대화 \(/)).toHaveAttribute('aria-selected', 'true');
});

test('차단 탭은 없고 친구 설정의 차단 관리에서 차단한다', async ({ page, browser }) => {
  await signup(page);
  const other = await (await browser.newContext()).newPage();
  await signup(other);
  const otherName = (await (await other.request.get(`${BASE}/api/v1/me`)).json()).username as string;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#소통/친구`);
  await expect(tab(page, /차단/)).toHaveCount(0);
  const settings = page.getByRole('region', { name: '친구 설정' });
  await settings.getByText('차단 관리 (0)').click();
  await settings.getByRole('textbox', { name: '차단할 사용자 아이디' }).fill(otherName);
  await settings.getByRole('button', { name: '차단하기' }).click();
  await expect(settings.getByText('차단 관리 (1)')).toBeVisible();
  await settings.getByRole('button', { name: '차단 해제' }).click();
  await expect(settings.getByText('차단 관리 (0)')).toBeVisible();
  await other.context().close();
});

test('360px: 하단 소통 탭과 드로어의 친구·대화 링크', async ({ page }) => {
  await signup(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${BASE}/#홈`);
  await page.getByRole('navigation', { name: '모바일 탐색' }).getByRole('link', { name: '소통' }).click();
  await expect(page.locator(".social-workspace")).toBeVisible();
  await page.locator('.mobile-menu-btn').click();
  const drawer = page.getByRole('dialog', { name: '전체 메뉴' });
  const friends = drawer.getByRole('link', { name: '친구', exact: true });
  expect((await friends.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await friends.click();
  await expect(drawer).toHaveCount(0);
  await page.getByText('차단 관리 (0)').click();
  await expect(page.getByRole('textbox', { name: '차단할 사용자 아이디' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: '/tmp/leftovers-social-360.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: '/tmp/leftovers-social-1280.png' });
});
