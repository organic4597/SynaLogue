import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 사이드바 `작업 공간` 목록 접기/펼치기.
const BASE = 'http://127.0.0.1:39743';

async function signup(page: Page) {
  const username = `w${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await page.request.post(`${BASE}/api/v1/signup`, {
    headers: { 'X-SynaLogue': '1' },
    data: { username, display_name: '접기', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

test('작업 공간 제목으로 목록을 접고 펼치며 새로고침해도 유지한다', async ({ page }) => {
  await signup(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서`);
  const nav = page.getByRole('navigation', { name: '작업 공간' });
  const toggle = nav.getByRole('button', { name: /^작업 공간/ });
  const search = nav.getByRole('link', { name: '검색', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(search).toBeVisible();
  // 펼친 상태에서는 현재 위치를 제목에 중복 표시하지 않는다.
  await expect(toggle).toHaveText('작업 공간');

  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(search).toBeHidden();
  await expect(nav.getByRole('button', { name: '소통', exact: true })).toBeHidden();
  await expect(toggle).toContainText('문서');
  await expect(nav.getByRole('link', { name: '설정', exact: true })).toBeVisible();

  await page.reload();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(search).toBeHidden();
  await page.goto(`${BASE}/#검색`);
  await expect(toggle).toContainText('검색');
  await page.goto(`${BASE}/#홈`);
  await expect(toggle).toHaveText('작업 공간');

  // 사이드바 전체를 접었다 펼쳐도 상태는 그대로다.
  await page.getByRole('button', { name: '사이드바 접기' }).click();
  await page.getByRole('button', { name: '사이드바 펼치기' }).click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(search).toBeVisible();
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('360px: 접은 상태가 모바일 드로어에 영향을 주지 않는다', async ({ page }) => {
  await signup(page);
  await page.addInitScript(() => localStorage.setItem('syna:sidebar:workspace-open', '0'));
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${BASE}/#문서`);
  await page.locator('.mobile-menu-btn').click();
  const drawer = page.getByRole('dialog', { name: '전체 메뉴' });
  await expect(drawer.getByRole('link', { name: '검색', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
