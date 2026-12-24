import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 편집 내용이 사라지거나 남의 변경을 덮어쓰지 않아야 한다 (WEB-D-01~05, D-09, S-12).
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function signup(page: Page) {
  const username = `e${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await page.request.post(`${API}/signup`, {
    headers: H,
    data: { username, display_name: '편집', email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

async function create(page: Page, title: string, body: string) {
  const res = await page.request.post(`${API}/notes`, { headers: H, data: { title, body, approval_required: false } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; version: number };
}

const server = async (page: Page, id: string) =>
  (await (await page.request.get(`${API}/notes/${id}`)).json()) as { title: string; body: string; version: number };

const drafts = async (page: Page) => (await (await page.request.get(`${API}/drafts`)).text());

const go = (page: Page, hash: string) => page.evaluate((h) => { location.hash = h; }, hash);

const editor = (page: Page) => page.getByRole('textbox', { name: '마크다운 본문' });
const titleBox = (page: Page) => page.getByRole('textbox', { name: '문서 제목', exact: true });

async function openNote(page: Page, id: string, text: string) {
  await page.goto(`${BASE}/#문서/${id}`);
  await expect(editor(page)).toContainText(text);
}

async function typeAtEnd(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

async function externalEdit(page: Page, id: string, title: string, body: string) {
  const lease = await (await page.request.post(`${API}/notes/${id}/edit-leases`, { headers: H, data: {} })).json();
  const token = `${lease.id}:${lease.fencing}`;
  const res = await page.request.put(`${API}/notes/${id}`, {
    headers: { ...H, 'If-Match': String(lease.version), 'X-Edit-Lease': token, 'Idempotency-Key': randomUUID() },
    data: { title, body },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.request.delete(`${API}/notes/${id}/edit-leases/${lease.id}`, { headers: { ...H, 'X-Edit-Lease': token } });
}

for (const [name, hold] of [
  ['본문 로딩이 실패한', false],
  ['본문이 아직 로딩 중인', true],
] as const) {
  test(`D-01 ${name} 문서를 거쳐 이동해도 이전 문서는 그대로다`, async ({ page }) => {
    await signup(page);
    const c = await create(page, 'C-문서', 'CCC');
    const b = await create(page, 'B-문서', 'BBB');
    const a = await create(page, 'A-문서', 'A-원본-본문');
    await openNote(page, a.id, 'A-원본-본문');
    let asked = 0;
    await page.route(`**/api/v1/notes/${b.id}`, (r) => {
      asked += 1;
      return hold ? undefined : r.abort();
    });
    await go(page, `문서/${b.id}`);
    await expect.poll(() => asked).toBeGreaterThan(0);
    await expect(titleBox(page)).toHaveValue('B-문서');
    await go(page, `문서/${c.id}`);
    await expect(editor(page)).toContainText('CCC');
    await page.waitForTimeout(2500);
    expect(await server(page, a.id)).toMatchObject({ title: 'A-문서', body: 'A-원본-본문', version: 1 });
  });
}

test('D-02 외부에서 바뀐 문서에 입력해도 외부 변경을 덮어쓰지 않고 내 입력은 복구 초안에 남는다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '외부변경', '첫 줄');
  await openNote(page, a.id, '첫 줄');
  await externalEdit(page, a.id, '외부변경', '첫 줄\nEXTERNAL-CHANGE');
  await typeAtEnd(page, ' typed');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toBeVisible();
  await expect.poll(() => drafts(page)).toContain('typed');
  await page.waitForTimeout(3000);
  expect(await server(page, a.id)).toMatchObject({ body: '첫 줄\nEXTERNAL-CHANGE', version: 2 });
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.waitForTimeout(1000);
  expect(await server(page, a.id)).toMatchObject({ body: '첫 줄\nEXTERNAL-CHANGE', version: 2 });
  // 충돌 뒤에 더 입력한 내용도 초안에 따라간다.
  await typeAtEnd(page, ' MORE-AFTER');
  await expect.poll(() => drafts(page)).toContain('MORE-AFTER');
  // 저장을 멈춘 상태를 '자동 저장 대기'로 보이게 하지 않는다.
  await expect(page.getByText('저장 오류', { exact: true })).toBeVisible();
  await page.waitForTimeout(2500);
  await expect(page.getByText('저장 오류', { exact: true })).toBeVisible();
});

test('D-02 입력하지 않은 편집기는 새로고침하면 외부 변경을 보여 주고 저장해도 덮어쓰지 않는다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '새로고침', '옛 본문');
  await openNote(page, a.id, '옛 본문');
  await externalEdit(page, a.id, '새로고침', 'EXTERNAL-ONLY');
  await page.getByRole('button', { name: '문서 목록 새로고침' }).click();
  await expect(editor(page)).toContainText('EXTERNAL-ONLY');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await typeAtEnd(page, ' 덧붙임');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('EXTERNAL-ONLY 덧붙임');
});

test('D-03 입력 직후 다른 화면으로 이동해도 마지막 입력이 저장된다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '이탈', '기존');
  await openNote(page, a.id, '기존');
  await typeAtEnd(page, ' LAST-WORDS');
  await go(page, '홈');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 LAST-WORDS');
  // 이동하면서 잠금도 풀려 다시 열면 바로 편집할 수 있다.
  await go(page, `문서/${a.id}`);
  await typeAtEnd(page, ' AGAIN');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 LAST-WORDS AGAIN');
});

test('D-03 입력 직후 새로고침해도 마지막 입력이 남는다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '새로고침이탈', '기존');
  await openNote(page, a.id, '기존');
  await typeAtEnd(page, ' BEFORE-RELOAD');
  await expect(page.getByText(/잠금 활성/)).toBeVisible();
  await page.reload();
  await expect(editor(page)).toContainText('BEFORE-RELOAD');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 BEFORE-RELOAD');
});

test('D-03 잠금 응답을 받기 전에 새로고침해도 입력이 사라지지 않는다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '잠금중이탈', '기존');
  await openNote(page, a.id, '기존');
  // 서버는 잠금을 만들었지만 화면은 응답을 받지 못한 상태. 잠금은 만료 전까지 풀 수 없다.
  let made = 0;
  const leases = `**/api/v1/notes/${a.id}/edit-leases`;
  await page.route(leases, async (r) => { await r.fetch(); made += 1; });
  await typeAtEnd(page, ' EARLY');
  await expect.poll(() => made).toBe(1);
  await page.unroute(leases);
  await page.reload();
  await expect(editor(page)).toContainText('기존 EARLY');
  await expect.poll(() => drafts(page)).toContain('기존 EARLY');
});

test('D-04 자동 저장이 진행 중일 때 문서를 바꿔도 뒤에 입력한 내용이 저장된다', async ({ page }) => {
  await signup(page);
  const b = await create(page, '옆문서', 'BBB');
  const a = await create(page, '저장중전환', '기존');
  await openNote(page, a.id, '기존');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let puts = 0;
  await page.route(`**/api/v1/notes/${a.id}`, async (r) => {
    if (r.request().method() === 'PUT' && ++puts === 1) await gate;
    await r.continue();
  });
  await typeAtEnd(page, ' FIRST');
  await expect.poll(() => puts).toBe(1);
  await page.keyboard.type(' SECOND');
  await go(page, `문서/${b.id}`);
  await expect(editor(page)).toContainText('BBB');
  release();
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 FIRST SECOND');
  expect(await server(page, b.id)).toMatchObject({ title: '옆문서', body: 'BBB', version: 1 });
});

test('D-04 저장이 끝나기 전에 돌아와도 최신 입력이 보이고 충돌이 나지 않는다', async ({ page }) => {
  await signup(page);
  const b = await create(page, '잠깐', 'BBB');
  const a = await create(page, '왕복', '기존');
  await openNote(page, a.id, '기존');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let puts = 0;
  await page.route(`**/api/v1/notes/${a.id}`, async (r) => {
    if (r.request().method() === 'PUT' && ++puts === 1) await gate;
    await r.continue();
  });
  await typeAtEnd(page, ' FIRST');
  await expect.poll(() => puts).toBe(1);
  await page.keyboard.type(' SECOND');
  await go(page, `문서/${b.id}`);
  await expect(editor(page)).toContainText('BBB');
  await go(page, `문서/${a.id}`);
  await page.waitForTimeout(500);
  release();
  await expect(editor(page)).toContainText('기존 FIRST SECOND');
  await typeAtEnd(page, ' THIRD');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 FIRST SECOND THIRD');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toHaveCount(0);
});

test('D-05 저장에 실패한 채 문서를 바꿔도 복구 초안이 남고 돌아오면 다시 저장된다', async ({ page }) => {
  await signup(page);
  const b = await create(page, '다른문서', 'BBB');
  const a = await create(page, '저장실패', '기존');
  await openNote(page, a.id, '기존');
  await page.route(`**/api/v1/notes/${a.id}`, (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()));
  await typeAtEnd(page, ' UNSAVED-TEXT');
  await expect(page.getByText('저장 오류', { exact: true })).toBeVisible();
  await go(page, `문서/${b.id}`);
  await expect(editor(page)).toContainText('BBB');
  await expect.poll(() => drafts(page)).toContain('UNSAVED-TEXT');
  await page.unroute(`**/api/v1/notes/${a.id}`);
  await go(page, `문서/${a.id}`);
  await expect(editor(page)).toContainText('UNSAVED-TEXT');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 UNSAVED-TEXT');
  await expect.poll(() => drafts(page)).not.toContain('UNSAVED-TEXT');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toHaveCount(0);
});

test('D-05 네트워크가 끊겨 초안 저장까지 실패해도 새로고침 뒤 입력이 복원된다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '오프라인', '기존');
  await openNote(page, a.id, '기존');
  const block = (url: URL) => url.pathname === `/api/v1/notes/${a.id}` || url.pathname === '/api/v1/drafts';
  await page.route(block, (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()));
  await typeAtEnd(page, ' OFFLINE-TEXT');
  await expect(page.getByText('저장 오류', { exact: true })).toBeVisible();
  await go(page, '홈');
  await page.waitForTimeout(500);
  await page.reload();
  await page.unroute(block);
  await go(page, `문서/${a.id}`);
  await expect(editor(page)).toContainText('OFFLINE-TEXT');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 OFFLINE-TEXT');
});

test('D-05 저장에 실패한 사이 서버가 바뀌면 덮어쓰지 않고 복구 초안을 보여 준다', async ({ page }) => {
  await signup(page);
  const b = await create(page, '다른곳', 'BBB');
  const a = await create(page, '실패후변경', '기존');
  await openNote(page, a.id, '기존');
  const url = `**/api/v1/notes/${a.id}`;
  await page.route(url, (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()));
  await typeAtEnd(page, ' MINE');
  await expect(page.getByText('저장 오류', { exact: true })).toBeVisible();
  await go(page, `문서/${b.id}`);
  await expect.poll(() => drafts(page)).toContain('MINE');
  await page.unroute(url);
  await externalEdit(page, a.id, '실패후변경', 'THEIRS');
  await page.reload();
  await go(page, `문서/${a.id}`);
  await expect(editor(page)).toContainText('THEIRS');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toBeVisible();
  await page.waitForTimeout(2500);
  expect(await server(page, a.id)).toMatchObject({ body: 'THEIRS', version: 2 });
});

test('D-05 저장이 실패하는 중에 오프라인으로 돌아와도 입력이 보이고 계속 편집할 수 있다', async ({ page }) => {
  await signup(page);
  const b = await create(page, '건너편', 'BBB');
  const a = await create(page, '끊긴문서', '기존');
  await openNote(page, b.id, 'BBB');
  await go(page, `문서/${a.id}`);
  await expect(editor(page)).toContainText('기존');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let puts = 0;
  await page.route(`**/api/v1/notes/${a.id}`, async (r) => {
    if (r.request().method() === 'PUT') { puts += 1; await gate; }
    await r.abort();
  });
  await typeAtEnd(page, ' STILL-HERE');
  await expect.poll(() => puts).toBe(1);
  await go(page, `문서/${b.id}`);
  await expect(editor(page)).toContainText('BBB');
  await go(page, `문서/${a.id}`);
  await expect(titleBox(page)).toHaveValue('끊긴문서');
  release();
  await expect(editor(page)).toContainText('기존 STILL-HERE');
  await page.unroute(`**/api/v1/notes/${a.id}`);
  await typeAtEnd(page, ' BACK');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('기존 STILL-HERE BACK');
});

async function conflicted(page: Page) {
  await signup(page);
  const a = await create(page, '충돌문서', '첫 줄');
  await openNote(page, a.id, '첫 줄');
  await externalEdit(page, a.id, '충돌문서', 'THEIRS');
  await typeAtEnd(page, ' MINE');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toBeVisible();
  // 충돌을 알게 된 뒤에 쓴 글도 해결할 때 함께 따라가야 한다.
  await typeAtEnd(page, ' LATER');
  return a;
}

test('충돌 해결: 내 초안으로 저장하면 마지막 입력까지 반영되고 초안이 정리된다', async ({ page }) => {
  const a = await conflicted(page);
  await page.getByRole('button', { name: '내 초안으로 최신 버전에 저장' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '덮어쓰기' }).click();
  await expect.poll(async () => (await server(page, a.id)).body).toBe('첫 줄 MINE LATER');
  await expect.poll(() => drafts(page)).toBe('[]');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toHaveCount(0);
  await typeAtEnd(page, ' NEXT');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('첫 줄 MINE LATER NEXT');
});

test('충돌 해결: 서버 버전 유지는 초안을 지우고 다시 만들지 않는다', async ({ page }) => {
  const a = await conflicted(page);
  await page.getByRole('button', { name: '서버 버전 유지 (초안 삭제)' }).click();
  await expect(editor(page)).toHaveText('THEIRS');
  await page.waitForTimeout(2500);
  expect(await drafts(page)).toBe('[]');
  await page.reload();
  await expect(editor(page)).toHaveText('THEIRS');
  expect(await server(page, a.id)).toMatchObject({ body: 'THEIRS', version: 2 });
  await typeAtEnd(page, ' NEXT');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('THEIRS NEXT');
});

test('충돌 해결: 새 문서로 저장하면 원래 문서는 그대로다', async ({ page }) => {
  const a = await conflicted(page);
  await page.getByRole('button', { name: '초안을 새 문서로 저장' }).click();
  await expect(titleBox(page)).toHaveValue('충돌문서 (충돌 복구)');
  await expect(editor(page)).toContainText('첫 줄 MINE LATER');
  await page.waitForTimeout(2500);
  expect(await server(page, a.id)).toMatchObject({ body: 'THEIRS', version: 2 });
  await expect.poll(() => drafts(page)).toBe('[]');
});

test('D-09 잘못 인코딩된 링크가 있어도 미리보기와 앱이 살아 있다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '깨진링크', '[첫째](#wikilink:%FF) 그리고 [둘째](#embed:%zz) 끝-표시');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openNote(page, a.id, '끝-표시');
  await page.getByRole('group', { name: '보기 모드' }).getByText('미리보기').click();
  await expect(page.locator('.md-preview')).toContainText('끝-표시');
  await expect(page.getByRole('button', { name: '첫째' })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const hash of ['%E0', '문서/%E0', '대화/%E0', '서버/%E0']) {
  test(`S-12 잘못된 해시(#${hash})로 열어도 화면이 뜬다`, async ({ page }) => {
    await signup(page);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/#${hash}`);
    await expect(page.getByRole('main')).toBeVisible();
    await page.waitForTimeout(1500);
    // 화면이 떠 있는 동안 해시가 바뀌는 경로도 같아야 한다.
    await go(page, '문서');
    await expect(page.locator('.document-workspace')).toBeVisible();
    await go(page, hash);
    await page.waitForTimeout(1000);
    await expect(page.getByRole('main')).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('S-12 화면 코드를 받지 못해도 흰 화면 대신 안내와 메뉴가 남는다', async ({ page }) => {
  await signup(page);
  await page.route(/\/assets\/Search-[^/]*\.js$/, (r) => r.abort());
  await page.goto(`${BASE}/#검색`);
  await expect(page.getByRole('alert')).toContainText('화면을 표시하지 못했습니다');
  await page.getByRole('link', { name: '문서', exact: true }).first().click();
  await expect(page.locator('.document-workspace')).toBeVisible();
});

// 앞서 해결하지 않은 복구 초안이 있는 문서.
async function withOldDraft(page: Page) {
  await signup(page);
  const a = await create(page, '겹친초안', 'BASE');
  const old = { __synalogue_conflict: 1, title: '겹친초안', body: 'OLD-DRAFT', baseVersion: 1, savedAt: '2026-01-01T00:00:00Z', writer: 'old-writer' };
  const res = await page.request.put(`${API}/drafts`, { headers: H, data: { target: `conflict:${a.id}`, body: JSON.stringify(old) } });
  expect(res.ok(), await res.text()).toBeTruthy();
  page.on('dialog', (d) => void d.accept());
  await openNote(page, a.id, 'BASE');
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toBeVisible();
  const toggle = page.getByRole('button', { name: '비교 및 해결' });
  if (await toggle.isVisible()) await toggle.click();
  await expect(page.getByRole('button', { name: '초안을 새 문서로 저장' })).toBeVisible();
  return a;
}

/** 서버 복구 초안의 맨 위 글. */
async function topDraft(page: Page) {
  const list = (await (await page.request.get(`${API}/drafts`)).json()) as { body: string }[];
  return list.length ? (JSON.parse(list[0].body) as { body: string }).body : null;
}

const resolve = async (page: Page, name: string) => {
  await page.getByRole('button', { name }).click();
  if (name === OVERWRITE) await page.getByRole('alertdialog').getByRole('button', { name: '덮어쓰기' }).click();
};
const OVERWRITE = '내 초안으로 최신 버전에 저장';
const AS_NEW = '초안을 새 문서로 저장';
const KEEP_SERVER = '서버 버전 유지 (초안 삭제)';

async function openRecoveryPanel(page: Page) {
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toBeVisible();
  const toggle = page.getByRole('button', { name: '비교 및 해결' });
  if (await toggle.isVisible()) await toggle.click();
}

/** 저장이 실패한 채 문서를 떠났다가 돌아온다. 내 글은 복구 초안 맨 위에 있고 화면에도 복원된다. */
async function failedSaveOverOldDraft(page: Page) {
  const a = await withOldDraft(page);
  const note = `**/api/v1/notes/${a.id}`;
  await page.route(note, (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()));
  await typeAtEnd(page, ' NEW');
  await go(page, '홈');
  await expect.poll(() => drafts(page)).toContain('BASE NEW');
  await go(page, `문서/${a.id}`);
  return { a, note };
}

test('A 앞 초안이 있어도 저장에 성공하면 내 글은 초안에서 빠지고 앞 초안만 남는다', async ({ page }) => {
  const { a, note } = await failedSaveOverOldDraft(page);
  await expect(editor(page)).toHaveText('BASE NEW');
  await page.unroute(note);
  await typeAtEnd(page, '!');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('BASE NEW!');
  await expect.poll(() => topDraft(page)).toBe('OLD-DRAFT');
  expect(await drafts(page)).not.toContain('BASE NEW');
  await openRecoveryPanel(page);
  await resolve(page, OVERWRITE);
  await expect.poll(async () => (await server(page, a.id)).body).toBe('OLD-DRAFT');
  await expect.poll(() => drafts(page)).toBe('[]');
});

test('A 앞 초안이 있는 문서에서 입력 직후 새로고침해도 입력은 문서로 복원된다', async ({ page }) => {
  const a = await withOldDraft(page);
  await typeAtEnd(page, ' NEW');
  await page.waitForTimeout(400);
  await page.reload();
  await expect(editor(page)).toHaveText('BASE NEW');
  await expect.poll(async () => (await server(page, a.id)).body).toBe('BASE NEW');
  await expect.poll(() => topDraft(page)).toBe('OLD-DRAFT');
  expect((await drafts(page)).split('OLD-DRAFT')).toHaveLength(2);
});

for (const [name, button] of [['새 문서로 저장', AS_NEW], ['최신 버전에 저장', OVERWRITE]] as const) {
  test(`B 내 초안을 ${name}할 때 자동 저장을 기다리던 입력도 따라간다`, async ({ page }) => {
    const { a, note } = await failedSaveOverOldDraft(page);
    await expect(editor(page)).toHaveText('BASE NEW');
    await openRecoveryPanel(page);
    // 복원된 글의 자동 저장이 실패한 뒤에 잠금 해제.
    await page.waitForTimeout(2500);
    await page.unroute(note);
    await typeAtEnd(page, ' LATER');
    await resolve(page, button);
    if (button === AS_NEW) {
      await expect(titleBox(page)).toHaveValue('겹친초안 (충돌 복구)');
      await expect(editor(page)).toHaveText('BASE NEW LATER');
    } else {
      await expect.poll(async () => (await server(page, a.id)).body).toBe('BASE NEW LATER');
    }
    // 앞 초안은 따로 남아 이어서 해결할 수 있다.
    await expect.poll(() => topDraft(page)).toBe('OLD-DRAFT');
  });
}

for (const [name, button] of [['새 문서로 저장', AS_NEW], ['최신 버전에 저장', OVERWRITE], ['버리기', KEEP_SERVER]] as const) {
  test(`B 앞 초안을 ${name}해도 방금 입력한 글은 사라지지 않는다`, async ({ page }) => {
    const a = await withOldDraft(page);
    await typeAtEnd(page, ' TYPED');
    await resolve(page, button);
    const history = async () => (await (await page.request.get(`${API}/notes/${a.id}/versions`)).text());
    await expect.poll(async () => `${(await server(page, a.id)).body}\n${await history()}`).toContain('BASE TYPED');
    if (button === OVERWRITE) await expect.poll(async () => (await server(page, a.id)).body).toBe('OLD-DRAFT');
    if (button === KEEP_SERVER) await expect(editor(page)).toHaveText('BASE TYPED');
    await expect.poll(() => drafts(page)).toBe('[]');
  });
}

test('덮어쓰기 확인 창을 열어 둔 동안에는 자동 저장을 미루고, 그 직전 입력도 잃지 않는다', async ({ page }) => {
  const a = await withOldDraft(page);
  await page.route(`**/api/v1/notes/${a.id}`, async (r) => {
    if (r.request().method() === 'GET') await new Promise((done) => setTimeout(done, 800));
    await r.continue();
  });
  await editor(page).click();
  await page.keyboard.press('Control+End');
  const dialog = page.getByRole('alertdialog');
  await page.getByRole('button', { name: OVERWRITE }).click();
  await editor(page).click();
  await page.keyboard.press('Control+End');
  // 창이 뜨기 직전까지 계속 입력해 자동 저장 타이머가 남은 상태를 만든다.
  while (!(await dialog.isVisible())) {
    await page.keyboard.type('y');
    await page.waitForTimeout(100);
  }
  const before = await server(page, a.id);
  await page.waitForTimeout(3000);
  expect((await server(page, a.id)).version).toBe(before.version);
  await dialog.getByRole('button', { name: '덮어쓰기' }).click();
  await expect.poll(async () => (await server(page, a.id)).body).toBe('OLD-DRAFT');
  // 방금 쓴 글은 덮어쓰기 뒤에도 초안이나 이력에 남는다.
  const history = async () => (await (await page.request.get(`${API}/notes/${a.id}/versions`)).text());
  await expect.poll(async () => `${await drafts(page)}\n${await history()}`).toContain('yy');
  await expect(page.getByRole('alert').filter({ hasText: '저장하지 못했습니다' })).toHaveCount(0);
});

test('B 새 문서를 만드는 동안 입력한 글도 남는다', async ({ page }) => {
  const a = await conflicted(page);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  await page.route('**/api/v1/notes', async (r) => {
    if (r.request().method() === 'POST') await gate;
    await r.continue();
  });
  await resolve(page, AS_NEW);
  await typeAtEnd(page, ' WHILE-CREATING');
  release();
  await expect(titleBox(page)).toHaveValue('충돌문서 (충돌 복구)');
  await page.waitForTimeout(3000);
  expect(await drafts(page)).toContain('WHILE-CREATING');
  expect(await server(page, a.id)).toMatchObject({ body: 'THEIRS' });
});

/** 서버에는 저장됐지만 응답을 잃는다. 응답은 release()까지 붙잡는다. */
async function loseResponse(page: Page, id: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let puts = 0;
  let gets: Promise<void> = Promise.resolve();
  let secondPut: Promise<void> = Promise.resolve();
  const holds = {
    release,
    puts: () => puts,
    holdReads(until: Promise<void>) { gets = until; },
    holdSecondSave(until: Promise<void>) { secondPut = until; },
  };
  await page.route(`**/api/v1/notes/${id}`, async (r) => {
    if (r.request().method() === 'GET') {
      await gets;
      return r.continue();
    }
    if (r.request().method() !== 'PUT') return r.continue();
    puts += 1;
    if (puts === 1) {
      const res = await r.fetch();
      await gate;
      return r.fulfill({ status: 503, json: { error: '의도한 단절' } });
    }
    await secondPut;
    return r.continue();
  });
  return holds;
}

test('저장 응답을 잃은 뒤의 버전 충돌은 복구 화면이 사라지지 않고 남는다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '응답유실', '원본');
  await openNote(page, a.id, '원본');
  const lost = await loseResponse(page, a.id);
  await typeAtEnd(page, ' 새글');
  await expect.poll(async () => (await server(page, a.id)).version).toBe(2);
  await page.keyboard.press('Control+s');
  lost.release();
  await expect.poll(lost.puts).toBe(2);
  await page.waitForTimeout(3000);
  await expect(page.getByRole('region', { name: '충돌 복구 초안' })).toBeVisible();
  expect(await topDraft(page)).toBe('원본 새글');
});

test('저장 중에 편집기가 새 본문으로 바뀌어도 옛 글이 복구 초안이 되지 않는다', async ({ page }) => {
  await signup(page);
  const a = await create(page, '교체세션', '원본');
  await openNote(page, a.id, '원본');
  const lost = await loseResponse(page, a.id);
  let readNow!: () => void;
  let saveNow!: () => void;
  lost.holdReads(new Promise<void>((r) => { readNow = r; }));
  lost.holdSecondSave(new Promise<void>((r) => { saveNow = r; }));
  await typeAtEnd(page, ' 새글');
  await expect.poll(async () => (await server(page, a.id)).version).toBe(2);
  lost.release();
  // 목록 갱신이 v2를 보여 주면 편집기가 다시 읽기를 시작한다(응답은 붙잡혀 있다).
  await page.getByRole('button', { name: '문서 목록 새로고침' }).click();
  await page.waitForTimeout(1000);
  await editor(page).click();
  await page.keyboard.press('Control+s');
  await expect.poll(lost.puts).toBe(2);
  readNow();
  await page.waitForTimeout(1000);
  saveNow();
  await page.waitForTimeout(3000);
  const top = await topDraft(page);
  expect(top === null || top === '원본 새글', `복구 초안: ${top}`).toBeTruthy();
});
