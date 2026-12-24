import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

// 대화방(1:1·그룹·팀 채널) 단위 알림 일괄 읽음.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function call(page: Page, method: 'get' | 'post' | 'put', path: string, data?: object) {
  const res = await page.request[method](`${API}/${path}`, { headers: H, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function user(browser: Browser) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const username = `r${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const me = await call(page, 'post', 'signup', {
    username, display_name: username, email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only',
  });
  return { page, username, id: me.id as string };
}

type User = Awaited<ReturnType<typeof user>>;

async function direct(a: User, b: User) {
  const sent = await call(a.page, 'post', 'social/requests', { user_id: b.id });
  await call(b.page, 'post', `social/requests/${sent.request.id}/accept`, {});
  return (await call(a.page, 'post', 'social/conversations/direct', { friend_id: b.id })).conversation.id as string;
}

async function say(from: User, conversation: string, body: string) {
  const { conversations } = await call(from.page, 'get', 'social/conversations');
  const version = conversations.find((c: { id: string }) => c.id === conversation).audience_version;
  await call(from.page, 'post', `social/conversations/${conversation}/messages`, {
    body, client_msg_id: randomUUID(), expected_audience_version: version,
  });
}

const counts = async (u: User) => (await call(u.page, 'get', 'notifications/summary')).counts;

async function setup(browser: Browser) {
  const me = await user(browser);
  const one = await user(browser);
  const two = await user(browser);
  const first = await direct(one, me);
  const second = await direct(two, me);
  await say(one, first, '첫째');
  await say(one, first, '둘째');
  await say(two, second, '다른 방');
  return { me, one, two, first, second };
}

test('read-all은 conversation_id의 알림만 지우고 남의 대화에는 0건이다', async ({ browser }) => {
  const { me, first } = await setup(browser);
  const outsider = await user(browser);
  expect((await call(outsider.page, 'post', 'notifications/read-all', { conversation_id: first })).updated).toBe(0);
  const { items } = await call(me.page, 'get', 'notifications');
  expect(items.filter((i: { conversation_id: string }) => i.conversation_id === first)).toHaveLength(2);
  expect((await call(me.page, 'post', 'notifications/read-all', { conversation_id: first })).updated).toBe(2);
  expect(await counts(me)).toMatchObject({ message: 1, friend_accept: 0 });
});

test('대화를 열면 그 방 알림만 모두 읽고, 보는 중에 온 것도 읽는다', async ({ browser }) => {
  const { me, one, first } = await setup(browser);
  await me.page.goto(`${BASE}/#대화/${first}`);
  await expect.poll(async () => (await counts(me)).message).toBe(1);
  await expect(me.page.locator('.rail-badge')).toHaveText('1');
  await say(one, first, '보는 중');
  await expect(me.page.getByText('보는 중', { exact: true }).last()).toBeVisible();
  await expect.poll(async () => (await counts(me)).message).toBe(1);
});

test('알림 하나를 눌러 이동하면 같은 방 알림이 모두 읽힌다', async ({ browser }) => {
  const { me, first } = await setup(browser);
  await me.page.goto(`${BASE}/#알림함`);
  await me.page.locator(`a[href="#대화/${first}"]`).first().click();
  await expect.poll(async () => (await counts(me)).message).toBe(1);
});

test('팀 채널을 열면 음소거 여부와 무관하게 그 채널 알림만 읽고, 링크는 채널을 가리킨다', async ({ browser }) => {
  const me = await user(browser);
  const other = await user(browser);
  const server = (await call(me.page, 'post', 'servers', { name: '읽음' })).id as string;
  const general = (await call(me.page, 'get', `servers/${server}`)).channels[0].id as string;
  const side = (await call(me.page, 'post', `servers/${server}/channels`, { name: '곁', project_id: null })).id as string;
  const { code } = await call(me.page, 'post', `servers/${server}/invites`, {});
  await call(other.page, 'post', 'servers/join', { code });
  for (const channel of [general, side, side]) {
    await call(other.page, 'post', `servers/${server}/channels/${channel}/messages`, {
      body: `@${me.username} 확인`, client_id: randomUUID(),
    });
  }
  await call(me.page, 'put', `notifications/mutes/${side}`);
  const { items } = await call(me.page, 'get', 'notifications?include_muted=true');
  expect(items.map((i: { link: string }) => i.link)).toContain(`#서버/${server}/${side}`);
  await me.page.goto(`${BASE}/#서버/${server}/${side}`);
  await expect.poll(async () => (await call(me.page, 'get', 'notifications/summary')).muted_unread_count).toBe(0);
  expect((await counts(me)).mention).toBe(1);
});
