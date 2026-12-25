import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';

// 채팅 입력창 공통 규칙: Enter 전송, Ctrl/Shift/Meta+Enter 줄바꿈.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function signup(ctx: APIRequestContext, name: string) {
  const username = `k${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await ctx.post(`${API}/signup`, {
    headers: H,
    data: { username, display_name: name, email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return { id: ((await res.json()) as { id: string }).id, username };
}

async function directChat(page: Page) {
  await signup(page.request, '보내는이');
  const ctx = await request.newContext();
  const peer = await signup(ctx, '받는이');
  await page.request.post(`${API}/social/requests`, { headers: H, data: { username: peer.username } });
  const { incoming } = await (await ctx.get(`${API}/social/requests`)).json();
  await ctx.post(`${API}/social/requests/${incoming[0].id}/accept`, { headers: H });
  const conv = await page.request.post(`${API}/social/conversations/direct`, { headers: H, data: { friend_id: peer.id } });
  expect(conv.ok(), await conv.text()).toBeTruthy();
  await ctx.dispose();
  return ((await conv.json()) as { conversation: { id: string } }).conversation.id;
}

const input = (page: Page) => page.getByRole('textbox', { name: '메시지 입력' });
const sendButton = (page: Page) => page.getByRole('button', { name: '전송', exact: true });

function countPosts(page: Page) {
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/messages')) posts.push(r.postData() ?? '');
  });
  return posts;
}

// 커서를 '가나|다라'에 두고 줄바꿈 단축키가 그 자리에 개행을 넣는지 본다.
async function expectNewlines(page: Page) {
  for (const key of ['Control+Enter', 'Shift+Enter', 'Meta+Enter']) {
    await input(page).fill('가나다라');
    await input(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 2));
    await input(page).press(key);
    await expect(input(page), key).toHaveValue('가나\n다라');
    await page.keyboard.type('!');
    await expect(input(page), `${key} 뒤 커서`).toHaveValue('가나\n!다라');
  }
}

async function expectComposingIgnored(page: Page, posts: string[]) {
  await input(page).fill('한글');
  await input(page).dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input(page).dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  await page.waitForTimeout(500);
  expect(posts).toEqual([]);
  await expect(input(page)).toHaveValue('한글');
}

test('대화: Enter 전송, 조합 중 Enter 무시, Ctrl/Shift/Meta+Enter는 커서 위치 줄바꿈', async ({ page }) => {
  const id = await directChat(page);
  await page.goto(`${BASE}/#대화/${id}`);
  await expect(page.getByText('아직 표시할 메시지가 없습니다.')).toBeVisible();
  const posts = countPosts(page);
  await expect(page.getByText(/Enter 전송 · Ctrl\/Shift\+Enter 줄바꿈/)).toBeVisible();
  await expectNewlines(page);
  await expectComposingIgnored(page, posts);
  await input(page).press('Enter');
  await expect(input(page)).toHaveValue('');
  await expect(page.getByLabel('메시지 목록')).toContainText('한글');
  expect(posts).toHaveLength(1);
});

test('대화: 불러오는 중의 Enter는 초안을 남기고 이유를 보여 준다', async ({ page }) => {
  const id = await directChat(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/v1/social/conversations/${id}/messages?*`, async (r) => {
    await gate;
    await r.continue();
  });
  const posts = countPosts(page);
  await page.goto(`${BASE}/#대화/${id}`);
  await input(page).fill('불러오기 전에 누름');
  await input(page).press('Enter');
  await expect(page.locator('.social-composer [role="status"]')).toContainText('불러오는 중');
  await expect(input(page)).toHaveValue('불러오기 전에 누름');
  await expect(sendButton(page)).toBeDisabled();
  expect(posts).toEqual([]);
  release();
  await expect(sendButton(page)).toBeEnabled();
  await expect(page.locator('.social-composer [role="status"]')).not.toContainText('불러오는 중');
  await input(page).press('Enter');
  await expect(input(page)).toHaveValue('');
  expect(posts).toHaveLength(1);
});

test.describe('터치 기기', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('Enter는 줄바꿈이고 전송은 버튼으로 한다', async ({ page }) => {
    const id = await directChat(page);
    await page.goto(`${BASE}/#대화/${id}`);
    await expect(page.getByText('아직 표시할 메시지가 없습니다.')).toBeVisible();
    const posts = countPosts(page);
    await input(page).fill('첫 줄');
    await input(page).press('Enter');
    await expect(input(page)).toHaveValue('첫 줄\n');
    expect(posts).toEqual([]);
    await page.keyboard.type('둘째 줄');
    await sendButton(page).tap();
    await expect(input(page)).toHaveValue('');
    expect(posts).toHaveLength(1);
  });
});

test('팀 채널: 같은 키 규칙이고, 멘션 목록이 열리면 Enter는 선택한다', async ({ page }) => {
  const me = await signup(page.request, '채널지기');
  const created = await page.request.post(`${API}/servers`, { headers: H, data: { name: `키 ${randomUUID().slice(0, 8)}` } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id: sid } = (await created.json()) as { id: string };
  await page.goto(`${BASE}/#서버/${sid}`);
  await expect(input(page)).toBeEnabled();
  const posts = countPosts(page);

  await expectNewlines(page);
  await expectComposingIgnored(page, posts);

  await input(page).fill(`@${me.username.slice(0, 4)}`);
  await expect(page.getByRole('option', { name: new RegExp(me.username) })).toBeVisible();
  await input(page).press('Enter');
  await expect(input(page)).toHaveValue(`@${me.username} `);
  expect(posts).toEqual([]);

  await input(page).press('Enter');
  await expect(input(page)).toHaveValue('');
  expect(posts).toHaveLength(1);
});
