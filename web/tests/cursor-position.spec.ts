import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 850 }, deviceScaleFactor: 1.25 });

const content = `# 제목

일반 문단입니다.

> [!note] 콜아웃
> 콜아웃 내용

- 목록 하나
- 목록 둘

\`\`\`js
const a = 1;
const b = 2;
\`\`\`

| 열1 | 열2 |
| --- | --- |
| 값1 | 값2 |

마지막 문단`;

async function createNote(page: Page) {
  const suffix = Date.now();
  await page.goto('http://127.0.0.1:39743');
  await page.getByRole('button', { name: '초대 코드로 가입' }).click();
  for (const [name, value] of Object.entries({
    invite: 'dev-only',
    username: `cursor${suffix}`,
    display_name: '커서',
    email: `cursor${suffix}@example.test`,
    password: 'cursor-test-password',
  })) {
    await page.locator(`input[name=${name}]`).fill(value);
  }
  await page.getByRole('button', { name: '가입하기' }).click();
  await page.getByRole('link', { name: '첫 문서 작성하기' }).click();
  await page.getByRole('button', { name: '새 문서', exact: true }).first().click();
  const body = page.getByRole('textbox', { name: '마크다운 본문' });
  await body.click();
  await page.keyboard.insertText(content);
  await expect(page.locator('.cm-live-block')).toHaveCount(3);
}

test('live block heights stay aligned with CodeMirror coordinates', async ({ page }) => {
  await createNote(page);

  const rows = await page.evaluate(() => {
    const content = document.querySelector('.cm-content') as any;
    const view = content.cmTile.root.view;
    const lineRects = new Map<number, DOMRect>();
    for (const el of Array.from(document.querySelectorAll('.cm-line'))) {
      const pos = view.posAtDOM(el, 0);
      const line = view.state.doc.lineAt(pos);
      if (line.from === pos) lineRects.set(line.number, el.getBoundingClientRect());
    }
    const targets = [2, 3, 4, 7, 8, 9, 10, 15, 19, 20];
    return targets.map((n) => {
      const line = view.state.doc.line(n);
      const coords = view.coordsAtPos(line.from);
      const rect = lineRects.get(n);
      const pos = view.posAtCoords(
        { x: Math.round(coords.left + 10), y: Math.round((coords.top + coords.bottom) / 2) },
        false,
      );
      return {
        n,
        coords,
        rect: rect?.toJSON() ?? null,
        posLine: pos == null ? null : view.state.doc.lineAt(pos).number,
      };
    });
  });

  for (const row of rows) {
    expect(row.rect, `line ${row.n} should have a rendered line box`).not.toBeNull();
    expect(row.posLine, `line ${row.n} should resolve from its own coordinates`).toBe(row.n);
    expect(row.coords.top, `line ${row.n} top`).toBeGreaterThanOrEqual(row.rect!.top - 1);
    expect(row.coords.bottom, `line ${row.n} bottom`).toBeLessThanOrEqual(row.rect!.bottom + 1);
  }
});

test('empty lines next to live blocks accept an exact click', async ({ page }) => {
  await createNote(page);

  for (const targetLine of [7, 15, 19]) {
    const target = await page.evaluate((n) => {
      const content = document.querySelector('.cm-content') as any;
      const view = content.cmTile.root.view;
      const line = view.state.doc.line(n);
      const coords = view.coordsAtPos(line.from);
      return { n, text: line.text, coords };
    }, targetLine);
    expect(target.text).toBe('');
    const x = Math.round(target.coords.left + 10);
    const y = Math.round((target.coords.top + target.coords.bottom) / 2);
    await page.mouse.click(x, y);
    await page.waitForTimeout(60);
    const caret = await page.evaluate(() => {
      const content = document.querySelector('.cm-content') as any;
      const view = content.cmTile.root.view;
      const head = view.state.selection.main.head;
      const el = document.querySelector('.cm-cursor') as HTMLElement | null;
      return {
        line: view.state.doc.lineAt(head).number,
        rect: el?.getBoundingClientRect().toJSON() ?? null,
      };
    });
    expect(caret.line).toBe(targetLine);
    expect(caret.rect).not.toBeNull();
    expect(y).toBeGreaterThanOrEqual(caret.rect!.top - 1);
    expect(y).toBeLessThanOrEqual(caret.rect!.bottom + 1);
  }
});
