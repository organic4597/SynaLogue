import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };

async function post(ctx: APIRequestContext, path: string, data: object, extraHeaders: Record<string, string> = {}) {
  const res = await ctx.post(`${API}/${path}`, {
    headers: { ...HEADERS, ...extraHeaders },
    data,
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

test('서버 DB 동기화 사용자 설정(프로필·테마·밀도·기본채널) 및 활성 세션 원격 로그아웃 E2E', async ({
  page,
  browser,
}) => {
  const username = `uset${randomUUID().slice(0, 8)}`;
  const email = `${username}@example.test`;
  const password = 'test-pass-long-password';

  await post(page.request, 'signup', {
    username,
    display_name: '초기 이름',
    email,
    password,
    invite: 'dev-only',
  });

  // 1. Open dedicated #설정 page and update profile + appearance preferences
  await page.goto(`${BASE}/#설정`);
  await expect(page.getByRole('heading', { name: '사용자 설정' })).toBeVisible();

  await page.getByLabel('표시 이름').fill('시나로그 아키텍트');
  await page.getByLabel(/자기소개/).fill('분산 서버와 에이전트 협업 워크플로를 설계합니다.');
  await page.getByRole('button', { name: '에메랄드' }).click();
  await page.getByRole('button', { name: '프로필 저장' }).click();
  await expect(page.getByRole('status')).toContainText('저장했습니다');

  await page.getByRole('tab', { name: /화면/ }).click();
  await page.getByLabel('테마 모드').selectOption('dark');
  await page.getByLabel('화면 밀도').selectOption('compact');
  await page.getByRole('button', { name: '환경설정 저장' }).click();
  await expect(page.getByRole('status')).toContainText('서버에 저장했습니다');

  // 2. Verify settings follow the user account on a BRAND-NEW browser context (zero localStorage!)
  const secondCtx = await browser.newContext();
  const secondPage = await secondCtx.newPage();
  try {
    await post(
      secondCtx.request,
      'login',
      { email, password },
      { 'X-SynaLogue-Client': 'SynaLogue Desktop (Windows)' },
    );

    await secondPage.goto(`${BASE}/#설정`);
    await expect(secondPage.getByLabel('표시 이름')).toHaveValue('시나로그 아키텍트');
    await expect(secondPage.getByLabel(/자기소개/)).toHaveValue(
      '분산 서버와 에이전트 협업 워크플로를 설계합니다.',
    );
    expect(await secondPage.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    expect(await secondPage.evaluate(() => document.documentElement.dataset.density)).toBe('compact');

    // 3. First browser sees the second session ("SynaLogue Desktop (Windows)") and remotely revokes it!
    await page.reload();
    await page.getByRole('tab', { name: /보안 · 활성 세션/ }).click();
    await expect(page.getByText('SynaLogue Desktop (Windows)')).toBeVisible();

    const revokeBtn = page
      .locator('.handoff-row', { hasText: 'SynaLogue Desktop (Windows)' })
      .getByRole('button', { name: '로그아웃' });
    await revokeBtn.click();
    await expect(page.getByRole('status')).toContainText('원격 로그아웃했습니다');

    // Second session must now receive 401
    const secondMe = await secondCtx.request.get(`${API}/me`, { headers: HEADERS });
    expect(secondMe.status()).toBe(401);

    // First session remains valid
    const firstMe = await page.request.get(`${API}/me`, { headers: HEADERS });
    expect(firstMe.ok()).toBe(true);
  } finally {
    await secondCtx.close();
  }
});
