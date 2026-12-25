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

  await dialog.getByRole('button', { name: '에이전트 연결', exact: true }).click();
  const connect = page.getByRole('dialog', { name: '에이전트 연결' });
  await connect.getByLabel('에이전트 이름').fill('백엔드 코더');
  await connect.getByLabel('멘션 슬러그 (@)').fill('backend_coder');
  await connect.getByLabel('실행 호스트 라벨').fill('server-101');
  for (const scope of ['채널 읽기', '메시지 작성', '1:1 작업 인계'])
    await connect.getByRole('checkbox', { name: scope }).check();
  await connect.getByRole('button', { name: '다음' }).click();
  await connect.getByRole('button', { name: '연결 코드 발급' }).click();

  const secretBox = connect.getByRole('region', { name: '일회용 에이전트 등록 코드' });
  await expect(secretBox).toBeVisible();
  const enrollCode = (await secretBox.locator('code').innerText()).trim();
  expect(enrollCode.startsWith('syna_enr_')).toBe(true);
  await expect(dialog.getByRole('region', { name: '등록된 서버 에이전트' })).toContainText(
    '@backend_coder',
  );

  await connect.getByRole('button', { name: '에이전트 연결 닫기' }).click();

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

test('서버 소유자가 아닌 일반 멤버도 사이드바 에이전트 화면과 서버 에이전트 탭에서 본인 에이전트를 등록·관리할 수 있다', async ({
  page,
  request,
}) => {
  // Owner creates server, sets quota=2, registers owner agent, creates invite
  const ownerCtx = await page.context().browser()!.newContext();
  try {
    await signup(ownerCtx.request);
    const srv = (await post(ownerCtx.request, 'servers', { name: '일반멤버 협업 서버' })) as { id: string };
    const patchRes = await ownerCtx.request.patch(`${API}/servers/${srv.id}/agent-settings`, {
      headers: HEADERS,
      data: { max_agents_per_user: 2 },
    });
    expect(patchRes.ok(), await patchRes.text()).toBe(true);
    const ownerAgent = (await post(ownerCtx.request, `servers/${srv.id}/agents`, {
      name: '오너 봇',
      slug: 'owner_bot',
      role: 'lead',
    })) as { agent: { id: string } };
    const inv = (await post(ownerCtx.request, `servers/${srv.id}/invites`, {})) as { code: string };

    // Regular member signs up and joins server
    await signup(page.request);
    await post(page.request, 'servers/join', { code: inv.code });
    const detail = (await (
      await page.request.get(`${API}/servers/${srv.id}`, { headers: HEADERS })
    ).json()) as { channels: Array<{ id: string }> };
    const generalCh = detail.channels[0];

    // 1. Member opens dedicated #에이전트 page from sidebar and registers their own agent!
    await page.goto(`${BASE}/#에이전트`);
    await expect(page.getByRole('heading', { name: '내 에이전트' })).toBeVisible();
    await page.getByRole('button', { name: '에이전트 연결', exact: true }).click();
    const connect = page.getByRole('dialog', { name: '에이전트 연결' });
    await connect.getByLabel('연결할 에이전트').selectOption('new');
    await connect.getByLabel('에이전트 이름').fill('멤버 코더');
    await page.getByLabel('멘션 슬러그 (@)').fill('member_coder');
    await page.getByLabel('실행 호스트 라벨').fill('member-laptop');
    for (const scope of ['채널 읽기', '메시지 작성'])
      await connect.getByRole('checkbox', { name: scope }).check();
    await connect.getByRole('button', { name: '다음' }).click();
    await connect.getByRole('button', { name: '연결 코드 발급' }).click();

    const secretBox = connect.getByRole('region', { name: '일회용 에이전트 등록 코드' });
    await expect(secretBox).toBeVisible();
    const memberEnrollCode = (await secretBox.locator('code').innerText()).trim();
    expect(memberEnrollCode.startsWith('syna_enr_')).toBe(true);

    await expect(connect.getByRole('button', { name: '연결 명령 복사' })).toBeVisible();
    await connect.getByRole('button', { name: '에이전트 연결 닫기' }).click();

    // Verify QHD (2560x1440) uses balanced fluid width (>= 1400px, no tiny 920px island)
    await page.setViewportSize({ width: 2560, height: 1440 });
    const qhdBox = await page.locator('.my-agents-page').boundingBox();
    expect(qhdBox!.width).toBeGreaterThanOrEqual(1400);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Verify inline edit on member's own agent
    await page.getByRole('button', { name: '편집' }).click();
    await page.getByLabel('호스트 라벨', { exact: true }).fill('member-qhd-host');
    await page.getByRole('button', { name: '저장' }).click();
    await expect(page.getByText('member-qhd-host')).toBeVisible();

    // 2. Member opens server -> clicks main "에이전트" tab directly (without opening Server Settings!)
    await page.goto(`${BASE}/#서버/${srv.id}`);
    await page.getByRole('tab', { name: /에이전트/ }).click();
    await expect(page.getByText('@member_coder')).toBeVisible();
    await expect(page.getByText('@owner_bot')).toBeVisible();

    // Member can exchange their agent token and post a message in the server channel
    const exchRes = await request.post(`${API}/agent-sessions/exchange`, {
      data: { enrollment_code: memberEnrollCode, origin_label: 'member-laptop' },
    });
    expect(exchRes.ok(), await exchRes.text()).toBe(true);
    const tok = (await exchRes.json()) as { access_token: string };

    const msgRes = await request.post(
      `${API}/servers/${srv.id}/channels/${generalCh.id}/messages`,
      {
        headers: { Authorization: `Bearer ${tok.access_token}` },
        data: { body: '일반 멤버가 등록한 에이전트 인사드립니다!', client_id: randomUUID() },
      },
    );
    expect(msgRes.ok(), await msgRes.text()).toBe(true);

    // Member CANNOT revoke owner's agent (403)
    const delOwnerAgent = await page.request.delete(
      `${API}/servers/${srv.id}/agents/${ownerAgent.agent.id}`,
      { headers: HEADERS },
    );
    expect(delOwnerAgent.status()).toBe(403);
  } finally {
    await ownerCtx.close();
  }
});
