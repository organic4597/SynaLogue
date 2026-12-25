import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Page, type Route } from '@playwright/test';

// 전송 응답이 오기 전에 대화를 바꿔도, 앞 대화의 결과가 새 대화에 섞이면 안 된다 (WEB-S-01).
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function signup(ctx: APIRequestContext, name: string) {
  const username = `s${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const res = await ctx.post(`${API}/signup`, {
    headers: H,
    data: { username, display_name: name, email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return { id: ((await res.json()) as { id: string }).id, username };
}

async function setup(page: Page) {
  await signup(page.request, '보내는이');
  const open = async (name: string) => {
    const ctx = await request.newContext();
    const peer = await signup(ctx, name);
    const sent = await page.request.post(`${API}/social/requests`, { headers: H, data: { username: peer.username } });
    expect(sent.ok(), await sent.text()).toBeTruthy();
    const { incoming } = await (await ctx.get(`${API}/social/requests`)).json();
    const ok = await ctx.post(`${API}/social/requests/${incoming[0].id}/accept`, { headers: H });
    expect(ok.ok(), await ok.text()).toBeTruthy();
    const conv = await page.request.post(`${API}/social/conversations/direct`, { headers: H, data: { friend_id: peer.id } });
    expect(conv.ok(), await conv.text()).toBeTruthy();
    await ctx.dispose();
    return ((await conv.json()) as { conversation: { id: string } }).conversation.id;
  };
  return { a: await open('상대-에이'), b: await open('상대-비') };
}

const input = (page: Page) => page.getByRole('textbox', { name: '메시지 입력' });
const list = (page: Page) => page.getByLabel('메시지 목록');
const go = (page: Page, hash: string) => page.evaluate((h) => { location.hash = h; }, hash);
const serverMessages = async (page: Page, id: string) =>
  ((await (await page.request.get(`${API}/social/conversations/${id}/messages?after_seq=0&limit=100`)).json()) as
    { messages: { body: string }[] }).messages.map((m) => m.body);

async function holdSend(page: Page, convId: string, finish: (route: Route) => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = { count: 0, release };
  await page.route(`**/api/v1/social/conversations/${convId}/messages`, async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    held.count += 1;
    await gate;
    await finish(r);
  });
  return held;
}

async function startSend(page: Page, a: string, b: string, finish: (route: Route) => Promise<void>) {
  await page.goto(`${BASE}/#대화/${a}`);
  await expect(input(page)).toBeEnabled();
  const held = await holdSend(page, a, finish);
  await input(page).fill('에이에게만-SECRET');
  await expect(page.getByRole('button', { name: '전송', exact: true })).toBeEnabled();
  await input(page).press('Enter');
  await expect.poll(() => held.count).toBe(1);
  await go(page, `대화/${b}`);
  await expect(input(page)).toHaveValue('');
  await input(page).fill('비에게 쓰는 중');
  return held;
}

test('늦게 온 전송 성공이 다른 대화의 목록과 입력창을 건드리지 않는다', async ({ page }) => {
  const { a, b } = await setup(page);
  const held = await startSend(page, a, b, (r) => r.continue());
  held.release();
  await expect.poll(() => serverMessages(page, a)).toEqual(['에이에게만-SECRET']);
  await page.waitForTimeout(1000);
  await expect(list(page)).not.toContainText('SECRET');
  await expect(input(page)).toHaveValue('비에게 쓰는 중');
  // 앞 대화로 돌아가면 보낸 글이 초안으로 남아 있지 않다.
  await go(page, `대화/${a}`);
  await expect(input(page)).toHaveValue('');
  await expect(list(page)).toContainText('SECRET');
});

test('늦게 온 참여자 변경 응답이 다른 대화에 앞 대화의 본문을 띄우지 않는다', async ({ page }) => {
  const { a, b } = await setup(page);
  const held = await startSend(page, a, b, (r) =>
    r.fulfill({ status: 409, json: { error: '대화 참여자가 변경되었습니다. 다시 확인해 주세요.' } }));
  held.release();
  await page.waitForTimeout(1500);
  await expect(page.getByRole('button', { name: /변경된 참여자 확인/ })).toHaveCount(0);
  await expect(input(page)).toHaveValue('비에게 쓰는 중');
  expect(await serverMessages(page, b)).toEqual([]);
  // 보내지 못한 글은 원래 대화의 초안으로 남는다.
  await go(page, `대화/${a}`);
  await expect(input(page)).toHaveValue('에이에게만-SECRET');
});
