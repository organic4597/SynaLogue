import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };

async function post(ctx: APIRequestContext, path: string, data: object) {
  const res = await ctx.post(`${API}/${path}`, { headers: HEADERS, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function signup(ctx: APIRequestContext) {
  const username = `agui${randomUUID().slice(0, 8)}`;
  return post(ctx, 'signup', {
    username,
    display_name: `에이전트UI ${username}`,
    email: `${username}@example.test`,
    password: 'test-pass-long-password',
    invite: 'dev-only',
  });
}

test('에이전트 설정 탭, 내 에이전트 목록, 채팅 배지, 1:1 인계 UI 및 OAuth 2.1 동의 화면 E2E', async ({
  page,
  request,
}) => {
  await signup(page.request);
  const srv = (await post(page.request, 'servers', { name: '에이전트 UI 테스트' })) as {
    id: string;
  };
  const detail = (await (
    await page.request.get(`${API}/servers/${srv.id}`, { headers: HEADERS })
  ).json()) as { channels: Array<{ id: string }> };
  const generalCh = detail.channels[0];

  // 1. Open Server Settings -> 에이전트 tab & register an agent
  await page.goto(`${BASE}/#서버/${srv.id}`);
  await page.getByRole('button', { name: '서버 설정', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '서버 설정' });
  await dialog.getByRole('tab', { name: '에이전트' }).click();

  await dialog.getByLabel('계정당 최대 에이전트 수').fill('4');
  await dialog.getByRole('button', { name: '정책 저장' }).click();
  await expect(dialog.getByRole('status')).toContainText('저장했습니다');

  await dialog.getByLabel('에이전트 이름').fill('백엔드 코더');
  await dialog.getByLabel('멘션 슬러그 (@)').fill('backend_coder');
  await dialog.getByLabel('실행 호스트 라벨').fill('server-101');
  await dialog.getByRole('button', { name: '에이전트 등록 및 코드 발급' }).click();

  const secretBox = dialog.getByRole('region', { name: '일회용 에이전트 등록 코드' });
  await expect(secretBox).toBeVisible();
  const enrollCode = (await secretBox.locator('code').innerText()).trim();
  expect(enrollCode.startsWith('syna_enr_')).toBe(true);
  await expect(dialog.getByRole('region', { name: '등록된 서버 에이전트' })).toContainText(
    '@backend_coder',
  );

  // Close settings dialog
  await dialog.getByRole('button', { name: '서버 설정 닫기' }).click();

  // 2. Check Account Profile Popover -> 내 연결 에이전트 directory
  await page.getByRole('button', { name: '프로필 및 용량 메뉴' }).click();
  const profileDialog = page.getByRole('dialog', { name: '계정 및 용량' });
  await expect(profileDialog).toContainText('내 연결 에이전트');
  await expect(profileDialog).toContainText('@backend_coder');
  await page.keyboard.press('Escape');

  // 3. Exchange token & post agent message -> verify Agent Badge renders in chat
  const exchRes = await request.post(`${API}/agent-sessions/exchange`, {
    data: { enrollment_code: enrollCode, origin_label: 'server-101' },
  });
  expect(exchRes.ok(), await exchRes.text()).toBe(true);
  const tok = (await exchRes.json()) as { access_token: string };

  const agentMsgRes = await request.post(
    `${API}/servers/${srv.id}/channels/${generalCh.id}/messages`,
    {
      headers: { Authorization: `Bearer ${tok.access_token}` },
      data: { body: '백엔드 API 마이그레이션 검증 완료했습니다.', client_id: randomUUID() },
    },
  );
  expect(agentMsgRes.ok(), await agentMsgRes.text()).toBe(true);
  const agentMsg = (await agentMsgRes.json()) as { id: string };

  await page.reload();
  await expect(page.getByText('백엔드 API 마이그레이션 검증 완료했습니다.')).toBeVisible();
  await expect(page.getByText('에이전트 · @backend_coder · developer')).toBeVisible();

  // 4. Create task & hand off 1:1 to @backend_coder in Tasks tab
  await post(page.request, `servers/${srv.id}/tasks`, {
    title: '배포 전 스모크 체크',
    channel_id: generalCh.id,
    message_id: agentMsg.id,
  });

  await page.reload();
  await page.getByRole('tab', { name: /작업/ }).click();
  await expect(page.getByText('배포 전 스모크 체크')).toBeVisible();
  await page.getByRole('button', { name: '에이전트에게 1:1 인계' }).click();
  await page.getByLabel('인계 지시 내용').fill('실서버 배포 전 헬스체크 결과를 요약해 주세요.');
  await page.getByRole('button', { name: '인계 전달' }).click();

  await expect(page.getByText('대기 중')).toBeVisible();
  await expect(page.getByText('실서버 배포 전 헬스체크 결과를 요약해 주세요.')).toBeVisible();
  await page.getByRole('button', { name: '취소' }).click();
  await expect(page.getByText('취소됨')).toBeVisible();

  // 5. OAuth 2.1 PKCE Consent Screen (/oauth/authorize -> /#에이전트인증?...)
  await page.goto(
    `${BASE}/oauth/authorize?client_id=chatgpt-remote-mcp&redirect_uri=${encodeURIComponent(
      'http://127.0.0.1:43999/callback',
    )}&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256&state=st-ui-1&scope=chat:read+handoff`,
  );
  await expect(page.getByRole('heading', { name: '외부 에이전트 MCP 접근 승인' })).toBeVisible();
  await expect(page.getByText('chatgpt-remote-mcp')).toBeVisible();
  await expect(page.getByLabel('권한을 부여할 내 에이전트 선택')).toContainText('@backend_coder');

  // Verify zero horizontal overflow at mobile 360px on OAuth consent screen
  await page.setViewportSize({ width: 360, height: 640 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
});
