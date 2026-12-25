import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

function tag(): string {
  return `s${randomUUID().replace(/-/g, '').slice(0, 10)}`;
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

async function makeFriends(
  sender: APIRequestContext,
  recipient: APIRequestContext,
  friendId: string,
) {
  const sent = await sender.post(`${API}/social/requests`, {
    headers: HEADERS,
    data: { user_id: friendId },
  });
  expect(sent.ok(), await sent.text()).toBeTruthy();
  const request = (await sent.json()) as { request: { id: string } };
  const accepted = await recipient.post(`${API}/social/requests/${request.request.id}/accept`, {
    headers: HEADERS,
    data: {},
  });
  expect(accepted.ok(), await accepted.text()).toBeTruthy();
}

function fakeNotifications(count: number) {
  const now = new Date().toISOString();
  const items = Array.from({ length: count }, (_, i) => ({
    id: `mention:${i}`,
    kind: 'mention',
    source_id: randomUUID(),
    server_id: null,
    channel_id: null,
    channel_name: null,
    actor_id: null,
    actor_username: 'tester',
    actor_display_name: '테스터',
    title: null,
    body: `알림 본문 ${i}`,
    status: null,
    link: '#알림함',
    is_read: false,
    muted: false,
    occurred_at: now,
  }));
  return {
    items,
    unread_count: count,
    muted_unread_count: 0,
    counts: {
      all: count,
      mention: count,
      reply: 0,
      task: 0,
      friend_request: 0,
      message: 0,
      group_invite: 0,
      friend_accept: 0,
    },
    muted_channels: [],
    synced_at: now,
  };
}

test('알림 필터를 새로고침 후에도 유지하고 빈 상태에서 전체 알림으로 복귀한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '알림필터 테스터');
  await loginPage(page, username);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#알림함`);

  const filterNav = page.getByRole('navigation', { name: '알림 유형 필터' });
  await filterNav.getByRole('button', { name: /멘션/ }).click();
  await expect(page.getByRole('heading', { name: '멘션 알림' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '멘션 알림' })).toBeVisible();
  await expect(page.getByText('표시할 알림이 없습니다.')).toBeVisible();
  await page.getByRole('button', { name: '전체 알림 보기' }).click();
  await expect(page.getByRole('heading', { name: '전체 알림' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole('combobox', { name: '알림 유형 필터' })).toBeVisible();
  await expect(page.locator('.notifications-unread-inline')).toBeVisible();
});

test('알림 피드는 미확인 강조·절대 시각·이력 범위와 더 보기를 제공한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '알림이력 테스터');
  await loginPage(page, username);
  const limits: string[] = [];
  let first = true;
  await page.route('**/api/v1/notifications?*', async (route) => {
    const url = new URL(route.request().url());
    const limit = Number(url.searchParams.get('limit') ?? '60');
    limits.push(String(limit));
    const payload = fakeNotifications(limit);
    if (first) {
      first = false;
      payload.items = payload.items.map((item, index) =>
        index === 0 ? item : { ...item, is_read: true },
      );
      payload.unread_count = 1;
      payload.counts.mention = 1;
      payload.counts.all = 1;
    }
    await route.fulfill({ json: payload });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#알림함`);
  const unread = page.locator('article[aria-label="멘션 알림 (미확인)"]').first();
  await expect(unread).toHaveClass(/selected/);
  await expect(unread.locator('time')).toHaveAttribute('title', /.+/);
  await expect(page.getByText('최근 60건 표시 중')).toBeVisible();

  await page.getByRole('button', { name: '이전 알림 더 보기' }).click();
  await expect.poll(() => limits.includes('120')).toBe(true);
  await expect(page.getByText('최근 120건 표시 중')).toBeVisible();
});

test('새 그룹 대화 폼은 닫을 때 초기화되고 차단 관리는 친구 설정에서 정책을 보여준다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '소셜폼 테스터');
  await loginPage(page, username);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#대화`);

  await page.getByRole('button', { name: '새 그룹 대화 만들기' }).click();
  await page.locator('#new-group-title').fill('임시 그룹');
  await page.getByRole('button', { name: '취소' }).click();
  await page.getByRole('button', { name: '새 그룹 대화 만들기' }).click();
  await expect(page.locator('#new-group-title')).toHaveValue('');

  await page.getByRole('tab', { name: /친구 \(/ }).click();
  await page.getByText(/차단 관리 \(/).click();
  await expect(page.getByText('해제 후 다시 대화하려면 친구 요청을 다시 보내야 합니다.')).toBeVisible();
});

test('대화 목록 메타·미리보기 말줄임·Enter 전송·나간 그룹 상태가 일관된다', async ({ page }) => {
  const username = tag();
  const friendName = tag();
  await signup(page.request, username, '대화 테스터');
  const friendCtx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: HEADERS });
  const friend = await signup(friendCtx, friendName, '친구 테스터');
  await makeFriends(page.request, friendCtx, friend.id);
  await loginPage(page, username);

  const opened = await page.request.post(`${API}/social/conversations/direct`, {
    headers: HEADERS,
    data: { friend_id: friend.id },
  });
  expect(opened.ok(), await opened.text()).toBeTruthy();
  const direct = (await opened.json()) as { conversation: { id: string } };

  const groupRes = await page.request.post(`${API}/social/conversations/group`, {
    headers: HEADERS,
    data: { title: '긴 대화 제목 테스트 그룹', member_ids: [friend.id] },
  });
  expect(groupRes.ok(), await groupRes.text()).toBeTruthy();
  const group = (await groupRes.json()) as { conversation: { id: string } };

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#대화`);
  const groupRow = page.getByRole('button', { name: /긴 대화 제목 테스트 그룹/ }).first();
  await expect(groupRow).toContainText('그룹 · 1명');
  const previewOverflow = await groupRow.locator('.social-conversation-preview').evaluate(
    (el) => getComputedStyle(el).textOverflow,
  );
  expect(previewOverflow).toBe('ellipsis');

  await page
    .locator('[role="group"][aria-label="대화 목록"] button')
    .filter({ hasText: '친구 테스터' })
    .first()
    .click();
  const textarea = page.getByRole('textbox', { name: '메시지 입력' });
  await expect(textarea).toBeVisible();
  await expect(page.getByText(/Enter 전송 · Ctrl\/Shift\+Enter 줄바꿈/)).toBeVisible();
  await textarea.fill('단축키 전송 테스트');
  // 대화를 다 불러오기 전의 Enter는 전송하지 않는다.
  await expect(page.getByRole('button', { name: '전송', exact: true })).toBeEnabled();
  await textarea.press('Enter');
  await expect(page.getByLabel('메시지 목록').getByText('단축키 전송 테스트')).toBeVisible();
  await expect(textarea).toHaveValue('');

  await page.request.post(`${API}/social/conversations/${group.conversation.id}/leave`, {
    headers: HEADERS,
    data: {},
  });
  await page.reload();
  const leftRow = page.getByRole('button', { name: /긴 대화 제목 테스트 그룹/ }).first();
  await expect(leftRow).toContainText('나간 그룹');
  await leftRow.click();
  await expect(page.locator('.social-conversation-subtitle')).toHaveText('나간 그룹');
  await expect(
    page.locator('.social-conversation-header').getByRole('button', { name: '재초대 필요', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: '재초대 후 참여 가능' })).toBeDisabled();
  expect(direct.conversation.id).toBeTruthy();
});
