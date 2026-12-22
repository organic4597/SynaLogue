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

async function signup(ctx: APIRequestContext, displayName: string) {
  const username = `ls${randomUUID().slice(0, 8)}`;
  return post(ctx, 'signup', {
    username,
    display_name: displayName,
    email: `${username}@example.test`,
    password: 'test-pass-long-password',
    invite: 'dev-only',
  });
}

function isoOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Loadstar Project Planning Studio: Timeline, Project Detail, Tasks, Team Workload, and Undo Toast', async ({
  page,
}) => {
  await signup(page.request, '플래닝리드');
  const meRes = await page.request.get(`${API}/me`, { headers: HEADERS });
  const me = (await meRes.json()) as { id: string; display_name: string };

  // Create a second teammate via a separate context
  const memberCtx = await page.context().browser()!.newContext();
  let memberId = '';
  try {
    await signup(memberCtx.request, '디자인팀원');
    const memberMe = (await (
      await memberCtx.request.get(`${API}/me`, { headers: HEADERS })
    ).json()) as { id: string };
    memberId = memberMe.id;

    // Owner creates server & invites member
    const srv = (await post(page.request, 'servers', { name: '로드스타 스튜디오' })) as {
      id: string;
    };
    const inv = (await post(page.request, `servers/${srv.id}/invites`, {})) as { code: string };
    await post(memberCtx.request, 'servers/join', { code: inv.code });

    // Create 3 projects with Loadstar accent colors, clients, and ship dates
    const projA = (await post(page.request, `servers/${srv.id}/projects`, {
      name: 'SynaLogue v0.8 출시',
      visibility: 'server_all',
      quota: 100 * 1_000_000,
      color: '#E86A4A',
      client: '코어 플랫폼',
      lead_id: me.id,
      start_date: isoOffset(-7),
      target_ship_date: isoOffset(12),
    })) as { id: string };

    const projB = (await post(page.request, `servers/${srv.id}/projects`, {
      name: '실시간 동기화 엔진',
      visibility: 'server_all',
      quota: 100 * 1_000_000,
      color: '#5B8DEF',
      client: '인프라팀',
      lead_id: memberId,
      start_date: isoOffset(-4),
      target_ship_date: isoOffset(20),
    })) as { id: string };

    const projC = (await post(page.request, `servers/${srv.id}/projects`, {
      name: '디자인 시스템 정교화',
      visibility: 'server_all',
      quota: 100 * 1_000_000,
      color: '#4CC38A',
      client: '프로덕트',
      lead_id: me.id,
      start_date: isoOffset(-10),
      target_ship_date: isoOffset(8),
    })) as { id: string };

    // Create standalone tasks across statuses (including 1 late task & overloaded hours)
    await post(page.request, `servers/${srv.id}/tasks`, {
      title: '간트 차트 리소스 최적화',
      project_id: projA.id,
      assignee_id: me.id,
      start_date: isoOffset(-5),
      due: isoOffset(-2), // 2 days late
      priority: 'high',
      weekly_hours: 24,
      checklist: [
        { id: 'c1', text: '주간 타임라인 뷰 계산', done: true },
        { id: 'c2', text: 'Undo 토스트 연동', done: false },
      ],
    });

    const doingTask = (await post(page.request, `servers/${srv.id}/tasks`, {
      title: '팀 워크로드 히트맵 QA',
      project_id: projA.id,
      assignee_id: me.id,
      start_date: isoOffset(-1),
      due: isoOffset(4),
      priority: 'high',
      weekly_hours: 22, // causes overload (>40h/wk with previous task)
      checklist: [
        { id: 'c3', text: '셀 클릭 드릴다운 확인', done: true },
        { id: 'c4', text: '다크모드 대비 점검', done: false },
      ],
    })) as { id: string };

    await page.request.patch(`${API}/servers/${srv.id}/tasks/${doingTask.id}`, {
      headers: HEADERS,
      data: { status: 'doing' },
    });

    const doneTask = (await post(page.request, `servers/${srv.id}/tasks`, {
      title: 'DB 스키마 마이그레이션 0021',
      project_id: projB.id,
      assignee_id: memberId,
      start_date: isoOffset(-6),
      due: isoOffset(-1),
      priority: 'low',
      weekly_hours: 10,
    })) as { id: string };

    await page.request.patch(`${API}/servers/${srv.id}/tasks/${doneTask.id}`, {
      headers: HEADERS,
      data: { status: 'done' },
    });

    await post(page.request, `servers/${srv.id}/tasks`, {
      title: '컴포넌트 토큰 다크/라이트 검수',
      project_id: projC.id,
      assignee_id: memberId,
      start_date: isoOffset(0),
      due: isoOffset(5),
      priority: 'medium',
      weekly_hours: 16,
    });

    // Navigate to server page
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/#서버/${srv.id}`);

    // Verify topbar has global + 새 작업 button & theme toggle, and sidebar has Next to ship card
    await expect(page.getByRole('button', { name: /새 작업/ })).toBeVisible();
    await expect(page.locator('.ls-next-ship-card')).toBeVisible();

    // 1. Timeline Tab (Light Mode)
    await page.getByRole('tab', { name: /타임라인/ }).click();
    await expect(page.getByText('열린 작업', { exact: true })).toBeVisible();
    await expect(page.getByText('이번 주 배정 공수', { exact: true })).toBeVisible();
    await expect(page.getByText('정상 진행 프로젝트', { exact: true })).toBeVisible();
    await expect(page.getByText('이번 주 마감', { exact: true })).toBeVisible();
    await expect(page.getByText('이번 주 팀 부하', { exact: true })).toBeVisible();

    // Shift a Gantt task bar by +1 day and verify Undo Toast appears & reverts
    const shiftBtn = page.getByRole('button', { name: /하루 미루기/ }).first();
    await shiftBtn.click();
    await expect(page.locator('.ls-undo-toast')).toBeVisible();
    await page.getByRole('button', { name: /실행 취소/ }).click();
    await expect(page.locator('.ls-undo-toast')).toBeHidden();

    // Test Topbar + 새 작업 modal creation
    await page.getByRole('button', { name: /새 작업/ }).first().click();
    await expect(page.getByRole('heading', { name: '새 작업 추가' })).toBeVisible();
    await page.getByLabel('작업 이름').fill('출시 체크리스트 최종 점검');
    await page.getByRole('button', { name: '작업 추가' }).click();
    await expect(page.getByText('출시 체크리스트 최종 점검').first()).toBeVisible();

    // Switch to Dark Mode via topbar toggle for remaining views
    await page.getByRole('button', { name: /다크 모드로 전환/ }).first().click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // 2. Project Detail View (Dark Mode) — open via Projects Hub card
    await page.getByRole('tab', { name: /프로젝트/ }).click();
    await page.locator('.ls-project-hub-title-btn', { hasText: 'SynaLogue v0.8 출시' }).click();
    await expect(page.getByRole('button', { name: /전체 프로젝트/ })).toBeVisible();
    await expect(page.getByText('진행률', { exact: true })).toBeVisible();
    await expect(page.getByText('활동 로그', { exact: true })).toBeVisible();

    // 3. Tasks Workspace (Dark Mode)
    await page.getByRole('tab', { name: /작업 · 결정/ }).click();
    await expect(page.getByText('간트 차트 리소스 최적화')).toBeVisible();
    // Toggle Board view and back to List view
    await page.getByRole('button', { name: '보드', exact: true }).click();
    await expect(page.locator('.ls-kanban-grid')).toBeVisible();
    await page.getByRole('button', { name: '리스트', exact: true }).click();

    // 4. Team Workload Heatmap (Dark Mode)
    await page.getByRole('tab', { name: /팀 리소스/ }).click();
    await expect(page.getByText('향후 2주간 부하')).toBeVisible();
    // Click a heatmap cell to open drilldown panel
    await page.locator('.ls-heat-cell').first().click();
    await expect(page.locator('.ls-drilldown')).toBeVisible();

    // Jump back to Timeline filtered by member
    await page.getByRole('button', { name: /타임라인에서 보기/ }).first().click();
    await expect(page.getByText('열린 작업', { exact: true })).toBeVisible();
  } finally {
    await memberCtx.close();
  }
});

test('서버 추가(+) 버튼 레일 배치, 프로젝트 버튼 간격, 보관함/휴지통 수동 영구 삭제 검증', async ({
  page,
}) => {
  await signup(page.request, '보관함검증');
  const srv = (await post(page.request, 'servers', { name: '레일검증 서버' })) as { id: string };
  const proj = (await post(page.request, `servers/${srv.id}/projects`, {
    name: '삭제 대상 프로젝트',
    visibility: 'server_all',
    quota: 50 * 1_000_000,
    color: '#5B8DEF',
  })) as { id: string };
  const note = (await post(page.request, 'notes', {
    title: '영구 삭제할 문서',
    body: '휴지통 이동 후 수동 삭제 테스트',
  })) as { id: string };

  // Non-archived project & non-trashed note cannot be permanently deleted (409)
  const delActiveProj = await page.request.delete(`${API}/servers/${srv.id}/projects/${proj.id}`, {
    headers: HEADERS,
  });
  expect(delActiveProj.status()).toBe(409);

  const delActiveNote = await page.request.delete(`${API}/notes/${note.id}`, {
    headers: HEADERS,
  });
  expect(delActiveNote.status()).toBe(409);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${BASE}/#서버/${srv.id}`);

  // 1. Far-left icon rail ALWAYS has server create (+); second sidebar does NOT
  const rail = page.getByRole('complementary', { name: '서버 전환 레일' });
  const tray = page.getByRole('complementary', { name: '탐색 사이드바' });
  const railAdd = rail.getByRole('link', { name: '서버 만들기 또는 참여' });
  await expect(railAdd).toBeVisible();
  await expect(tray.getByRole('button', { name: '서버 만들기 또는 참여' })).toHaveCount(0);

  // Clicking far-left rail (+) opens server creation/join modal
  await railAdd.click();
  const srvModal = page.getByRole('dialog', { name: '새 서버 만들기 또는 참여' });
  await expect(srvModal).toBeVisible();
  await srvModal.getByRole('button', { name: '닫기' }).click();
  await expect(srvModal).toHaveCount(0);

  // 2. Server Projects Hub: clean spacing between 새 프로젝트 button and project cards grid
  await page.getByRole('tab', { name: /프로젝트/ }).click();
  const newProjBtn = page.getByRole('button', { name: '새 프로젝트' });
  const grid = page.locator('.ls-projects-hub-grid');
  await expect(newProjBtn).toBeVisible();
  await expect(grid).toBeVisible();
  const btnBox = await newProjBtn.boundingBox();
  const gridBox = await grid.boundingBox();
  expect(gridBox!.y - (btnBox!.y + btnBox!.height)).toBeGreaterThanOrEqual(12);

  // 3. Archive project -> manual permanent delete via UI
  await page.getByRole('button', { name: '보관', exact: true }).click();
  await expect(page.getByRole('button', { name: '영구 삭제', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '영구 삭제', exact: true }).click();
  const delProjDialog = page.getByRole('dialog', { name: '보관된 프로젝트 영구 삭제' });
  await expect(delProjDialog).toBeVisible();
  await delProjDialog.getByRole('button', { name: '영구 삭제' }).click();
  await expect(delProjDialog).toHaveCount(0);
  await expect(page.locator('.ls-project-hub-title-btn', { hasText: '삭제 대상 프로젝트' })).toHaveCount(0);

  // 4. Move note to trash -> manual permanent delete via UI
  await post(page.request, `notes/${note.id}/trash`, { trashed: true });
  await page.goto(`${BASE}/#문서`);
  await page.getByRole('tab', { name: /휴지통/ }).click();
  await page.getByRole('button', { name: /영구 삭제할 문서/ }).first().click();
  await expect(page.getByRole('button', { name: '영구 삭제', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '영구 삭제', exact: true }).click();
  const delNoteDialog = page.getByRole('dialog', { name: '문서 영구 삭제' });
  await expect(delNoteDialog).toBeVisible();
  await delNoteDialog.getByRole('button', { name: '영구 삭제' }).click();
  await expect(delNoteDialog).toHaveCount(0);
  await expect(page.getByText('휴지통이 비어 있습니다.')).toBeVisible();
});

test('프로필 이미지 보안 업로드·EXIF/폴리글롯 제거, 확장 사용자 설정, 드롭다운 레이아웃 검증', async ({
  page,
}) => {
  await signup(page.request, '설정검증유저');

  // Helper: build a valid 1x1 PNG with injected tEXt metadata + trailing <script> polyglot
  const crc32 = (buf: Buffer) => {
    let crc = 0xffffffff;
    for (const b of buf) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
  const dirtyPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.from('Comment\0<script>alert(1)</script>')),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
    Buffer.from('<html><script>evil()</script></html>'),
  ]);

  // 1. Security rejection: SVG upload MUST be rejected (400)
  const svgRes = await page.request.post(`${API}/me/avatar`, {
    headers: HEADERS,
    multipart: {
      file: {
        name: 'evil.svg',
        mimeType: 'image/svg+xml',
        buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
      },
    },
  });
  expect(svgRes.status()).toBe(400);

  // 2. Valid PNG upload strips metadata & trailing polyglot and serves with strict security headers
  const pngRes = await page.request.post(`${API}/me/avatar`, {
    headers: HEADERS,
    multipart: {
      file: { name: 'avatar.png', mimeType: 'image/png', buffer: dirtyPng },
    },
  });
  expect(pngRes.ok(), await pngRes.text()).toBeTruthy();
  const uploaded = (await pngRes.json()) as { avatar_url: string; mime_type: string };
  expect(uploaded.mime_type).toBe('image/png');
  expect(uploaded.avatar_url).toContain('/api/v1/users/');

  const fetched = await page.request.get(`${BASE}${uploaded.avatar_url}`);
  expect(fetched.status()).toBe(200);
  expect(fetched.headers()['content-type']).toBe('image/png');
  expect(fetched.headers()['x-content-type-options']).toBe('nosniff');
  expect(fetched.headers()['content-security-policy']).toContain("default-src 'none'");
  const servedBytes = await fetched.body();
  expect(servedBytes.includes(Buffer.from('script'))).toBe(false);
  expect(servedBytes.includes(Buffer.from('tEXt'))).toBe(false);

  // 3. UI verification in User Settings: avatar image visible, uniform selects, enriched tabs persist
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${BASE}/#설정`);
  await expect(page.locator('.settings-avatar-preview img')).toBeVisible();
  await expect(page.locator('.user-avatar img')).toBeVisible();

  await page.getByRole('tab', { name: /화면 · 알림/ }).click();
  const themeSel = page.getByLabel('테마 모드');
  const densitySel = page.getByLabel('화면 밀도');
  const fontSel = page.getByLabel('인터페이스 글꼴 크기');
  const startSel = page.getByLabel('로그인 후 기본 시작 화면');
  const b1 = await themeSel.boundingBox();
  const b2 = await densitySel.boundingBox();
  const b3 = await fontSel.boundingBox();
  const b4 = await startSel.boundingBox();
  expect(Math.abs(b1!.width - b2!.width)).toBeLessThanOrEqual(2);
  expect(Math.abs(b1!.width - b3!.width)).toBeLessThanOrEqual(2);
  expect(Math.abs(b1!.width - b4!.width)).toBeLessThanOrEqual(2);
  await fontSel.selectOption('large');
  await startSel.selectOption('문서');
  await page.getByRole('button', { name: '환경설정 저장' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-font-scale', 'large');

  await page.getByRole('tab', { name: /문서 · 협업/ }).click();
  await page.getByLabel('기본 편집기 보기').selectOption('split');
  await page.getByLabel('타임라인 기본 표시 기간').selectOption('2');
  await page.getByLabel('일일 기본 근무시간 (시간)').fill('7.5');
  await page.getByRole('button', { name: '문서·협업 설정 저장' }).click();
  await expect(page.getByText('문서 편집기 및 협업 환경설정을 서버에 저장했습니다.')).toBeVisible();

  // Delete avatar via UI
  await page.getByRole('tab', { name: /^프로필$/ }).click();
  await page.getByRole('button', { name: '이미지 삭제' }).click();
  await expect(page.locator('.settings-avatar-preview img')).toHaveCount(0);

  // 4. Support page dropdown width & non-clipped left edge
  await page.goto(`${BASE}/#지원`);
  const supportSelect = page.locator('#support-note-select');
  await expect(supportSelect).toBeVisible();
  const supBox = await supportSelect.boundingBox();
  expect(supBox!.width).toBeLessThanOrEqual(420);
  const scrollBox = await page.locator('.support-workspace > section.scroll').boundingBox();
  expect(supBox!.x - scrollBox!.x).toBeGreaterThanOrEqual(16);

  // 5. Revoked agent disappears immediately from both server list and /me/agents and slug can be reused
  const agSrv = (await post(page.request, 'servers', { name: '에이전트회수검증' })) as { id: string };
  const createdAg = (await post(page.request, `servers/${agSrv.id}/agents`, {
    name: '임시 봇',
    slug: 'temp_bot',
    role: 'assistant',
  })) as { agent: { id: string } };
  const revRes = await page.request.delete(
    `${API}/servers/${agSrv.id}/agents/${createdAg.agent.id}`,
    { headers: HEADERS },
  );
  expect(revRes.ok(), await revRes.text()).toBeTruthy();

  const srvAgentsAfter = (await (
    await page.request.get(`${API}/servers/${agSrv.id}/agents`, { headers: HEADERS })
  ).json()) as Array<{ id: string }>;
  expect(srvAgentsAfter.some((a) => a.id === createdAg.agent.id)).toBe(false);

  const myAgentsAfter = (await (
    await page.request.get(`${API}/me/agents`, { headers: HEADERS })
  ).json()) as { agents: Array<{ id: string }> };
  expect(myAgentsAfter.agents.some((a) => a.id === createdAg.agent.id)).toBe(false);

  // Re-registering the same slug succeeds cleanly
  const recreatedAg = (await post(page.request, `servers/${agSrv.id}/agents`, {
    name: '재등록 봇',
    slug: 'temp_bot',
    role: 'assistant',
  })) as { agent: { id: string } };
  expect(recreatedAg.agent.id).not.toBe(createdAg.agent.id);
});

test('v0.8.2: 문서 열람 시 잠금 미발생, 첫 수정 시 지연 잠금, 무변경 저장 시 버전 유지', async ({ browser, page }) => {
  await signup(page.request, 'v082 테스터');

  // Create a note via API (version 1)
  const created = (await post(page.request, 'notes', {
    title: '열람잠금테스트',
    body: '초기 본문 내용',
  })) as { id: string; title: string; body: string; version: number };
  expect(created.version).toBe(1);

  // 1. Direct API PUT with identical title & body must NOT increment version or create a duplicate note_version
  const leaseRes = await page.request.post(`${API}/notes/${created.id}/edit-leases`, {
    headers: HEADERS,
    data: {},
  });
  expect(leaseRes.ok(), await leaseRes.text()).toBeTruthy();
  const lease = (await leaseRes.json()) as { id: string; fencing: number };

  const noopPut = await page.request.put(`${API}/notes/${created.id}`, {
    headers: {
      ...HEADERS,
      'If-Match': '1',
      'X-Edit-Lease': `${lease.id}:${lease.fencing}`,
      'Idempotency-Key': 'v082-noop-save-1',
    },
    data: { title: '열람잠금테스트', body: '초기 본문 내용' },
  });
  expect(noopPut.ok(), await noopPut.text()).toBeTruthy();
  const noopBody = (await noopPut.json()) as { version: number };
  expect(noopBody.version).toBe(1);

  const versionsAfterNoop = (await (
    await page.request.get(`${API}/notes/${created.id}/versions`, { headers: HEADERS })
  ).json()) as Array<{ version: number }>;
  expect(versionsAfterNoop.map((v) => v.version)).toEqual([1]);

  // Release the API test lease before UI checks
  await page.request.delete(`${API}/notes/${created.id}/edit-leases/${lease.id}`, {
    headers: { ...HEADERS, 'X-Edit-Lease': `${lease.id}:${lease.fencing}` },
  });

  // 2. Opening a note in UI must NOT acquire an edit lease
  const leaseRequests: string[] = [];
  const putRequests: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes(`/notes/${created.id}/edit-leases`)) {
      leaseRequests.push(req.url());
    }
    if (req.method() === 'PUT' && req.url().endsWith(`/notes/${created.id}`)) {
      putRequests.push(req.url());
    }
  });

  await page.goto(`${BASE}/#문서`);
  await page.getByText('열람잠금테스트').first().click();
  await expect(page.locator('.cm-content').first()).toContainText('초기 본문 내용');
  await expect(page.getByText('열람 중', { exact: true })).toBeVisible();
  await page.waitForTimeout(400);
  expect(leaseRequests.length).toBe(0);

  // Clicking inside editor to read/select must still NOT acquire a lease
  await page.locator('.cm-content').first().click();
  await page.waitForTimeout(300);
  expect(leaseRequests.length).toBe(0);

  // 3. Clicking 저장 without edits must NOT bump version, acquire lease, or send PUT
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('변경된 내용이 없습니다 (v1).')).toBeVisible();
  expect(leaseRequests.length).toBe(0);
  expect(putRequests.length).toBe(0);

  // 4. Second tab opening the exact same note while Tab 1 is viewing must NOT see any lock failure
  const page2 = await page.context().newPage();
  await page2.goto(`${BASE}/#문서`);
  await page2.getByText('열람잠금테스트').first().click();
  await expect(page2.locator('.cm-content').first()).toContainText('초기 본문 내용');
  await expect(page2.getByText('편집 잠금 획득 실패')).toHaveCount(0);
  await expect(page2.getByText('열람 중', { exact: true })).toBeVisible();

  // 5. Starting to edit even 1 character in Tab 1 lazily acquires edit lease & saves v2
  await page.locator('.cm-content').first().click();
  await page.keyboard.insertText(' 추가');
  await expect.poll(() => leaseRequests.length, { timeout: 5000 }).toBe(1);
  await expect(page.getByText(/잠금 활성/)).toBeVisible({ timeout: 5000 });
  await expect
    .poll(
      async () => {
        const list = (await (await page.request.get(`${API}/notes`, { headers: HEADERS })).json()) as Array<{
          id: string;
          version: number;
        }>;
        return list.find((n) => n.id === created.id)?.version;
      },
      { timeout: 8000 },
    )
    .toBe(2);

  // 6. Manual 저장 when clean releases the lease cleanly so Tab 2 can edit without lock conflict
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('열람 중', { exact: true })).toBeVisible({ timeout: 5000 });

  await page2.reload();
  await page2.getByText('열람잠금테스트').first().click();
  await page2.locator('.cm-content').first().click();
  await page2.keyboard.insertText(' 탭2');
  await expect(page2.getByText(/잠금 활성/)).toBeVisible({ timeout: 5000 });
  await expect(page2.getByText('편집 잠금 획득 실패')).toHaveCount(0);

  await page2.close();
  void browser;
});

test('v0.9.1: 옵시디언 파일 탐색기, 양끝 드래그 너비 조절, 더보기 간소화, 코드 블록 스타일 검증', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signup(page.request, '트리테스터');
  const noteA = (await post(page.request, 'notes', {
    title: '루트문서A',
    body: [
      '# 루트 본문',
      '내용이 지연 로드되어야 합니다.',
      '',
      '```ts',
      'const greeting = "hello";',
      'console.log(greeting);',
      '```',
      '',
      '```',
      'plain block line',
      '```',
    ].join('\n'),
  })) as { id: string; title: string; body: string; version: number };

  // 1. ?summary=1 omits body and sets body_loaded=false; full GET returns body
  const sumRes = await page.request.get(`${API}/notes?summary=1`, { headers: HEADERS });
  expect(sumRes.ok(), await sumRes.text()).toBeTruthy();
  const sumList = (await sumRes.json()) as Array<{ id: string; body: string; body_loaded: boolean }>;
  const sumA = sumList.find((n) => n.id === noteA.id);
  expect(sumA).toBeDefined();
  expect(sumA!.body).toBe('');
  expect(sumA!.body_loaded).toBe(false);

  const fullRes = await page.request.get(`${API}/notes/${noteA.id}`, { headers: HEADERS });
  expect(fullRes.ok(), await fullRes.text()).toBeTruthy();
  const fullA = (await fullRes.json()) as { body: string; body_loaded: boolean };
  expect(fullA.body).toContain('지연 로드되어야 합니다.');
  expect(fullA.body_loaded).toBe(true);

  // 2. UI renders borderless .vault-tree-row items and lazy-loads body cleanly
  await page.goto(`${BASE}/#문서`);
  const row = page.locator(`.vault-tree-file[data-vault-note-id="${noteA.id}"]`);
  await expect(row).toBeVisible();
  const borderWidth = await row.evaluate((el) => getComputedStyle(el).borderTopWidth);
  expect(borderWidth).toBe('0px');
  await row.click();
  await expect(page.locator('.cm-content').first()).toContainText('지연 로드되어야 합니다.');

  // 3. 더보기 menu must NOT contain 글꼴 or 넓은 너비
  const moreSummary = page.locator('.document-options > summary');
  await moreSummary.click();
  const menu = page.locator('.document-options-menu');
  await expect(menu).toBeVisible();
  await expect(menu).not.toContainText('글꼴');
  await expect(menu).not.toContainText('넓은 너비');
  await expect(menu).not.toContainText('표준 너비');
  await moreSummary.click();

  // 4. Left & right edge drag handles resize .writing-page width
  const writingPage = page.locator('.writing-page').first();
  const rightHandle = writingPage.locator('.doc-resize-handle.is-right');
  const leftHandle = writingPage.locator('.doc-resize-handle.is-left');
  await expect(leftHandle).toBeVisible();
  await expect(rightHandle).toBeVisible();

  const beforeBox = await writingPage.boundingBox();
  const handleBox = await rightHandle.boundingBox();
  expect(beforeBox).not.toBeNull();
  expect(handleBox).not.toBeNull();

  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + 80);
  await page.mouse.down();
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 + 60, handleBox!.y + 80, { steps: 6 });
  await page.mouse.up();

  const afterBox = await writingPage.boundingBox();
  expect(afterBox!.width).toBeGreaterThan(beforeBox!.width + 40);

  // Double-click resets back to default width
  await rightHandle.dblclick();
  await expect
    .poll(async () => {
      const box = await writingPage.boundingBox();
      return box ? Math.abs(box.width - beforeBox!.width) : 999;
    })
    .toBeLessThan(8);

  // 5. Fenced code blocks are styled in BOTH Edit mode (Live Preview) and Preview mode
  const liveCodeBlocks = page.locator('.cm-live-code');
  await expect(liveCodeBlocks).toHaveCount(2);
  await expect(liveCodeBlocks.first().locator('.cm-live-code-lang')).toHaveText('TypeScript');
  await expect(liveCodeBlocks.nth(1).locator('.cm-live-code-lang')).toHaveText('TEXT');
  const liveBg = await liveCodeBlocks
    .first()
    .locator('.cm-live-code-pre')
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(liveBg).not.toBe('rgba(0, 0, 0, 0)');

  // Preview mode code block styling
  await page.getByRole('button', { name: '미리보기', exact: true }).click();
  const previewBlocks = page.locator('.md-preview .md-code-block');
  await expect(previewBlocks).toHaveCount(2);
  await expect(previewBlocks.first().locator('.md-code-lang')).toHaveText('TypeScript');
  await expect(previewBlocks.first().locator('.tok-keyword')).toHaveCount(1);
});

test('v0.9.2: 옵시디언 임베드·위키링크 바로가기·중복 생성 방지·표 100% 너비 및 HTML no-cache 검증', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await signup(page.request, '링크테스터');

  // Verify index.html sends Cache-Control: no-cache
  const rootRes = await page.request.get(`${BASE}/`);
  expect(rootRes.headers()['cache-control']).toBe('no-cache');

  const todoNote = (await post(page.request, 'notes', {
    title: '할 일',
    body: '# 전체 할 일\n기존 할 일 문서 본문입니다.',
  })) as { id: string };
  const wakeNote = (await post(page.request, 'notes', {
    title: '2026-07-16-전화AI-웨이크',
    body: '# 전화 AI + 웨이크\n기존 계획서 본문입니다.',
  })) as { id: string };
  const startNote = (await post(page.request, 'notes', {
    title: '시작하기',
    body: '# 시작하기\n폴더 안내 문서입니다.',
  })) as { id: string };
  const layoutNote = (await post(page.request, 'notes', {
    title: 'wiki-folder-layout',
    body: '# 폴더 규약\n에이전트 폴더 규약입니다.',
  })) as { id: string };

  const homeBody = [
    '# 🏠 Home',
    '',
    '## 🚧 프로젝트',
    '![[Projects.base]]',
    '',
    '## ✅ 열린 할 일',
    '[[00-홈/할 일|전체 할 일 모아보기]]',
    '```dataview',
    'TASK',
    'WHERE !completed',
    '  AND !contains(file.path, "99-관리/")',
    'SORT file.mtime DESC',
    'LIMIT 15',
    '```',
    '',
    '## 표 테스트',
    '| 무엇을 | 어디 |',
    '|--------|------|',
    '| **전화 AI + 웨이크 계획서** | [[01-프로젝트/입력·음성·기기/전화 AI/2026-07-16-전화AI-웨이크]] |',
    '| 사람용 폴더 안내 | [[00-홈/기존안내/시작하기]] |',
    '| 에이전트용 폴더 규약 (참고) | [[03-자료/지식/concepts/hermes-ops/wiki-folder-layout]] |',
  ].join('\n');

  const homeNote = (await post(page.request, 'notes', {
    title: 'Home.md',
    body: homeBody,
  })) as { id: string };
  void startNote;
  void layoutNote;

  const initialCount = (
    (await (await page.request.get(`${API}/notes?summary=1`, { headers: HEADERS })).json()) as unknown[]
  ).length;

  await page.goto(`${BASE}/#문서`);
  await page.locator(`.vault-tree-file[data-vault-note-id="${homeNote.id}"]`).click();
  await expect(page.locator('.cm-content').first()).toContainText('프로젝트');

  // 1. Edit mode: ![[Projects.base]] renders as clean .md-embed-chip (no dangling !), alias shows only label
  const editEmbed = page.locator('.cm-content .md-embed-chip').first();
  await expect(editEmbed).toBeVisible();
  await expect(editEmbed.locator('.md-embed-badge')).toHaveText('BASE');
  await expect(editEmbed.locator('.md-embed-label')).toHaveText('Projects.base');

  const editWiki = page.locator('.cm-content .md-wikilink-btn', { hasText: '전체 할 일 모아보기' });
  await expect(editWiki).toBeVisible();
  await expect(editWiki).not.toContainText('00-홈/');

  // 2. Edit mode table fills 100% of .cm-live-table-wrap (zero trailing right gap)
  const liveTableGap = await page.evaluate(() => {
    const wrap = document.querySelector('.cm-live-table-wrap') as HTMLElement | null;
    const tbl = document.querySelector('.cm-live-table') as HTMLElement | null;
    if (!wrap || !tbl) return 999;
    return Math.abs(wrap.clientWidth - tbl.getBoundingClientRect().width);
  });
  expect(liveTableGap).toBeLessThanOrEqual(2);

  // Capture AFTER Edit screenshot if requested
  if (process.env.CAPTURE_AFTER_SHOTS === '1') {
    await page.locator('.writing-page').first().screenshot({ path: '/tmp/home-edit-after.png' });
  }

  // 3. Clicking wikilink in Edit mode navigates directly to existing note without duplicating
  await editWiki.click();
  await expect(page.locator('.cm-content').first()).toContainText('기존 할 일 문서 본문입니다.');
  await expect(page.locator(`.vault-tree-file[data-vault-note-id="${todoNote.id}"]`)).toHaveClass(/is-selected/);

  // Navigate back to Home.md and click wikilink INSIDE the live table
  await page.locator(`.vault-tree-file[data-vault-note-id="${homeNote.id}"]`).click();
  await expect(page.locator('.cm-live-table')).toBeVisible();
  await page.locator('.cm-live-table .md-wikilink-btn', { hasText: '2026-07-16-전화AI-웨이크' }).click();
  await expect(page.locator('.cm-content').first()).toContainText('기존 계획서 본문입니다.');
  await expect(page.locator(`.vault-tree-file[data-vault-note-id="${wakeNote.id}"]`)).toHaveClass(/is-selected/);

  // 4. Preview mode checks: zero broken <img>, full-width table, compact link height, no duplicate on click
  await page.locator(`.vault-tree-file[data-vault-note-id="${homeNote.id}"]`).click();
  await page.getByRole('button', { name: '미리보기', exact: true }).click();
  await expect(page.locator('.md-preview')).toBeVisible();
  const previewOverflow = await page.locator('.md-preview').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { overflowY: cs.overflowY, maxHeight: cs.maxHeight };
  });
  expect(previewOverflow.overflowY).toBe('visible');
  expect(previewOverflow.maxHeight).toBe('none');
  await expect(page.locator('.md-preview img')).toHaveCount(0);
  await expect(page.locator('.md-preview .md-embed-chip').first()).toContainText('Projects.base');

  const previewTableGap = await page.evaluate(() => {
    const wrap = document.querySelector('.md-preview .md-table-wrap') as HTMLElement | null;
    const tbl = document.querySelector('.md-preview .md-preview-table') as HTMLElement | null;
    if (!wrap || !tbl) return 999;
    return Math.abs(wrap.clientWidth - tbl.getBoundingClientRect().width);
  });
  expect(previewTableGap).toBeLessThanOrEqual(2);

  const previewWiki = page.locator('.md-preview .md-wikilink-btn', { hasText: '전체 할 일 모아보기' });
  const linkBox = await previewWiki.boundingBox();
  expect(linkBox).not.toBeNull();
  expect(linkBox!.height).toBeLessThan(34);

  if (process.env.CAPTURE_AFTER_SHOTS === '1') {
    await page.locator('.writing-page').first().screenshot({ path: '/tmp/home-preview-after.png' });
  }

  // Clicking ![[Projects.base]] must NOT create a duplicate note
  await page.locator('.md-preview .md-embed-chip').first().click();
  // Clicking wikilink in Preview must open existing note, NOT create a duplicate
  await previewWiki.click();
  await expect(page.locator('.md-preview')).toContainText('기존 할 일 문서 본문입니다.');

  const finalCount = (
    (await (await page.request.get(`${API}/notes?summary=1`, { headers: HEADERS })).json()) as unknown[]
  ).length;
  expect(finalCount).toBe(initialCount);
});

test('v0.9.3: 2번째 사이드바 드래그 너비 조절 및 정리 탭 넓은 폴더 트리·드래그 이동·우클릭 수정 검증', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await signup(page.request, '정리테스터');

  const n1 = (await post(page.request, 'notes', {
    title: '기획초안',
    body: '# 기획초안\n본문입니다.',
  })) as { id: string };
  const n2 = (await post(page.request, 'notes', {
    title: '회의메모',
    body: '# 회의메모\n본문입니다.',
  })) as { id: string };

  // Move n2 into a folder via API so the folder exists in tree
  const mvRes = await page.request.post(`${API}/catalog/notes/${n2.id}/move`, {
    headers: HEADERS,
    data: { vault_path: '01-프로젝트/회의메모.md' },
  });
  expect(mvRes.ok(), await mvRes.text()).toBeTruthy();

  await page.goto(`${BASE}/#정리`);
  await expect(page.getByRole('heading', { name: '정리', level: 1 })).toBeVisible();

  // 1. 2nd sidebar drag-to-resize handle widens sidebar & double-click resets
  const sidebar = page.locator('.context-sidebar');
  const sbHandle = sidebar.locator('.sidebar-resize-handle');
  await expect(sbHandle).toBeVisible();
  const sbBefore = await sidebar.boundingBox();
  const hBox = await sbHandle.boundingBox();
  expect(sbBefore).not.toBeNull();
  expect(hBox).not.toBeNull();

  await page.mouse.move(hBox!.x + hBox!.width / 2, hBox!.y + 120);
  await page.mouse.down();
  await page.mouse.move(hBox!.x + hBox!.width / 2 + 80, hBox!.y + 120, { steps: 6 });
  await page.mouse.up();
  const sbAfter = await sidebar.boundingBox();
  expect(sbAfter!.width).toBeGreaterThan(sbBefore!.width + 50);

  await sbHandle.dblclick();
  await expect
    .poll(async () => {
      const box = await sidebar.boundingBox();
      return box ? Math.abs(box.width - 240) : 999;
    })
    .toBeLessThan(8);

  // 2. 정리 tab renders borderless wide folder tree (no individual boxes)
  const fileRow = page.locator(`.cat-tree-row[data-cat-note-id="${n1.id}"]`);
  const folderRow = page.locator('.cat-tree-row[data-cat-folder-path="01-프로젝트"]');
  await expect(fileRow).toBeVisible();
  await expect(folderRow).toBeVisible();
  const rowBorder = await fileRow.evaluate((el) => getComputedStyle(el).borderTopWidth);
  expect(rowBorder).toBe('0px');

  // 3. Drag-and-drop file onto folder moves vault_path cleanly
  await fileRow.dragTo(folderRow);
  await expect(page.getByText(/"01-프로젝트"로 이동했습니다/)).toBeVisible({ timeout: 5000 });

  // Verify moved note is inside 01-프로젝트 via API
  const afterItems = (await (await page.request.get(`${API}/catalog/items`, { headers: HEADERS })).json()) as {
    items: Array<{ id: string; vault_path?: string | null }>;
  };
  const movedN1 = afterItems.items.find((x) => x.id === n1.id);
  expect(movedN1?.vault_path).toBe('01-프로젝트/기획초안.md');

  // 4. Right-click context menu on file renames note cleanly
  await expect(fileRow).toBeVisible();
  await fileRow.click({ button: 'right' });
  const ctx = page.locator('.cat-ctx-menu');
  await expect(ctx).toBeVisible();
  await ctx.getByRole('menuitem', { name: '이름 변경' }).click();
  const modalInput = page.locator('.cat-modal input');
  await expect(modalInput).toBeVisible();
  await modalInput.fill('기획최종안');
  await page.locator('.cat-modal button[type="submit"]').click();
  await expect(page.getByText(/"기획최종안"\(으\)로 변경했습니다/)).toBeVisible({ timeout: 5000 });

  // 5. Right-click folder rename moves subtree cleanly
  await folderRow.click({ button: 'right' });
  await page.locator('.cat-ctx-menu').getByRole('menuitem', { name: '폴더 이름 / 경로 변경' }).click();
  await page.locator('.cat-modal input').fill('01-핵심프로젝트');
  await page.locator('.cat-modal button[type="submit"]').click();
  await expect(page.locator('.cat-tree-row[data-cat-folder-path="01-핵심프로젝트"]')).toBeVisible({ timeout: 5000 });
});
