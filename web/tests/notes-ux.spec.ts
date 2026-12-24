import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 빈 제목 안내와 휴지통 이동 직후의 실행 취소.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function call(page: Page, method: 'get' | 'post', path: string, data?: object) {
  const res = await page.request[method](`${API}/${path}`, { headers: H, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function open(page: Page, width = 1280) {
  const username = `t${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  await call(page, 'post', 'signup', {
    username, display_name: '제목', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only',
  });
  const note = await call(page, 'post', 'notes', { title: '원래 제목', body: 'BASE', approval_required: false });
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await expect(page.getByRole('textbox', { name: '마크다운 본문' })).toContainText('BASE');
  return note.id as string;
}

for (const width of [1280, 360]) {
  test(`제목을 비우면 이유를 알리고 이전 제목을 제안한다 (${width}px)`, async ({ page }) => {
    const id = await open(page, width);
    const title = page.getByRole('textbox', { name: '문서 제목' });
    await expect(title).not.toHaveAttribute('aria-invalid', 'true');
    await title.fill('   ');
    await expect(title).toHaveAttribute('aria-invalid', 'true');
    await expect(title).toHaveAccessibleDescription(/제목이 비어 있습니다.*원래 제목/);
    await page.getByRole('textbox', { name: '마크다운 본문' }).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' MORE');
    await expect.poll(async () => (await call(page, 'get', `notes/${id}`)).body, { timeout: 15000 }).toContain('MORE');
    expect((await call(page, 'get', `notes/${id}`)).title).toBe('원래 제목');
    await page.screenshot({ path: `/tmp/leftovers-title-${width}.png` });
    await page.getByRole('button', { name: '이전 제목 되돌리기' }).click();
    await expect(title).toHaveValue('원래 제목');
    await expect(title).not.toHaveAttribute('aria-invalid', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });

  test(`문서 화면에서 휴지통으로 옮긴 직후 실행 취소한다 (${width}px)`, async ({ page }) => {
    const id = await open(page, width);
    await page.locator('.document-options > summary').click();
    await page.getByRole('button', { name: '휴지통으로 이동' }).click();
    const toast = page.getByRole('status').filter({ hasText: '휴지통으로 이동했습니다' });
    await expect(toast).toBeVisible();
    await page.screenshot({ path: `/tmp/leftovers-trash-${width}.png` });
    await toast.getByRole('button', { name: '실행 취소' }).click();
    await expect.poll(async () => (await call(page, 'get', `notes/${id}`)).trashed).toBe(false);
    await expect(page.getByRole('textbox', { name: '문서 제목' })).toHaveValue('원래 제목');
  });
}

test('정리 화면에서 휴지통으로 옮긴 직후 실행 취소한다', async ({ page }) => {
  const id = await open(page);
  await page.goto(`${BASE}/#정리`);
  await page.locator('.cat-tree-panel').getByText('원래 제목', { exact: true }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '휴지통으로 이동' }).click();
  await page.getByRole('button', { name: '실행 취소' }).click();
  await expect.poll(async () => (await call(page, 'get', `notes/${id}`)).trashed).toBe(false);
});
