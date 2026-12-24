import { expect, request, test, type APIRequestContext } from '@playwright/test';

const API = 'http://127.0.0.1:39743/api/v1';
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

function tag(): string {
  return `p${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

interface TestUser {
  ctx: APIRequestContext;
  id: string;
  username: string;
  displayName: string;
}

async function signupUser(prefix: string): Promise<TestUser> {
  const ctx = await request.newContext({ baseURL: `${API}/`, extraHTTPHeaders: HEADERS });
  const username = `${prefix}${tag()}`.toLowerCase();
  const displayName = `${prefix} ${tag()}`;
  const res = await ctx.post('signup', {
    data: {
      username,
      display_name: displayName,
      email: `${username}@example.test`,
      password: PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as { id: string };
  return { ctx, id: body.id, username, displayName };
}

async function befriend(sender: TestUser, recipient: TestUser) {
  const sent = await sender.ctx.post('social/requests', { data: { user_id: recipient.id } });
  expect(sent.ok(), await sent.text()).toBeTruthy();
  const request = (await sent.json()) as { request: { id: string } };
  const accepted = await recipient.ctx.post(`social/requests/${request.request.id}/accept`, {
    data: {},
  });
  expect(accepted.ok(), await accepted.text()).toBeTruthy();
}

async function loginPage(page: import('@playwright/test').Page, user: TestUser) {
  const res = await page.request.post(`${API}/login`, {
    headers: HEADERS,
    data: { email: `${user.username}@example.test`, password: PASSWORD },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

type PresenceResponse = {
  mode: 'auto' | 'online' | 'away' | 'dnd' | 'invisible';
  status: 'online' | 'offline' | 'away' | 'dnd';
};

type FriendItem = {
  user_id: string;
  username: string;
  display_name: string;
  presence: 'online' | 'offline' | 'away' | 'dnd';
};

test('친구 접속 상태 API는 자동·수동·숨김 상태와 친구 공개 범위를 지킨다', async () => {
  const alice = await signupUser('alice');
  const bob = await signupUser('bob');
  const carol = await signupUser('carol');
  await befriend(alice, bob);

  const initial = await alice.ctx.get('social/presence');
  expect(initial.ok(), await initial.text()).toBeTruthy();
  expect((await initial.json()) as PresenceResponse).toEqual({ mode: 'auto', status: 'offline' });

  const beat = await alice.ctx.post('social/presence/heartbeat', { data: {} });
  expect(beat.ok(), await beat.text()).toBeTruthy();
  expect((await beat.json()) as PresenceResponse).toEqual({ mode: 'auto', status: 'online' });

  const bobFriends = async () => {
    const res = await bob.ctx.get('social/friends');
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as { friends: FriendItem[] }).friends;
  };

  expect((await bobFriends()).find((f) => f.user_id === alice.id)?.presence).toBe('online');

  const away = await alice.ctx.patch('social/presence', { data: { mode: 'away' } });
  expect(away.ok(), await away.text()).toBeTruthy();
  expect((await away.json()) as PresenceResponse).toEqual({ mode: 'away', status: 'away' });
  expect((await bobFriends()).find((f) => f.user_id === alice.id)?.presence).toBe('away');

  const invisible = await alice.ctx.patch('social/presence', { data: { mode: 'invisible' } });
  expect(invisible.ok(), await invisible.text()).toBeTruthy();
  expect((await invisible.json()) as PresenceResponse).toEqual({
    mode: 'invisible',
    status: 'offline',
  });
  expect((await bobFriends()).find((f) => f.user_id === alice.id)?.presence).toBe('offline');

  const invalid = await alice.ctx.patch('social/presence', { data: { mode: 'busy' } });
  expect(invalid.status()).toBe(400);

  const carolSearch = await carol.ctx.get('social/users/search', {
    params: { q: alice.username.slice(0, 5) },
  });
  expect(carolSearch.ok(), await carolSearch.text()).toBeTruthy();
  const carolUsers = (await carolSearch.json()) as { users: Array<Record<string, unknown>> };
  const aliceSearch = carolUsers.users.find((u) => u.user_id === alice.id);
  expect(aliceSearch).toBeTruthy();
  expect(aliceSearch).not.toHaveProperty('presence');
});

test('친구 목록은 디스코드식 상태 점과 텍스트를 표시하고 내 상태를 바꾼다', async ({
  page,
  browser,
}) => {
  const bob = await signupUser('bobui');
  const alice = await signupUser('aliceui');
  await loginPage(page, bob);

  const aliceContext = await browser.newContext();
  const alicePage = await aliceContext.newPage();
  await loginPage(alicePage, alice);

  const sent = await alice.ctx.post('social/requests', { data: { user_id: bob.id } });
  expect(sent.ok(), await sent.text()).toBeTruthy();
  const request = (await sent.json()) as { request: { id: string } };
  const accepted = await page.request.post(`${API}/social/requests/${request.request.id}/accept`, {
    headers: HEADERS,
    data: {},
  });
  expect(accepted.ok(), await accepted.text()).toBeTruthy();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('http://127.0.0.1:39743/#대화');
  await page.getByRole('tab', { name: /친구 \(/ }).click();
  await page.getByRole('combobox', { name: '내 접속 상태' }).selectOption('away');
  await expect(page.getByText('내 상태: 자리비움')).toBeVisible();

  await alicePage.setViewportSize({ width: 1280, height: 800 });
  await alicePage.goto('http://127.0.0.1:39743/#대화');
  await alicePage.getByRole('tab', { name: /친구 \(/ }).click();
  const bobCard = alicePage.locator(`[data-user-id="${bob.id}"]`).first();
  await expect(bobCard.locator('.presence-badge.is-away')).toContainText('자리비움');

  await page.getByRole('combobox', { name: '내 접속 상태' }).selectOption('invisible');
  await expect(page.getByText('내 상태: 오프라인')).toBeVisible();
  await expect(bobCard.locator('.presence-badge.is-offline')).toContainText('오프라인', {
    timeout: 10000,
  });

  await aliceContext.close();
});
