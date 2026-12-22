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
