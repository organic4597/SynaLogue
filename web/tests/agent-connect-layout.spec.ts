import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 에이전트 연결 팝업에서 실제로 보였던 배치 결함을 막는다.
const BASE = 'http://127.0.0.1:39743';
const headers = { 'X-SynaLogue': '1' };

async function openDialog(page: Page, width: number, theme: 'light' | 'dark' = 'light') {
  const id = randomUUID().replace(/-/g, '').slice(0, 10);
  const post = async (path: string, data: object) => {
    const res = await page.request.post(`${BASE}/api/v1/${path}`, { headers, data });
    expect(res.ok(), await res.text()).toBeTruthy();
    return res.json();
  };
  await post('signup', { username: `a${id}`, display_name: '팝업', email: `a${id}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' });
  const server = await post('servers', { name: '팝업 서버' });
  await post(`servers/${server.id}/agents`, { name: '팝업 봇', slug: 'popup_bot' });
  await page.request.patch(`${BASE}/api/v1/me/preferences`, { headers, data: { theme } });
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${BASE}/#에이전트`);
  await page.getByRole('button', { name: '에이전트 연결', exact: true }).click();
  return page.getByRole('dialog', { name: '에이전트 연결' });
}

test('1280px: 1단계 에이전트 선택 상자는 폭을 다 쓴다', async ({ page }) => {
  const dialog = await openDialog(page, 1280);
  const select = (await dialog.getByLabel('연결할 에이전트').boundingBox())!;
  const form = (await dialog.locator('form').boundingBox())!;
  expect(select.width).toBeGreaterThan(form.width - 2);
});

test('360px: 펼친 명령은 잘리지 않고 도움말 항목은 떨어져 있다', async ({ page }) => {
  const dialog = await openDialog(page, 360);
  await dialog.getByRole('button', { name: '다음' }).click();
  await dialog.getByRole('button', { name: '연결 코드 발급' }).click();
  const command = dialog.getByLabel('연결 명령', { exact: true });
  await dialog.getByText('명령 전체 보기').click();
  await expect(command).toContainText('--skill-sha256');
  expect(await command.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);

  await dialog.getByText('MCP 주소와 내려받기').click();
  const url = (await dialog.locator('.agent-help .agent-code-row').boundingBox())!;
  const download = (await dialog.getByRole('link', { name: '연결 도구 내려받기' }).boundingBox())!;
  expect(download.y - (url.y + url.height)).toBeGreaterThanOrEqual(6);
});

test('어두운 테마: 선택한 연결 방법의 라디오는 본문 글자색으로 보인다', async ({ page }) => {
  const dialog = await openDialog(page, 1280, 'dark');
  await dialog.getByRole('button', { name: '다음' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const [accent, ink] = await dialog.getByRole('radio', { name: /연결 명령/ }).evaluate((e) => [
    getComputedStyle(e).accentColor,
    getComputedStyle(e).color === '' ? '' : getComputedStyle(e.closest('label')!.querySelector('strong')!).color,
  ]);
  expect(accent).toBe(ink);
});
