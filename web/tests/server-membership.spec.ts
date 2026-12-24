import { test, expect, request, type APIRequestContext, type Page } from '@playwright/test';

const ORIGIN = 'http://127.0.0.1:39743';
const API = `${ORIGIN}/api/v1/`;
const HEADERS = { 'X-SynaLogue': '1' };

type User = { ctx: APIRequestContext; id: string; display: string };

async function signupOn(ctx: APIRequestContext, label: string): Promise<Omit<User, 'ctx'>> {
  const username = `mbr${crypto.randomUUID().slice(0, 8)}`;
  const display = `${label} ${username.slice(-4)}`;
  const res = await ctx.post(`${API}signup`, {
    headers: HEADERS,
    data: {
      email: `${username}@example.test`, username, display_name: display,
      password: 'test-pass-long-password', invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return { id: (await res.json()).id, display };
}

async function user(label: string): Promise<User> {
  const ctx = await request.newContext({ baseURL: API, extraHTTPHeaders: HEADERS });
  return { ctx, ...(await signupOn(ctx, label)) };
}

async function post(ctx: APIRequestContext, path: string, data: object) {
  const res = await ctx.post(`${API}${path}`, { headers: HEADERS, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function getJson(ctx: APIRequestContext, path: string) {
  const res = await ctx.get(`${API}${path}`, { headers: HEADERS });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

const remove = (ctx: APIRequestContext, sid: string, uid: string) =>
  ctx.delete(`${API}servers/${sid}/members/${uid}`, { headers: HEADERS });

async function join(owner: User, member: User, sid: string) {
  const { code } = await post(owner.ctx, `servers/${sid}/invites`, {});
  await post(member.ctx, 'servers/join', { code });
  return code as string;
}

test('내보내기·나가기는 접근을 끊고 새 초대로만 다시 들어온다', async () => {
  const owner = await user('소유자');
  const member = await user('멤버');
  const other = await user('동료');
  const outsider = await user('외부');
  const server = await post(owner.ctx, 'servers', { name: '멤버 관리' });
  const sid: string = server.id;
  const usedCode = await join(owner, member, sid);
  await join(owner, other, sid);
  const { channels: [general] } = await getJson(owner.ctx, `servers/${sid}`);

  const project = await post(owner.ctx, `servers/${sid}/projects`, {
    name: '제한 프로젝트', visibility: 'restricted', quota: 1_000_000, lead_id: member.id,
  });
  const patched = await owner.ctx.patch(`${API}servers/${sid}/projects/${project.id}`, {
    headers: HEADERS, data: { member_ids: [owner.id, member.id] },
  });
  expect(patched.ok(), await patched.text()).toBeTruthy();
  const openTask = await post(owner.ctx, `servers/${sid}/tasks`, { title: '진행 작업', assignee_id: member.id });
  const doneTask = await post(owner.ctx, `servers/${sid}/tasks`, {
    title: '끝난 작업', assignee_id: member.id, status: 'done',
  });

  // 권한: 외부인은 존재를 알 수 없고, 멤버는 남을 내보낼 수 없고, 소유자는 빠질 수 없다.
  expect((await remove(outsider.ctx, sid, member.id)).status()).toBe(404);
  expect((await remove(member.ctx, sid, other.id)).status()).toBe(403);
  expect((await remove(member.ctx, sid, owner.id)).status()).toBe(403);
  expect((await remove(owner.ctx, sid, owner.id)).status()).toBe(409);
  expect((await remove(owner.ctx, sid, outsider.id)).status()).toBe(404);

  const kicked = await remove(owner.ctx, sid, member.id);
  expect(kicked.ok(), await kicked.text()).toBeTruthy();
  expect((await remove(owner.ctx, sid, member.id)).status()).toBe(404);

  expect((await member.ctx.get(`${API}servers/${sid}`)).status()).toBe(404);
  expect(await getJson(member.ctx, 'servers')).toEqual([]);
  const send = await member.ctx.post(`${API}servers/${sid}/channels/${general.id}/messages`, {
    headers: HEADERS, data: { body: '내보낸 뒤', client_msg_id: crypto.randomUUID() },
  });
  expect(send.ok()).toBeFalsy();
  const reuse = await member.ctx.post(`${API}servers/join`, { headers: HEADERS, data: { code: usedCode } });
  expect(reuse.status()).toBe(409);

  const after = await getJson(owner.ctx, `servers/${sid}`);
  expect(after.members.map((m: { id: string }) => m.id)).not.toContain(member.id);
  const restricted = after.projects.find((p: { id: string }) => p.id === project.id);
  expect(restricted.member_ids).toEqual([owner.id]);
  expect(restricted.lead_id).toBeNull();
  const assignee = (id: string) => after.tasks.find((t: { id: string }) => t.id === id).assignee_id;
  expect(assignee(openTask.id)).toBeNull();
  expect(assignee(doneTask.id)).toBe(member.id);

  // 새 초대로 다시 들어오면 공통 채널은 보이지만 제한 프로젝트 권한은 돌아오지 않는다.
  await join(owner, member, sid);
  const rejoined = await getJson(member.ctx, `servers/${sid}`);
  expect(rejoined.projects.map((p: { id: string }) => p.id)).not.toContain(project.id);

  // 스스로 나가기
  const left = await remove(member.ctx, sid, member.id);
  expect(left.ok(), await left.text()).toBeTruthy();
  expect(await getJson(member.ctx, 'servers')).toEqual([]);
  expect((await getJson(owner.ctx, `servers/${sid}`)).members).toHaveLength(2);
});

test('빠진 멤버의 에이전트 토큰은 끊기고 다시 들어와도 살아나지 않는다', async () => {
  const owner = await user('소유자');
  const member = await user('멤버');
  const raw = await request.newContext();
  const sid: string = (await post(owner.ctx, 'servers', { name: '에이전트 회수' })).id;
  await join(owner, member, sid);
  const agent = await post(member.ctx, `servers/${sid}/agents`, {
    name: '멤버 봇', slug: 'member_bot', role: 'developer',
    origin_label: 'test-host', scopes: ['chat:read'],
  });
  const tokenRes = await raw.post(`${API}agent-sessions/exchange`, {
    data: { enrollment_code: agent.enrollment_code },
  });
  expect(tokenRes.ok(), await tokenRes.text()).toBeTruthy();
  const tokens = await tokenRes.json();
  const queue = () => raw.get(`${API}agent/queue`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  expect((await queue()).status()).toBe(200);

  expect((await remove(owner.ctx, sid, member.id)).ok()).toBeTruthy();
  expect((await queue()).status()).toBe(401);
  await join(owner, member, sid);
  expect((await queue()).status()).toBe(401);
  const refresh = await raw.post(`${API}agent-sessions/refresh`, {
    data: { refresh_token: tokens.refresh_token },
  });
  expect(refresh.status()).toBe(401);
});

async function openMembers(page: Page, sid: string) {
  await page.goto(`${ORIGIN}/#서버/${sid}`);
  await page.getByRole('button', { name: '서버 설정', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '서버 설정' });
  await dialog.getByRole('tab', { name: '멤버·초대' }).click();
  return dialog;
}

test('서버 설정에서 소유자는 내보내고 멤버는 확인 후 나간다', async ({ page, browser }) => {
  const owner = await signupOn(page.request, '소유자');
  const memberContext = await browser.newContext();
  const memberPage = await memberContext.newPage();
  const member = await signupOn(memberPage.request, '멤버');
  const guest = await user('손님');
  const sid: string = (await post(page.request, 'servers', { name: '화면 확인' })).id;
  for (const joining of [memberPage.request, guest.ctx]) {
    const { code } = await post(page.request, `servers/${sid}/invites`, {});
    await post(joining, 'servers/join', { code });
  }

  const dialog = await openMembers(page, sid);
  await expect(dialog.getByText('서버 멤버 (3명)')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '서버 나가기' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: `${owner.display} 내보내기` })).toHaveCount(0);
  await dialog.getByRole('button', { name: `${guest.display} 내보내기` }).click();
  await dialog.getByRole('button', { name: '취소' }).click();
  await expect(dialog.getByText('서버 멤버 (3명)')).toBeVisible();
  await dialog.getByRole('button', { name: `${guest.display} 내보내기` }).click();
  await dialog.getByRole('button', { name: '내보내기 확인' }).click();
  await expect(dialog.getByText('서버 멤버 (2명)')).toBeVisible();

  const memberDialog = await openMembers(memberPage, sid);
  await expect(memberDialog.getByRole('button', { name: `${owner.display} 내보내기` })).toHaveCount(0);
  await expect(memberDialog.getByRole('button', { name: `${member.display} 내보내기` })).toHaveCount(0);
  await memberDialog.getByRole('button', { name: '서버 나가기' }).click();
  await memberDialog.getByRole('button', { name: '나가기 확인' }).click();
  await expect(memberDialog).toHaveCount(0);
  await expect(memberPage.getByText('화면 확인')).toHaveCount(0);
  await memberContext.close();
});

test('열어 둔 화면에서 내보내지면 그 서버가 목록에서 사라진다', async ({ page }) => {
  const member = await signupOn(page.request, '멤버');
  const owner = await user('소유자');
  const sid: string = (await post(owner.ctx, 'servers', { name: '사라질 서버' })).id;
  const { code } = await post(owner.ctx, `servers/${sid}/invites`, {});
  await post(page.request, 'servers/join', { code });
  await page.goto(`${ORIGIN}/#서버/${sid}`);
  await expect(page.locator('.tray-server-title')).toHaveText('사라질 서버');
  expect((await remove(owner.ctx, sid, member.id)).ok()).toBeTruthy();
  await page.getByRole('button', { name: '새로고침', exact: true }).first().click();
  await expect(page.getByText('사라질 서버')).toHaveCount(0);
});
