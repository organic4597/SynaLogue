import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// 긴 대화를 읽다가 다른 화면에 다녀와도 읽던 위치를 지킨다.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const H = { 'X-SynaLogue': '1' };

async function call(page: Page, method: 'get' | 'post', path: string, data?: object) {
  const res = await page.request[method](`${API}/${path}`, { headers: H, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function user(page: Page) {
  const username = `s${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const me = await call(page, 'post', 'signup', {
    username, display_name: username, email: `${username}@example.test`, password: 'test-pass-long-password', invite: 'dev-only',
  });
  return me.id as string;
}

async function say(page: Page, conversation: string, body: string) {
  const { conversation: c } = await call(page, 'get', `social/conversations/${conversation}`);
  await call(page, 'post', `social/conversations/${conversation}/messages`, {
    body, client_msg_id: randomUUID(), expected_audience_version: c.audience_version,
  });
}

for (const width of [1280, 360]) {
  test(`읽던 위치를 대화별로 지키고 새 메시지는 알려 준다 (${width}px)`, async ({ page, browser }) => {
    await user(page);
    const other = await (await browser.newContext()).newPage();
    const friend = await user(other);
    const sent = await call(page, 'post', 'social/requests', { user_id: friend });
    await call(other, 'post', `social/requests/${sent.request.id}/accept`, {});
    const long = (await call(page, 'post', 'social/conversations/direct', { friend_id: friend })).conversation.id as string;
    const short = (await call(page, 'post', 'social/conversations/group', { title: '짧은 방', member_ids: [friend] })).conversation.id as string;
    for (let i = 1; i <= 25; i += 1) await say(page, long, `메시지 ${i}\n둘째 줄`);
    await say(page, short, '짧은 글');

    await page.setViewportSize({ width, height: 740 });
    await page.goto(`${BASE}/#대화/${long}`);
    const list = page.getByLabel('메시지 목록');
    const target = list.getByText('메시지 10\n', { exact: false }).first();
    await expect(list.getByText(/메시지 25/)).toBeInViewport();
    await target.evaluate((node) => node.closest('article')!.scrollIntoView({ block: 'start' }));
    await expect(target).toBeInViewport();
    await page.waitForTimeout(200);
    const top = () => list.evaluate((node) => node.scrollTop);
    const before = await top();

    const backToSame = async () => {
      await expect(target).toBeInViewport();
      await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(5);
    };
    // 다른 화면에 다녀온다.
    await page.evaluate(() => { location.hash = '문서'; });
    await expect(list).toHaveCount(0);
    await say(other, long, '자리를 비운 사이');
    await page.evaluate((id) => { location.hash = `소통/대화/${id}`; }, long);
    await backToSame();
    await expect(page.getByRole('button', { name: '새 메시지 1개 ↓' })).toBeVisible();

    // 친구 탭과 다른 대화에 다녀온다.
    await page.evaluate(() => { location.hash = '소통/친구'; });
    await expect(list).toHaveCount(0);
    await page.evaluate(() => { location.hash = '소통/대화'; });
    await backToSame();
    await page.evaluate((id) => { location.hash = `소통/대화/${id}`; }, short);
    await expect(list.getByText('짧은 글')).toBeVisible();
    await page.evaluate((id) => { location.hash = `소통/대화/${id}`; }, long);
    await backToSame();

    // 맨 아래까지 내려가면 다음에도 맨 아래에서 시작한다.
    await page.getByRole('button', { name: /새 메시지/ }).click();
    await expect(list.getByText('자리를 비운 사이')).toBeInViewport();
    await page.evaluate(() => { location.hash = '문서'; });
    await expect(list).toHaveCount(0);
    await page.evaluate((id) => { location.hash = `소통/대화/${id}`; }, long);
    await expect(list.getByText('자리를 비운 사이')).toBeInViewport();
    await other.context().close();
  });
}
