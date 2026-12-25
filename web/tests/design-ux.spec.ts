import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

function tag(): string {
  return `d${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

async function signup(ctx: APIRequestContext, username: string, displayName: string) {
  const res = await ctx.post(`${API}/signup`, {
    headers: HEADERS,
    data: {
      username,
      display_name: displayName,
      email: `${username}@example.test`,
      password: PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string };
}

async function socialUser(prefix: string) {
  const ctx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: HEADERS });
  const username = tag();
  const displayName = `${prefix}-${username}`;
  const user = await signup(ctx, username, displayName);
  return { ctx, id: user.id, username, displayName };
}

async function befriend(
  a: { ctx: APIRequestContext; id: string },
  b: { ctx: APIRequestContext; id: string },
) {
  const sentRes = await a.ctx.post(`${API}/social/requests`, { data: { user_id: b.id } });
  expect(sentRes.ok(), await sentRes.text()).toBeTruthy();
  const sent = (await sentRes.json()) as { request: { id: string } };
  const accepted = await b.ctx.post(`${API}/social/requests/${sent.request.id}/accept`);
  expect(accepted.ok(), await accepted.text()).toBeTruthy();
}

async function loginPage(page: Page, username: string) {
  const res = await page.request.post(`${API}/login`, {
    headers: HEADERS,
    data: { email: `${username}@example.test`, password: PASSWORD },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

async function createNote(page: Page, title: string, body: string) {
  const res = await page.request.post(`${API}/notes`, {
    headers: HEADERS,
    data: { title, body, approval_required: false },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; version: number };
}

async function updateNote(
  page: Page,
  noteId: string,
  version: number,
  payload: { title: string; body: string },
) {
  const leaseRes = await page.request.post(`${API}/notes/${noteId}/edit-leases`, {
    headers: HEADERS,
    data: {},
  });
  expect(leaseRes.ok(), await leaseRes.text()).toBeTruthy();
  const lease = (await leaseRes.json()) as { id: string; fencing: number; version: number };
  const update = await page.request.put(`${API}/notes/${noteId}`, {
    headers: {
      ...HEADERS,
      'If-Match': String(version),
      'X-Edit-Lease': `${lease.id}:${lease.fencing}`,
      'Idempotency-Key': randomUUID(),
    },
    data: payload,
  });
  expect(update.ok(), await update.text()).toBeTruthy();
  await page.request.delete(`${API}/notes/${noteId}/edit-leases/${lease.id}`, {
    headers: { ...HEADERS, 'X-Edit-Lease': `${lease.id}:${lease.fencing}` },
  });
}

// 느린 기기에서처럼 다음 프레임 콜백이 React 재렌더보다 먼저 도는 순서를 만든다.
const runFramesEarly = (page: Page) =>
  page.addInitScript(() => {
    window.requestAnimationFrame = (cb) => {
      queueMicrotask(() => cb(performance.now()));
      return 0;
    };
  });

test('모바일 그룹 대화는 메시지 목록에 충분한 높이를 남기고 입력창이 보인다', async ({ page }) => {
  const alice = await socialUser('모바일대화앨리스');
  const bob = await socialUser('모바일대화밥');
  const carol = await socialUser('모바일대화캐롤');
  await befriend(alice, bob);
  await befriend(alice, carol);
  const title = `모바일 그룹 ${tag()}`;
  const groupRes = await alice.ctx.post(`${API}/social/conversations/group`, {
    data: { title, member_ids: [bob.id, carol.id] },
  });
  expect(groupRes.ok(), await groupRes.text()).toBeTruthy();

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`${BASE}/#대화`);
  await page
    .getByRole('group', { name: '대화 목록' })
    .getByRole('button', { name: new RegExp(title) })
    .click();
  const input = page.getByRole('textbox', { name: '메시지 입력' });
  await expect(input).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const messageList = page.locator('.social-message-list');
  await expect(messageList).toBeVisible();
  const listBox = await messageList.boundingBox();
  expect(listBox?.height ?? 0).toBeGreaterThanOrEqual(400);
  const composerBox = await input.boundingBox();
  expect(composerBox?.y ?? 9999).toBeGreaterThan(0);
  expect((composerBox?.y ?? 9999) + (composerBox?.height ?? 0)).toBeLessThanOrEqual(844);
  await expect(page.getByLabel('현재 참여자 목록')).toBeVisible();

  await alice.ctx.dispose();
  await bob.ctx.dispose();
  await carol.ctx.dispose();
});

test('한글 글꼴 폴백이 본문·고정폭·세리프 스택에 포함된다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '폰트폴백 테스터');
  const note = await createNote(page, '한글 글꼴 테스트', '# 제목\n\n`한글 코드`');
  await page.goto(`${BASE}/#문서/${note.id}`);

  const vars = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return {
      mono: style.getPropertyValue('--syna-font-mono'),
      serif: style.getPropertyValue('--syna-font-serif'),
      sans: style.getPropertyValue('--syna-font-sans'),
    };
  });
  expect(vars.sans).toContain('Pretendard');
  expect(vars.mono).toContain('Pretendard');
  expect(vars.serif).toContain('Pretendard');

  const codeFont = await page.locator('.md-code').first().evaluate((el) => getComputedStyle(el).fontFamily);
  expect(codeFont).toContain('JetBrains Mono');
  expect(codeFont).toContain('Pretendard');
});

test('모바일 정리 행은 제목 폭을 유지하고 빠른 메뉴를 누를 수 있다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '모바일정리 테스터');
  const note = await createNote(page, '모바일 제목 표시 테스트', '본문');
  const moved = await page.request.post(`${API}/catalog/notes/${note.id}/move`, {
    headers: HEADERS,
    data: { vault_path: `QA/모바일/모바일 제목 표시 테스트 ${tag()}.md` },
  });
  expect(moved.ok(), await moved.text()).toBeTruthy();
  const updated = await page.request.put(`${API}/catalog/notes/${note.id}`, {
    headers: HEADERS,
    data: { status: 'in_progress', tags: ['문서공유', 'QA테스트'], due_date: '2026-12-30' },
  });
  expect(updated.ok(), await updated.text()).toBeTruthy();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#정리`);
  await page.getByRole('searchbox', { name: '문서 및 폴더 검색' }).fill('모바일 제목 표시 테스트');
  const row = page.locator(`[data-cat-note-id="${note.id}"]`);
  await expect(row).toBeVisible();
  const titleBox = await row.locator('.cat-tree-name').boundingBox();
  expect(titleBox?.width ?? 0).toBeGreaterThan(40);
  const quick = row.locator('.cat-row-quick-btn');
  const quickBox = await quick.boundingBox();
  expect(quickBox?.width ?? 0).toBeGreaterThanOrEqual(43.99);
  expect(quickBox?.height ?? 0).toBeGreaterThanOrEqual(43.99);
});

test('모바일 버전 패널은 1단으로 배치되어 복원 버튼을 읽고 누를 수 있다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '모바일버전 테스터');
  const note = await createNote(page, '버전 패널 테스트', '첫 번째 본문입니다.');
  await updateNote(page, note.id, note.version, {
    title: '버전 패널 테스트',
    body: '두 번째 본문입니다. 조금 더 깁니다.',
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.locator('.document-options > summary').click();
  await page.getByRole('button', { name: '버전', exact: true }).click();
  await expect(page.getByRole('listbox', { name: '버전 목록' })).toBeVisible();
  await expect(page.getByRole('button', { name: '새 문서로 복원' })).toBeVisible();

  const grid = page.locator('.version-panel-grid');
  await expect(grid).toBeVisible();
  const columns = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns);
  expect(columns.trim().split(/\s+/)).toHaveLength(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  const restoreBox = await page.getByRole('button', { name: '새 문서로 복원' }).boundingBox();
  expect(restoreBox?.width ?? 0).toBeGreaterThanOrEqual(120);
  expect((restoreBox?.x ?? 9999) + (restoreBox?.width ?? 0)).toBeLessThanOrEqual(390);
});

test('모바일 메뉴 드로어는 Tab 포커스를 가두고 Escape로 트리거에 복귀한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '드로어포커스 테스터');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#홈`);
  const trigger = page.getByRole('button', { name: '메뉴 열기' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '전체 메뉴' });
  await expect(dialog).toBeVisible();

  for (let i = 0; i < 30; i += 1) {
    await page.keyboard.press('Tab');
    const escaped = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      return !active || !active.closest('.mobile-drawer');
    });
    expect(escaped, `Tab ${i + 1} escaped the drawer`).toBe(false);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('새 그룹 이름 입력의 접근성 이름은 카운터와 분리되어 안정적이다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '그룹라벨 테스터');
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`${BASE}/#대화`);
  await page.getByRole('button', { name: '새 그룹 대화 만들기' }).click();
  const input = page.getByRole('textbox', { name: '그룹 이름', exact: true });
  await expect(input).toBeVisible();
  await input.fill('열 글자 그룹');
  await expect(page.getByRole('textbox', { name: '그룹 이름', exact: true })).toBeVisible();
  await expect(page.locator('#new-group-title-count')).toHaveText('7/100');
});

test('320px 알림함 피드는 고정 하단 내비에 가리지 않는다', async ({ page }) => {
  const alice = await socialUser('초소형알림앨리스');
  const bob = await socialUser('초소형알림밥');
  const req = await bob.ctx.post(`${API}/social/requests`, { data: { user_id: alice.id } });
  expect(req.ok(), await req.text()).toBeTruthy();

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`${BASE}/#알림함`);
  const feed = page.getByRole('feed', { name: '알림 목록' });
  await expect(feed).toBeVisible();
  const feedBox = await feed.boundingBox();
  const navBox = await page.locator('.mobile-bottom-nav').boundingBox();
  expect(feedBox).not.toBeNull();
  expect(navBox).not.toBeNull();
  expect((feedBox?.y ?? 0) + (feedBox?.height ?? 0)).toBeLessThanOrEqual((navBox?.y ?? 0) + 1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('정리 화면 다중 필터는 활성 칩과 필터 초기화 버튼으로 한 번에 해제된다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '정리필터 테스터');
  const note = await createNote(page, '필터 초기화 대상', '본문');
  const updated = await page.request.put(`${API}/catalog/notes/${note.id}`, {
    headers: HEADERS,
    data: { status: 'done', tags: ['QA필터'], due_date: '2026-12-30' },
  });
  expect(updated.ok(), await updated.text()).toBeTruthy();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#정리`);
  await page.getByRole('combobox', { name: '상태 필터' }).selectOption('done');
  await page.getByRole('combobox', { name: '마감일 필터' }).selectOption('has_due');
  await expect(page.getByRole('button', { name: /상태: 완료/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /마감일: 마감일 있음/ })).toBeVisible();
  await page.getByRole('button', { name: '필터 초기화', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '상태 필터' })).toHaveValue('');
  await expect(page.getByRole('combobox', { name: '마감일 필터' })).toHaveValue('all');
  await expect(page.getByRole('button', { name: /상태: 완료/ })).toHaveCount(0);
});

test('긴 문서 더보기 메뉴에서 첨부·공유·수정 제안 영역으로 바로 이동한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '부가패널이동 테스터');
  const note = await createNote(page, '부가 기능 이동', '본문');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.locator('.document-options > summary').click();
  await page.getByRole('button', { name: '첨부파일로 이동' }).click();
  const attachments = page.locator('#note-attachments-section');
  await expect(attachments).toBeVisible();
  await expect.poll(() =>
    attachments.evaluate((el) => el.closest('details')?.hasAttribute('open') ?? false),
  ).toBe(true);
  await expect.poll(() =>
    attachments.evaluate((el) => document.activeElement === el),
  ).toBe(true);

  await page.locator('.document-options > summary').click();
  await page.getByRole('button', { name: '공유 관리로 이동' }).click();
  await expect.poll(() =>
    page.locator('#note-shares-section').evaluate((el) => document.activeElement === el),
  ).toBe(true);
  await page.locator('.document-options > summary').click();
  await page.getByRole('button', { name: '수정 제안으로 이동' }).click();
  await expect.poll(() =>
    page.locator('#note-proposals-section').evaluate((el) => document.activeElement === el),
  ).toBe(true);
});

test('문서 분류와 검색 보기 탭은 방향키로 이동하고 검색 결과 건수를 표시한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '탭키보드 테스터');
  const token = `탭키워드${tag()}`;
  const note = await createNote(page, `${token} 문서`, `본문 ${token}`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);

  const allTab = page.getByRole('tab', { name: /전체 \(/ });
  await allTab.focus();
  await page.keyboard.press('ArrowRight');
  const sharedTab = page.getByRole('tab', { name: /공유 \(/ });
  await expect(sharedTab).toBeFocused();
  await expect(sharedTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(allTab).toBeFocused();
  await expect(allTab).toHaveAttribute('aria-selected', 'true');

  await page.goto(`${BASE}/#검색`);
  const searchTab = page.getByRole('tab', { name: '검색', exact: true });
  await searchTab.focus();
  await page.keyboard.press('ArrowRight');
  const bookmarkTab = page.getByRole('tab', { name: '북마크', exact: true });
  await expect(bookmarkTab).toBeFocused();
  await expect(bookmarkTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(searchTab).toBeFocused();
  await page.getByRole('searchbox', { name: '검색어 입력' }).fill(token);
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await expect(page.getByText(/검색 결과 \d+건/)).toBeVisible();
});

test('알림 대화로 이동은 대상 대화와 친구 DM을 연다', async ({ page }) => {
  const alice = await socialUser('알림딥링크앨리스');
  const bob = await socialUser('알림딥링크밥');
  await befriend(alice, bob);
  const directRes = await alice.ctx.post(`${API}/social/conversations/direct`, {
    data: { friend_id: bob.id },
  });
  expect(directRes.ok(), await directRes.text()).toBeTruthy();
  const direct = (await directRes.json()) as { conversation: { id: string } };
  const sent = await bob.ctx.post(`${API}/social/conversations/${direct.conversation.id}/messages`, {
    data: {
      body: '딥링크 확인 메시지',
      client_msg_id: `deeplink-${Date.now()}`,
      expected_audience_version: 1,
    },
  });
  expect(sent.ok(), await sent.text()).toBeTruthy();

  const list = (await (await alice.ctx.get(`${API}/notifications`)).json()) as {
    items: Array<{ kind: string; link: string }>;
  };
  const messageItem = list.items.find((item) => item.kind === 'message');
  const acceptItem = list.items.find((item) => item.kind === 'friend_accept');
  expect(messageItem?.link).toBe(`#대화/${direct.conversation.id}`);
  expect(acceptItem?.link).toContain(`#대화?peer=${bob.id}`);

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#알림함`);
  await expect(page.getByRole('feed', { name: '알림 목록' })).toBeVisible();
  await page.locator(`a[href="${messageItem?.link}"]`).click();
  await expect.poll(() => page.url()).toContain(direct.conversation.id);
  await expect(page.locator('.social-conversation-header h3')).toHaveText(bob.displayName);

  await page.goto(`${BASE}/#알림함`);
  await page.locator(`a[href="${acceptItem?.link}"]`).click();
  await expect.poll(() => page.url()).toContain(direct.conversation.id);
  await expect(page.locator('.social-conversation-header h3')).toHaveText(bob.displayName);

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('알림 읽음 실패는 한국어로 안내하고 키보드 포커스를 유지한다', async ({ page }) => {
  const alice = await socialUser('알림오류앨리스');
  const bob = await socialUser('알림오류밥');
  const req = await bob.ctx.post(`${API}/social/requests`, { data: { user_id: alice.id } });
  expect(req.ok(), await req.text()).toBeTruthy();

  await runFramesEarly(page);
  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#알림함`);
  const feed = page.getByRole('feed', { name: '알림 목록' });
  await expect(feed).toBeVisible();
  const toggle = page.getByRole('button', { name: '읽음 표시' }).first();
  await toggle.focus();
  await page.route('**/api/v1/notifications/read', (route) => route.abort());
  await page.keyboard.press('Enter');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('알림 상태를 변경하지 못했습니다');
  await expect(alert).not.toContainText('Failed to fetch');
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[role="feed"]')))).toBe(true);

  // 다시 누를 수 있도록 포커스는 같은 버튼에 돌아온다.
  await expect(toggle).toBeFocused();

  await page.unroute('**/api/v1/notifications/read');
  await page.keyboard.press('Enter');
  await expect(alert).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[role="feed"]')))).toBe(true);

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('문서 목차와 링크 패널은 포커스를 받고 Escape로 닫혀 트리거에 복귀한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '패널포커스 테스터');
  const target = await createNote(page, '연결 대상', '대상');
  const note = await createNote(
    page,
    '패널 포커스 문서',
    `# 제목\n\n## 첫 섹션\n\n본문 [[${target.id}]]`,
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#문서/${note.id}`);
  const summary = page.locator('.document-options > summary');

  await summary.click();
  await page.getByRole('button', { name: /문서 목차/ }).click();
  const outline = page.locator('nav.writing-outline');
  await expect(outline).toBeVisible();
  expect(await outline.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(outline).toHaveCount(0);
  await expect(summary).toBeFocused();

  await summary.click();
  await page.getByRole('button', { name: /링크 \(/ }).click();
  const linkPanel = page.locator('.link-panel');
  await expect(linkPanel).toBeVisible();
  expect(await linkPanel.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(linkPanel).toHaveCount(0);
  await expect(summary).toBeFocused();
});
