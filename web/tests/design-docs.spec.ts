import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

function tag(): string {
  return `d${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

async function signup(ctx: APIRequestContext, username: string, displayName: string) {
  const res = await ctx.post(`${API}/signup`, {
    headers: HEADERS,
    data: {
      username,
      display_name: displayName,
      email: `${username}@example.test`,
      password: PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string };
}

async function loginPage(page: Page, username: string) {
  const res = await page.request.post(`${API}/login`, {
    headers: HEADERS,
    data: { email: `${username}@example.test`, password: PASSWORD },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

async function createNote(page: Page, title: string, body: string) {
  const res = await page.request.post(`${API}/notes`, {
    headers: HEADERS,
    data: { title, body, approval_required: false },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; version: number };
}

async function updateNote(
  page: Page,
  noteId: string,
  version: number,
  payload: { title: string; body: string },
) {
  const leaseRes = await page.request.post(`${API}/notes/${noteId}/edit-leases`, {
    headers: HEADERS,
    data: {},
  });
  expect(leaseRes.ok(), await leaseRes.text()).toBeTruthy();
  const lease = (await leaseRes.json()) as { id: string; fencing: number };
  const update = await page.request.put(`${API}/notes/${noteId}`, {
    headers: {
      ...HEADERS,
      'If-Match': String(version),
      'X-Edit-Lease': `${lease.id}:${lease.fencing}`,
      'Idempotency-Key': randomUUID(),
    },
    data: payload,
  });
  expect(update.ok(), await update.text()).toBeTruthy();
  await page.request.delete(`${API}/notes/${noteId}/edit-leases/${lease.id}`, {
    headers: { ...HEADERS, 'X-Edit-Lease': `${lease.id}:${lease.fencing}` },
  });
}

test('문서 알림 토스트는 자동으로 사라진다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '토스트 테스터');
  const note = await createNote(page, '토스트 문서', '본문');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.locator('.writing-body').click();
  await page.keyboard.press('Control+s');
  const toast = page.getByText('변경된 내용이 없습니다 (v1).');
  await expect(toast).toBeVisible();
  await expect(toast).toHaveCount(0, { timeout: 7000 });
});

test('첨부 파일 선택은 한국어 UI로 표시되고 파일명·크기를 보여준다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '파일선택 테스터');
  const note = await createNote(page, '첨부 파일 선택 문서', '본문');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  const attachmentSection = page.locator('#note-attachments-section');
  await expect(attachmentSection).toBeVisible();
  await expect(attachmentSection.getByText('선택된 파일 없음')).toBeVisible();
  await expect(page.getByText('Choose File')).toHaveCount(0);
  await attachmentSection.getByLabel('첨부파일 선택').setInputFiles({
    name: '한글 첨부.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('첨부 내용'),
  });
  await expect(attachmentSection.getByText(/한글 첨부\.txt/)).toBeVisible();
  await expect(attachmentSection.getByRole('button', { name: '업로드' })).toBeEnabled();
});

test('버전 패널은 열리면 화면 안으로 이동하고 포커스를 받는다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '버전포커스 테스터');
  const note = await createNote(page, '버전 패널 이동', '첫 본문');
  await updateNote(page, note.id, note.version, { title: '버전 패널 이동', body: '둘째 본문' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.locator('.document-options > summary').click();
  await page.getByRole('button', { name: '버전', exact: true }).click();
  const heading = page.getByText('버전 이력 및 비교 (소유자 전용)');
  await expect(heading).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.textContent?.includes('버전 이력 및 비교') ?? false),
    )
    .toBe(true);
});

test('실시간 서식 토글은 대칭 라벨과 전환 알림을 표시한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '실시간서식 테스터');
  const note = await createNote(page, '실시간 서식 문서', '본문');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.locator('.document-options > summary').click();
  await page.getByRole('button', { name: /실시간 서식: 켜짐/ }).click();
  await expect(page.locator('.workspace-toast', { hasText: '실시간 서식: 꺼짐' })).toBeVisible();
  await page.locator('.document-options > summary').click();
  await expect(page.getByRole('button', { name: /실시간 서식: 꺼짐/ })).toBeVisible();
});

test('빈 휴지통에서 전체 문서 보기로 복귀하고 정리 입력에 접근성 이름이 있다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '보조라벨 테스터');
  const note = await createNote(page, '보조 라벨 문서', '본문');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.getByRole('tab', { name: /휴지통 \(/ }).click();
  await page.getByRole('button', { name: '전체 문서 보기' }).click();
  await expect(page.getByRole('tab', { name: /전체 \(/ })).toHaveAttribute('aria-selected', 'true');

  await page.goto(`${BASE}/#정리`);
  await page.getByRole('searchbox', { name: '문서 및 폴더 검색' }).fill('보조 라벨 문서');
  await page.locator(`[data-cat-note-id="${note.id}"]`).click();
  await expect(page.getByRole('textbox', { name: '태그 입력' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '저장할 보기 이름' })).toBeVisible();

  await page.goto(`${BASE}/#검색`);
  const skip = page.getByRole('link', { name: '검색 결과로 건너뛰기' });
  await expect(skip).toHaveAttribute('href', '#search-results');
});
