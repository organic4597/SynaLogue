import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 실제로 깨졌던 배치를 다시 깨뜨리지 않기 위한 검사.
const BASE = 'http://127.0.0.1:39743';

async function signup(page: Page, width: number, height: number) {
  const username = `l${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await page.request.post(`${BASE}/api/v1/signup`, {
    headers: { 'X-SynaLogue': '1' },
    data: { username, display_name: '남궁하늘빛초롱 개발총괄책임자', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.setViewportSize({ width, height });
}

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const width of [360, 1280]) {
  test(`${width}px: 긴 문서 제목은 잘리지 않고 줄바꿈된다`, async ({ page }) => {
    await signup(page, width, 800);
    await page.goto(`${BASE}/#문서`);
    await page.getByRole('button', { name: '새 문서' }).first().click();
    const title = page.getByRole('textbox', { name: '문서 제목' });
    await title.fill('2027년 상반기 제품 로드맵과 분기별 운영 계획 및 위험 요소 점검 회의록 '.repeat(2).trim());
    await expect.poll(() => title.evaluate((e) => [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight].every((d) => d <= 1))).toBe(true);
    expect((await title.boundingBox())!.height).toBeGreaterThan(60);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
}

test('문서 탐색기 제목과 새로고침은 한 줄이다', async ({ page }) => {
  await signup(page, 1280, 800);
  await page.goto(`${BASE}/#문서`);
  const heading = (await page.locator('.tray-heading > strong').boundingBox())!;
  const refresh = (await page.getByRole('button', { name: '문서 목록 새로고침' }).boundingBox())!;
  expect(refresh.y).toBeLessThan(heading.y + heading.height);
});

test('360px: 설정 탭은 한 줄이고 검색 필터는 안쪽에서 잘리지 않는다', async ({ page }) => {
  await signup(page, 360, 740);
  await page.goto(`${BASE}/#설정`);
  await expect(page.locator('.user-settings-tabs > *').first()).toBeVisible();
  const tops = await page.locator('.user-settings-tabs > *').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  await page.goto(`${BASE}/#검색`);
  const filters = page.getByRole('complementary', { name: '검색 필터' });
  await expect(filters).toBeVisible();
  expect(await filters.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

test('외부 에이전트 승인 화면은 홈이 아니라 승인 화면으로 표시된다', async ({ page }) => {
  await signup(page, 1280, 800);
  await page.goto(`${BASE}/oauth/authorize?client_id=x&redirect_uri=${encodeURIComponent('http://127.0.0.1:43999/callback')}&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`);
  await expect(page.getByRole('heading', { level: 1, name: '에이전트 승인' })).toBeVisible();
});
