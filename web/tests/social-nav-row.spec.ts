import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 작업 공간의 `소통`: 행 전체가 하위 메뉴(대화·친구) 버튼이고, 하위 항목은 계층이 보인다.
const BASE = 'http://127.0.0.1:39743';

async function signup(page: Page) {
  const username = `s${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await page.request.post(`${BASE}/api/v1/signup`, {
    headers: { 'X-SynaLogue': '1' },
    data: { username, display_name: '행', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

const hash = (page: Page) => decodeURIComponent(new URL(page.url()).hash);

test('소통 행 전체를 눌러 대화를 열고 하위 메뉴를 접고 펼친다', async ({ page }) => {
  await signup(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서`);
  const nav = page.getByRole('navigation', { name: '작업 공간' });
  const social = nav.getByRole('button', { name: '소통', exact: true });
  const talk = nav.getByRole('link', { name: '대화', exact: true });
  await expect(nav.getByRole('button', { name: '소통 하위 메뉴' })).toHaveCount(0);
  await expect(social).toHaveAttribute('aria-expanded', 'false');

  await social.click();
  await expect(social).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => hash(page)).toBe('#소통/대화');
  await expect(page.locator('.social-workspace')).toBeVisible();
  await expect(talk).toHaveAttribute('aria-current', 'page');

  // 접으면 현재 위치 표시는 소통 행이 넘겨받는다.
  await social.focus();
  await page.keyboard.press('Enter');
  await expect(social).toHaveAttribute('aria-expanded', 'false');
  await expect(talk).toBeHidden();
  await expect(social).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Space');
  await expect(social).toHaveAttribute('aria-expanded', 'true');

  // 다른 화면에서 누르면 접지 않고 대화를 연다.
  await page.goto(`${BASE}/#문서`);
  await social.click();
  await expect(social).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => hash(page)).toBe('#소통/대화');
});

test('하위 항목은 들여쓰기와 세로선으로 구분되고 옆 항목의 배치는 그대로다', async ({ page }) => {
  await signup(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#소통/대화`);
  const nav = page.getByRole('navigation', { name: '작업 공간' });
  const social = nav.getByRole('button', { name: '소통', exact: true });
  const box = async (name: string) => (await nav.getByRole('link', { name, exact: true }).boundingBox())!;
  for (const width of [240, 190]) {
    await page.evaluate((w) => localStorage.setItem('syna:sidebar:width', String(w)), width);
    await page.reload();
    const parent = (await social.boundingBox())!;
    const search = await box('검색');
    const agent = await box('에이전트');
    expect(Math.abs(parent.y - search.y)).toBeLessThan(0.5);
    expect(Math.abs(parent.height - search.height)).toBeLessThan(0.5);
    expect(Math.abs(parent.x - agent.x)).toBeLessThan(0.5);
    for (const name of ['대화', '친구']) {
      const child = await box(name);
      expect(child.x).toBeGreaterThanOrEqual(parent.x + 8);
      expect(child.x + child.width).toBeLessThanOrEqual(parent.x + parent.width + 0.5);
      expect(child.y).toBeGreaterThanOrEqual(parent.y + parent.height);
      const overflow = await nav.getByRole('link', { name, exact: true }).evaluate((e) => e.scrollWidth - e.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    }
    expect(await nav.locator('#social-subnav').evaluate((e) => parseFloat(getComputedStyle(e).borderLeftWidth))).toBeGreaterThan(0);
  }
});

for (const [label, width, height] of [['접힌 사이드바', 1280, 800], ['360px', 360, 740]] as const) {
  test(`${label}: 소통을 열면 대화 목록이 화면에 있다`, async ({ page }) => {
    await signup(page);
    await page.setViewportSize({ width, height });
    await page.goto(`${BASE}/#홈`);
    if (width > 740) {
      await page.getByRole('button', { name: '사이드바 접기' }).click();
      await page.getByRole('link', { name: '개인 대화' }).click();
    } else {
      await page.getByRole('navigation', { name: '모바일 탐색' }).getByRole('link', { name: '소통' }).click();
    }
    await expect(page.locator('.social-workspace')).toBeVisible();
    await expect(page.getByRole('tablist', { name: '소셜 메뉴' })).toBeVisible();
  });
}
