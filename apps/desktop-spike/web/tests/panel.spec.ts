import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/?mock=1');
  await page.getByRole('button', { name: '시험', exact: true }).waitFor();
});

test('panel shows app info and resolves conflicts with recovery', async ({ page }) => {
  const toggle = page.getByRole('button', { name: '시험', exact: true });
  await toggle.click();
  const panel = page.getByRole('dialog', { name: '시험 패널' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('mock', { exact: true })).toBeVisible();
  await expect(panel.getByText('/mock/synalogue.db')).toBeVisible();

  await panel.getByRole('button', { name: '충돌 만들기' }).click();
  await expect(panel.getByText('이 PC의 내용')).toBeVisible();
  await expect(panel.getByText('서버의 내용')).toBeVisible();
  await expect(panel.getByText('이 PC에서 고친 내용')).toBeVisible();
  await expect(panel.getByText('서버에서 고친 내용')).toBeVisible();

  await panel.getByRole('button', { name: '이 PC 내용 사용' }).click();
  await expect(panel.getByText('충돌 없음')).toBeVisible();
  await expect(panel.getByText('충돌 시험 (서버)')).toBeVisible();
  await expect(panel.getByText('서버에서 고친 내용')).toBeVisible();

  await panel.getByRole('button', { name: '충돌 만들기' }).click();
  await panel.getByRole('button', { name: '서버 내용 사용' }).click();
  await expect(panel.getByText('충돌 시험 (이 PC)')).toBeVisible();
  await expect(panel.getByText('이 PC에서 고친 내용')).toBeVisible();

  await panel.getByRole('button', { name: '충돌 만들기' }).click();
  await panel.getByRole('button', { name: '둘 다 보관' }).click();
  await expect(panel.getByText('충돌 없음')).toBeVisible();
  await expect(panel.locator('.recovery')).toHaveCount(2);
});

test('panel opens from keyboard and closes with Esc', async ({ page }) => {
  const toggle = page.getByRole('button', { name: '시험', exact: true });
  await toggle.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('dialog', { name: '시험 패널' });
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
});

test('panel has the 100MB file test button', async ({ page }) => {
  await page.getByRole('button', { name: '시험', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '100MB 파일 시험' }),
  ).toBeVisible();
});
