import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 850 }, hasTouch: true });

test('새 문서 제목부터 블록 삽입, 선택 서식, 미리보기까지', async ({ page }) => {
  await page.goto('http://127.0.0.1:39743');
  await page.getByRole('button', { name: '초대 코드로 가입' }).click();
  for (const [name, value] of Object.entries({
    invite: 'dev-only',
    username: 'writingflow',
    display_name: '작성자',
    email: 'writingflow@example.test',
    password: 'writing-test-password',
  }))
    await page.locator(`input[name=${name}]`).fill(value);
  await page.getByRole('button', { name: '가입하기' }).click();
  await page.getByRole('link', { name: '첫 문서 작성하기' }).click();
  await page.getByRole('button', { name: '새 문서', exact: true }).first().click();
  const title = page.getByRole('textbox', { name: '문서 제목', exact: true });
  const body = page.getByRole('textbox', { name: '마크다운 본문' });
  const preview = page.locator('.md-preview');
  await expect(title).toBeFocused();
  await expect(preview).toHaveCount(0);
  await expect(page.locator('.cm-gutters')).toHaveCount(0);
  await page.keyboard.insertText('회의 기록');
  await expect(title).toHaveValue('회의 기록');
  await title.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(title).toBeFocused();
  await title.press('Enter');
  await expect(body).toBeFocused();
  await page.keyboard.type('/');
  const menu = page.getByRole('listbox', { name: '슬래시 블록 삽입 메뉴' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('option', { selected: true })).toContainText('제목 2');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('결정 사항');
  await expect(body.locator('.md-h2').first()).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('/list');
  await menu.getByRole('option', { name: /글머리/ }).click();
  await page.keyboard.insertText('첫 화면에서 오늘 할 일을 먼저 보여주기');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('이번 주에 모바일 화면 검토');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.getByRole('group', { name: '선택 서식' }).getByRole('button', { name: '굵게' }).click();
  await expect(body.locator('.cm-line')).toHaveText([
    '결정 사항',
    '- 첫 화면에서 오늘 할 일을 먼저 보여주기',
    '- 이번 주에 모바일 화면 **검토**',
  ]);
  await page.keyboard.press('Control+b');
  await expect(body.locator('.cm-line').last()).toHaveText('- 이번 주에 모바일 화면 검토');
  await page.keyboard.press('Control+i');
  await expect(body.locator('.md-em').first()).toBeVisible();
  await expect(page.getByRole('group', { name: '선택 서식' })).toBeInViewport();
  await page.screenshot({ path: 'test-results/writing-1280.png' });
  await page.getByRole('group', { name: '보기 모드' }).getByText('분할').click();
  await expect(preview.locator('li em')).toHaveText('검토');
  await page.getByRole('group', { name: '보기 모드' }).getByText('미리보기').click();
  await expect(body).toHaveCount(0);
  await expect(preview.locator('h2').last()).toHaveText('결정 사항');
  await page.setViewportSize({ width: 390, height: 850 });
  await page.getByRole('group', { name: '보기 모드' }).getByText('편집').tap();
  await body.tap();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\n\n다음 회의에서 검토 결과를 공유합니다.\n/');
  await expect(menu.getByRole('option').first()).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: 'test-results/writing-390.png' });
  await menu.getByRole('option', { name: /제목 1/ }).tap();
  await expect(menu).toHaveCount(0);
  await expect(body.locator('.cm-line').last()).toHaveText('# ');
  await page.keyboard.insertText('다음 단계');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/todo');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('회의록 공유');
  await page.keyboard.press('Enter');
  const check = body.getByRole('checkbox').first();
  await check.tap();
  await expect(check).toBeChecked();
  await page.getByRole('group', { name: '보기 모드' }).getByText('미리보기').tap();
  await expect(preview.getByRole('checkbox').first()).toBeChecked();
});
