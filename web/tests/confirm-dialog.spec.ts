import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 브라우저 기본 confirm 대신 쓰는 앱 확인 창.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function call(page: Page, method: 'get' | 'post', path: string, data?: object) {
  const res = await page.request[method](`${API}/${path}`, { headers: H, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

for (const width of [1280, 360]) {
  test(`그룹 나가기는 앱 확인 창으로 묻는다 (${width}px)`, async ({ page }) => {
    let native = 0;
    page.on('dialog', (d) => { native += 1; void d.dismiss(); });
    const username = `c${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    await call(page, 'post', 'signup', {
      username, display_name: '확인', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only',
    });
    const friendPage = await (await page.context().browser()!.newContext()).newPage();
    const friendName = `f${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const friend = await call(friendPage, 'post', 'signup', {
      username: friendName, display_name: '친구', email: `${friendName}@example.test`, password: 'test-pass-long-password', invite: 'dev-only',
    });
    const sent = await call(page, 'post', 'social/requests', { user_id: friend.id });
    await call(friendPage, 'post', `social/requests/${sent.request.id}/accept`, {});
    const group = (await call(page, 'post', 'social/conversations/group', { title: '확인 그룹', member_ids: [friend.id] })).conversation;
    await page.setViewportSize({ width, height: 740 });
    await page.goto(`${BASE}/#대화/${group.id}`);
    const leave = page.getByRole('button', { name: '나가기', exact: true });
    const dialog = page.getByRole('alertdialog', { name: '그룹 대화에서 나가기' });
    const status = async () => (await call(page, 'get', 'social/conversations')).conversations[0].my_status;

    await leave.click();
    await expect(dialog).toContainText('확인 그룹');
    await expect(dialog).toContainText('새 초대가 필요합니다');
    await expect(dialog.getByRole('button', { name: '취소' })).toBeFocused();
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `/tmp/leftovers-confirm-${width}.png` });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(leave).toBeFocused();

    await leave.click();
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);
    expect(await status()).toBe('active');

    await leave.click();
    await dialog.getByRole('button', { name: '나가기', exact: true }).click();
    await expect.poll(status).toBe('left');
    expect(native).toBe(0);
  });
}
