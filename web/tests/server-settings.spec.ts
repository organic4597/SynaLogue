import { expect, test, type APIRequestContext } from '@playwright/test';

const base = 'http://127.0.0.1:39743';
const api = `${base}/api/v1`;
const headers = { 'X-SynaLogue': '1' };

async function post(ctx: APIRequestContext, path: string, data: object) {
  const res = await ctx.post(`${api}/${path}`, { headers, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

function signup(ctx: APIRequestContext) {
  const username = `cfg${crypto.randomUUID().slice(0, 8)}`;
  return post(ctx, 'signup', { username, display_name: username, email: `${username}@example.test`,
    password: 'test-pass-long-password', invite: 'dev-only' });
}

test('서버 이름은 소유자만 변경할 수 있다', async ({ page, request }) => {
  const owner = await signup(request);
  const server = await post(request, 'servers', { name: '기획' });
  const path = `servers/${server.id}`;
  const rename = (ctx: APIRequestContext, name: string) => ctx.patch(`${api}/${path}`, { headers, data: { name } });
  await signup(page.request);
  expect((await rename(page.request, '외부')).status()).toBe(404);
  const { code } = await post(request, `${path}/invites`, {});
  await post(page.request, 'servers/join', { code });
  expect((await rename(page.request, '멤버')).status()).toBe(403);
  for (const invalid of ['   ', '가'.repeat(101)]) expect((await rename(request, invalid)).status()).toBe(400);
  expect(await (await request.get(`${api}/servers`, { headers })).json()).toContainEqual(server);
  const updated = await rename(request, '  개발팀  ');
  expect(await updated.json()).toEqual({ id: server.id, name: '개발팀', owner_id: owner.id });
  await page.goto(`${base}/#서버/${server.id}`);
  await page.getByRole('button', { name: '서버 설정', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '서버 설정' });
  await expect(dialog.getByLabel('서버 이름')).toHaveValue('개발팀');
  await expect(dialog.getByLabel('서버 이름')).not.toBeEditable();
  await dialog.getByRole('tab', { name: '멤버·초대' }).click();
  await expect(dialog.getByText('서버 멤버 (2명)')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '초대 코드 생성' })).toHaveCount(0);
});

test('설정 탭과 키보드, 기본 채널, 직접 링크, 모바일', async ({ page }) => {
  await signup(page.request);
  const { id } = await post(page.request, 'servers', { name: '설계' });
  const path = `servers/${id}`;
  const { channels: [general] } = await (await page.request.get(`${api}/${path}`, { headers })).json();
  const channel = await post(page.request, `${path}/channels`, { name: '회의', project_id: null });
  const url = `${base}/#서버/${id}`;
  await page.goto(url);
  const open = page.getByRole('button', { name: '서버 설정', exact: true });
  await open.getByText('설계', {exact:true}).click();
  const dialog = page.getByRole('dialog', { name: '서버 설정' });
  await page.screenshot({path:'test-results/settings-1280.png'});
  const tabs = dialog.getByRole('tablist');
  const top = (await tabs.boundingBox())!.y;
  await dialog.getByLabel('서버 이름').fill('새 설계');
  await dialog.getByRole('button', { name: '이름 저장' }).click();
  await expect(dialog.getByRole('status')).toContainText('저장했습니다');
  await dialog.getByLabel('기본 채널').selectOption(channel.id);
  await dialog.getByRole('tab', { name: '서버 정보' }).press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: '멤버·초대' })).toBeFocused();
  await dialog.getByRole('button', { name: '초대 코드 생성' }).click();
  await expect(dialog.locator('code')).toHaveText(/^[a-f0-9]{32}$/);
  await dialog.getByRole('tab', { name: '프로젝트' }).click();
  await expect(dialog.getByRole('button', { name: '프로젝트 만들기' })).toBeVisible();
  expect((await tabs.boundingBox())!.y).toBe(top);
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await page.reload();
  await expect(page.locator('.tray-server-title')).toHaveText('새 설계');
  const active = page.locator('.tray-channel-btn[aria-current="page"]');
  await expect(active).toHaveText('회의');
  await page.goto(`${url}/${general.id}`);
  await expect(active).toHaveText('일반');
  await page.goto(url);
  await expect(active).toHaveText('회의');
  await page.setViewportSize({ width: 360, height: 640 });
  await page.getByRole('button', { name: '메뉴 열기', exact: true }).click();
  await open.click();
  await expect(dialog).toBeVisible();
  await page.screenshot({path:'test-results/settings-360.png'});
  for (const tab of await tabs.getByRole('tab').all()) {
    await tab.click();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await dialog.getByRole('button', { name: '서버 설정 닫기' }).click();
  await expect(open).toBeFocused();
});

test('서버 목록을 기다리는 동안 생성 폼을 표시하지 않고 보기 전환을 먼저 배치한다', async ({ page }) => {
  await signup(page.request);
  const { id } = await post(page.request, 'servers', { name: '로딩 확인' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/servers', async route => {
    await gate;
    await route.continue();
  });
  await page.goto(`${base}/#서버/${id}`, { waitUntil: 'domcontentloaded' });
  const area = page.getByRole('region', { name: '팀 작업 영역' });
  try {
    await expect(area.getByText('서버 데이터를 불러오는 중...')).toBeVisible();
    await expect(area.getByRole('heading', { name: '팀 협업 공간' })).toHaveCount(0);
  } finally {
    release();
  }
  await expect(area.locator('header > :first-child')).toHaveAttribute('aria-label', '보기 전환');
});
