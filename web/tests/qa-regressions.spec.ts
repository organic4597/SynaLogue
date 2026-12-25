import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

test.use({ timezoneId: 'Asia/Seoul' });

function tag(): string {
  return `q${randomUUID().replace(/-/g, '').slice(0, 10)}`;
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

async function createNote(page: Page, title: string, body: string) {
  const res = await page.request.post(`${API}/notes`, {
    headers: HEADERS,
    data: { title, body, approval_required: false },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; version: number };
}

test('기본 시작 화면을 적용하고 Astryx 한글 글꼴을 Pretendard로 지정한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '시작화면 테스터');
  const pref = await page.request.patch(`${API}/me/preferences`, {
    headers: HEADERS,
    data: { start_page: '문서' },
  });
  expect(pref.ok(), await pref.text()).toBeTruthy();

  await page.goto(`${BASE}/`);
  await expect(page.getByRole('heading', { name: '문서', level: 1 })).toBeVisible();

  const bodyFont = await page
    .locator('[data-astryx-theme]')
    .first()
    .evaluate((el) => getComputedStyle(el).getPropertyValue('--font-family-body'));
  expect(bodyFont).toContain('Pretendard');
});

test('슬래시 오늘 날짜와 템플릿 날짜는 UTC가 아닌 로컬 날짜를 쓴다', async ({ page }) => {
  await page.addInitScript(() => {
    const OriginalDate = Date;
    const fixed = new OriginalDate('2026-12-22T16:30:00Z').valueOf();
    class MockDate extends OriginalDate {
      constructor(...args: [] | [string | number | Date]) {
        super(...(args.length ? args : [fixed]));
      }
      static now() {
        return fixed;
      }
    }
    window.Date = MockDate;
  });
  const username = tag();
  await signup(page.request, username, '날짜 테스터');
  const note = await createNote(page, '날짜 확인', '');

  await page.goto(`${BASE}/#문서/${note.id}`);
  const body = page.getByRole('textbox', { name: '마크다운 본문' });
  await body.click();
  await page.keyboard.type('/today');
  await page.keyboard.press('Enter');
  await expect(body).toContainText('2026-12-23');

  await page.getByTitle('템플릿 선택').click();
  await page.getByRole('button', { name: '현재 위치 삽입' }).first().click();
  await expect(body).toContainText('일시: 2026-12-23');
});

test('문서 전환 시 대기 중인 자동 저장을 먼저 flush한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '자동저장 테스터');
  const first = await createNote(page, '자동저장 원본', 'before');
  const second = await createNote(page, '다른 문서', 'other');

  await page.goto(`${BASE}/#문서/${first.id}`);
  const body = page.getByRole('textbox', { name: '마크다운 본문' });
  await body.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' 즉시 저장되어야 함');
  await expect(body).toContainText('즉시 저장되어야 함');
  await page
    .getByRole('tree', { name: '볼트 폴더 및 문서 계층' })
    .getByRole('button', { name: '다른 문서', exact: true })
    .click();

  await expect
    .poll(
      async () => {
        const res = await page.request.get(`${API}/notes/${first.id}`, { headers: HEADERS });
        const note = (await res.json()) as { body: string };
        return note.body;
      },
      { timeout: 7000 },
    )
    .toContain('즉시 저장되어야 함');
});

test('위키 링크 이동은 주소 해시와 히스토리를 갱신한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '위키링크 테스터');
  const target = await createNote(page, '연결 대상', 'target');
  const source = await createNote(page, '연결 원본', '[[연결 대상]]');

  await page.goto(`${BASE}/#문서/${source.id}`);
  await page
    .getByRole('group', { name: '보기 모드' })
    .getByText('미리보기', { exact: true })
    .click();
  await page.locator('.md-preview .md-wikilink-btn', { hasText: '연결 대상' }).click();

  await expect.poll(() => page.url()).toContain(target.id);
  await expect(page.getByRole('heading', { name: '연결 대상', level: 1 })).toBeVisible();
});

test('불러오기는 확인 후 제목과 본문을 바꾸고 내보내기 파일명은 현재 제목을 따른다', async ({
  page,
}) => {
  const username = tag();
  await signup(page.request, username, '가져오기 테스터');
  const note = await createNote(page, '원래 제목', '원래 본문');
  await page.goto(`${BASE}/#문서/${note.id}`);

  const title = page.getByRole('textbox', { name: '문서 제목', exact: true });
  const body = page.getByRole('textbox', { name: '마크다운 본문' });
  await expect(title).toHaveValue('원래 제목');

  const dialog = page.getByRole('alertdialog');
  await page.locator('.document-options summary').click();
  let chooser = page.waitForEvent('filechooser');
  await page.getByTitle('현재 문서로 마크다운 파일 불러오기').click();
  await (await chooser).setFiles({
    name: '가져온파일.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 가져온 본문\n'),
  });
  await expect(title).toHaveValue('원래 제목');
  await expect(body).toContainText('원래 본문');
  await expect(dialog).toContainText('원래 제목');
  await dialog.getByRole('button', { name: '취소' }).click();

  await page.locator('.document-options summary').click();
  chooser = page.waitForEvent('filechooser');
  await page.getByTitle('현재 문서로 마크다운 파일 불러오기').click();
  await (await chooser).setFiles({
    name: '가져온파일.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 가져온 본문\n'),
  });
  await dialog.getByRole('button', { name: '바꾸기' }).click();
  await expect(title).toHaveValue('가져온파일');
  await expect(body).toContainText('가져온 본문');

  await title.fill('바뀐 제목');
  await expect.poll(async () => {
    const res = await page.request.get(`${API}/notes/${note.id}`, { headers: HEADERS });
    return ((await res.json()) as { title: string }).title;
  }).toBe('바뀐 제목');

  await page.locator('.document-options summary').click();
  const download = page.waitForEvent('download');
  await page.getByTitle('마크다운 파일로 내보내기 (미수정 시 원본 바이트 유지)').click();
  expect((await download).suggestedFilename()).toBe('바뀐 제목.md');
});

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
  const sentRes = await a.ctx.post(`${API}/social/requests`, {
    data: { user_id: b.id },
  });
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

async function openConversation(
  page: Page,
  listName: string,
  buttonName: string,
) {
  await page.goto(`${BASE}/#대화`);
  const list = page.getByRole('group', { name: listName });
  await list.getByRole('button', { name: new RegExp(buttonName) }).first().click();
  await expect(page.getByLabel(/메시지 입력/)).toBeVisible();
}

test('대화 전환 시 초안을 대화별로 보존하고 입력창을 뷰포트 안에 유지한다', async ({ page }) => {
  const alice = await socialUser('앨리스');
  const bob = await socialUser('밥');
  await befriend(alice, bob);
  const directRes = await alice.ctx.post(`${API}/social/conversations/direct`, {
    data: { friend_id: bob.id },
  });
  expect(directRes.ok(), await directRes.text()).toBeTruthy();
  const groupRes = await alice.ctx.post(`${API}/social/conversations/group`, {
    data: { title: '초안 그룹', member_ids: [bob.id] },
  });
  expect(groupRes.ok(), await groupRes.text()).toBeTruthy();

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`${BASE}/#대화`);
  const conversationList = page.getByRole('group', { name: '대화 목록' });
  const input = page.getByLabel(/메시지 입력/);

  await conversationList.getByRole('button', { name: new RegExp(bob.displayName) }).first().click();
  await input.fill('개인 대화 초안');
  await conversationList.getByRole('button', { name: /초안 그룹/ }).first().click();
  await expect(page.getByLabel('초대 대기 목록')).toContainText(bob.displayName);
  await expect(input).toHaveValue('');
  await input.fill('그룹 대화 초안');
  await expect(input).toBeInViewport();

  await conversationList.getByRole('button', { name: new RegExp(bob.displayName) }).first().click();
  await expect(input).toHaveValue('개인 대화 초안');
  await page.reload();
  await expect(input).toHaveValue('개인 대화 초안');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(input).toBeInViewport();

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('메시지 목록은 최신 위치로 열리고 새 메시지가 있어도 입력창이 보인다', async ({ page }) => {
  const alice = await socialUser('스크롤앨리스');
  const bob = await socialUser('스크롤밥');
  await befriend(alice, bob);
  const directRes = await alice.ctx.post(`${API}/social/conversations/direct`, {
    data: { friend_id: bob.id },
  });
  const direct = (await directRes.json()) as { conversation: { id: string } };
  for (let i = 0; i < 30; i += 1) {
    const sent = await bob.ctx.post(
      `${API}/social/conversations/${direct.conversation.id}/messages`,
      {
        data: {
          body: `메시지 ${i} ${"내용 ".repeat(20)}`,
          client_msg_id: `scroll-${i}-${Date.now()}`,
          expected_audience_version: 1,
        },
      },
    );
    expect(sent.ok(), await sent.text()).toBeTruthy();
  }

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 1366, height: 768 });
  await openConversation(page, '대화 목록', bob.displayName);
  const list = page.locator('[aria-label="메시지 목록"]');
  await expect.poll(() => list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect
    .poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThan(24);
  await expect(page.getByLabel(/메시지 입력/)).toBeInViewport();

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('오프라인 전송 실패는 한국어로 안내하고 연결 후 같은 초안을 다시 보낼 수 있다', async ({
  page,
}) => {
  const alice = await socialUser('오프라인앨리스');
  const bob = await socialUser('오프라인밥');
  await befriend(alice, bob);
  const directRes = await alice.ctx.post(`${API}/social/conversations/direct`, {
    data: { friend_id: bob.id },
  });
  expect(directRes.ok(), await directRes.text()).toBeTruthy();

  await loginPage(page, alice.username);
  await openConversation(page, '대화 목록', bob.displayName);
  const input = page.getByLabel(/메시지 입력/);
  await input.fill('연결 후 재전송');
  await page.context().setOffline(true);
  await expect(page.locator('.sync-pill-text')).toHaveText('오프라인');
  await page.getByRole('button', { name: '전송', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('네트워크 연결을 확인');
  await expect(input).toHaveValue('연결 후 재전송');

  await page.context().setOffline(false);
  await expect(page.locator('[aria-label="메시지 목록"]')).toContainText('연결 후 재전송');
  await expect(input).toBeFocused();

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('문서 내 찾기 단축키는 검색 입력으로 포커스를 옮기고 Escape로 편집기에 복귀한다', async ({
  page,
}) => {
  const username = tag();
  await signup(page.request, username, '찾기포커스 테스터');
  const note = await createNote(page, '찾기 포커스', '본문 내용');
  await page.goto(`${BASE}/#문서/${note.id}`);
  const body = page.getByRole('textbox', { name: '마크다운 본문' });
  await body.click();
  await page.keyboard.press('Control+f');

  const findInput = page.getByRole('textbox', { name: '찾을 문자열' });
  await expect(findInput).toBeVisible();
  await expect(findInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(findInput).toHaveCount(0);
  await expect(body).toBeFocused();
});

test('새 문서는 현재 열람 중인 폴더에 생성한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '폴더생성 테스터');
  const note = await createNote(page, '폴더 원본', '폴더 테스트');
  const moved = await page.request.post(`${API}/catalog/notes/${note.id}/move`, {
    headers: HEADERS,
    data: { vault_path: 'QA/테스트폴더/원본.md' },
  });
  expect(moved.ok(), await moved.text()).toBeTruthy();

  await page.goto(`${BASE}/#문서/${note.id}`);
  await expect(page.getByRole('textbox', { name: '문서 제목', exact: true })).toHaveValue(
    '폴더 원본',
  );
  const createdResponse = page.waitForResponse(
    (res) => res.url().endsWith('/api/v1/notes') && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '새 문서', exact: true }).first().click();
  const createdId = ((await (await createdResponse).json()) as { id: string }).id;

  await expect(page.getByRole('navigation', { name: '문서 폴더 경로' })).toContainText(
    '테스트폴더',
  );
  await expect
    .poll(async () => {
      const res = await page.request.get(`${API}/catalog/items`, { headers: HEADERS });
      const body = (await res.json()) as {
        items?: Array<{ id: string; vault_path?: string }>;
      };
      return (body.items ?? []).find((item) => item.id === createdId)?.vault_path ?? '';
    })
    .toMatch(/^QA\/테스트폴더\/새 문서/);
});

test('통합 검색에 개인 문서 결과가 포함되고 문서로 이동한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '문서검색 테스터');
  const token = `문서검색${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const note = await createNote(page, `${token} 노트`, `본문 ${token}`);

  await page.goto(`${BASE}/#검색`);
  await page.getByLabel('검색어 입력').fill(token);
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await expect(page.locator('article').filter({ hasText: token }).first()).toBeVisible();
  await page.getByRole('link', { name: /문서 열기/ }).first().click();
  await expect.poll(() => page.url()).toContain(note.id);
});

test('정리 속성 변경 취소는 저장값을 복원하고 속성 비우기는 확인 후 삭제한다', async ({
  page,
}) => {
  const username = tag();
  await signup(page.request, username, '속성초기화 테스터');
  const note = await createNote(page, '속성 초기화 테스트', '속성 본문');
  const updated = await page.request.put(`${API}/catalog/notes/${note.id}`, {
    headers: HEADERS,
    data: {
      status: 'in_progress',
      tags: ['문서공유', 'QA테스트'],
      due_date: '2026-12-25',
    },
  });
  expect(updated.ok(), await updated.text()).toBeTruthy();

  await page.goto(`${BASE}/#정리`);
  await page.getByRole('tree', { name: '노트 폴더 계층' })
    .getByRole('treeitem', { name: /속성 초기화 테스트/ })
    .click();
  const status = page.getByRole('combobox', { name: '상태', exact: true });
  await expect(status).toHaveValue('in_progress');
  await status.selectOption('done');
  await page.getByRole('button', { name: '변경 취소', exact: true }).click();
  await expect(status).toHaveValue('in_progress');

  await page.getByRole('button', { name: '속성 비우기', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '비우기' }).click();
  await expect
    .poll(async () => {
      const res = await page.request.get(`${API}/catalog/notes/${note.id}`, {
        headers: HEADERS,
      });
      return ((await res.json()) as { status: string }).status;
    })
    .toBe('none');
});

test('친구 수락·DM·그룹 초대가 알림함에 수집된다', async () => {
  const alice = await socialUser('알림앨리스');
  const bob = await socialUser('알림밥');
  await befriend(alice, bob);

  const aliceNotifications = (await (
    await alice.ctx.get(`${API}/notifications`)
  ).json()) as { items: Array<{ kind: string; actor_id: string | null }> };
  expect(
    aliceNotifications.items.some(
      (item) => item.kind === 'friend_accept' && item.actor_id === bob.id,
    ),
  ).toBe(true);

  const directRes = await alice.ctx.post(`${API}/social/conversations/direct`, {
    data: { friend_id: bob.id },
  });
  const direct = (await directRes.json()) as { conversation: { id: string } };
  const sent = await alice.ctx.post(
    `${API}/social/conversations/${direct.conversation.id}/messages`,
    {
      data: {
        body: '알림 테스트 메시지',
        client_msg_id: `notify-${Date.now()}`,
        expected_audience_version: 1,
      },
    },
  );
  expect(sent.ok(), await sent.text()).toBeTruthy();

  const groupRes = await alice.ctx.post(`${API}/social/conversations/group`, {
    data: { title: '알림 그룹', member_ids: [bob.id] },
  });
  expect(groupRes.ok(), await groupRes.text()).toBeTruthy();

  const bobNotifications = (await (
    await bob.ctx.get(`${API}/notifications`)
  ).json()) as { items: Array<{ kind: string; title: string | null; body: string | null }> };
  expect(bobNotifications.items.some((item) => item.kind === 'message')).toBe(true);
  expect(
    bobNotifications.items.some(
      (item) => item.kind === 'group_invite' && item.title === '알림 그룹',
    ),
  ).toBe(true);

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

test('설정 탭은 화살표 키로 이동하고 roving tabindex로 포커스를 유지한다', async ({
  page,
}) => {
  const username = tag();
  await signup(page.request, username, '설정탭 테스터');
  await page.goto(`${BASE}/#설정`);
  const tablist = page.getByRole('tablist', { name: '사용자 설정 항목' });
  const profile = tablist.getByRole('tab', { name: /프로필/ });
  const appearance = tablist.getByRole('tab', { name: /화면/ });

  await profile.focus();
  await page.keyboard.press('ArrowRight');
  await expect(appearance).toBeFocused();
  await expect(appearance).toHaveAttribute('aria-selected', 'true');
});

test('정리 오늘 마감 필터는 한국 시간 날짜를 기준으로 한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '마감일 테스터');
  const note = await createNote(page, '마감일 테스트', '마감 본문');
  const kstToday = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const updated = await page.request.put(`${API}/catalog/notes/${note.id}`, {
    headers: HEADERS,
    data: { due_date: kstToday },
  });
  expect(updated.ok(), await updated.text()).toBeTruthy();

  const res = await page.request.get(`${API}/catalog/items?due=today`, {
    headers: HEADERS,
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as { items: Array<{ id: string }> };
  expect(body.items.some((item) => item.id === note.id)).toBe(true);
});

test('모바일 검색 필터와 보기 전환은 DOM에서 사라지지 않는다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '모바일검색 테스터');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#검색`);

  const tabs = page.getByRole('tablist', { name: '보기 전환' });
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole('tab', { name: '북마크' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: '검색 필터' })).toBeVisible();

  const query = page.getByRole('searchbox', { name: '검색어 입력' });
  await expect(query).toHaveAttribute('id', 'search-query-input');
  await expect(query).toHaveAttribute('name', 'q');

  await page.getByRole('button', { name: '메뉴 열기', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '전체 메뉴' })).toBeVisible();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.getByRole('tab', { name: '북마크' })).toBeVisible();
});

test('문서 검색은 Escape와 지우기 버튼으로 초기화하고 포커스를 유지한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '문서검색 테스터');
  const note = await createNote(page, '검색 대상 문서', '본문');
  await page.goto(`${BASE}/#문서/${note.id}`);

  const search = page.getByRole('searchbox', { name: '문서 검색' });
  await expect(search).toHaveAttribute('id', 'document-search-input');
  await expect(search).toHaveAttribute('name', 'q');

  await search.fill('없는 문서');
  const clear = page.getByRole('button', { name: '문서 검색어 지우기' });
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();

  await search.fill('다시 검색');
  await search.press('Escape');
  await expect(search).toHaveValue('');
});

test('편집 도구 모음은 고유한 이름을 갖고 BOM과 줄바꿈 전환을 알린다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '도구모음 테스터');
  const note = await createNote(page, '도구 모음 문서', '본문');
  await page.goto(`${BASE}/#문서/${note.id}`);
  await page.getByText('서식 및 블록 도구', { exact: true }).click();

  const toolbar = page.getByRole('toolbar', { name: '편집 도구 모음' });
  await expect(toolbar.getByRole('button', { name: '현재 줄 위로 이동', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: '현재 줄 아래로 이동', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: '현재 블록 위로 이동', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: '현재 블록 아래로 이동', exact: true })).toBeVisible();

  await toolbar.getByRole('button', { name: 'UTF-8 BOM 포함 여부 전환' }).click();
  await expect(page.getByRole('status')).toContainText('BOM을 켰습니다');
  await toolbar.getByRole('button', { name: '줄바꿈 형식 전환' }).click();
  await expect(page.getByRole('status')).toContainText('CRLF');
});

test('동일 파일명 첨부 업로드는 409로 거부하고 기존 파일을 보존한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '첨부중복 테스터');
  const note = await createNote(page, '첨부 중복 문서', '본문');
  const upload = () =>
    page.request.post(`${API}/notes/${note.id}/attachments`, {
      headers: HEADERS,
      multipart: {
        file: {
          name: 'same-name.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('같은 이름 첨부'),
        },
      },
    });

  const first = await upload();
  expect(first.ok(), await first.text()).toBeTruthy();
  const second = await upload();
  expect(second.status()).toBe(409);
  expect(await second.text()).toContain('같은 이름의 첨부파일');

  const list = await page.request.get(`${API}/notes/${note.id}/attachments`, {
    headers: HEADERS,
  });
  const body = (await list.json()) as { attachments: Array<{ filename: string }> };
  expect(body.attachments.filter((item) => item.filename === 'same-name.txt')).toHaveLength(1);
});

test('잘못된 마감일을 저장하지 않고 기존 날짜를 유지한다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '마감일검증 테스터');
  const note = await createNote(page, '마감일 검증 문서', '본문');
  const updated = await page.request.put(`${API}/catalog/notes/${note.id}`, {
    headers: HEADERS,
    data: { due_date: '2026-12-31' },
  });
  expect(updated.ok(), await updated.text()).toBeTruthy();

  await page.goto(`${BASE}/#정리`);
  await page.locator(`[data-cat-note-id="${note.id}"]`).click();
  const due = page.getByLabel('마감일', { exact: true });
  await due.fill('2026-13-99');
  await page.getByRole('button', { name: '속성 저장' }).click();
  await expect(page.getByRole('alert')).toContainText('YYYY-MM-DD');

  await page.reload();
  await page.locator(`[data-cat-note-id="${note.id}"]`).click();
  await expect(page.getByLabel('마감일', { exact: true })).toHaveValue('2026-12-31');
});

test('저장된 보기 삭제는 확인 후 실행 취소로 복원할 수 있다', async ({ page }) => {
  const username = tag();
  await signup(page.request, username, '보기삭제 테스터');
  const name = `QA 보기 ${tag()}`;
  const created = await page.request.post(`${API}/catalog/views`, {
    headers: HEADERS,
    data: { name, query_text: '', due_filter: 'all', sort_by: 'updated_desc' },
  });
  expect(created.ok(), await created.text()).toBeTruthy();

  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(`${BASE}/#정리`);
  const properties = page.getByRole('button', { name: '속성', exact: true });
  if ((await properties.getAttribute('aria-pressed')) !== 'true') await properties.click();
  await expect(properties).toHaveAttribute('aria-pressed', 'true');
  const view = page.getByRole('button', { name, exact: true });
  await expect(view).toBeVisible();

  await page.getByRole('button', { name: `${name} 삭제` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '취소' }).click();
  await expect(view).toBeVisible();

  await page.getByRole('button', { name: `${name} 삭제` }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '삭제' }).click();
  await expect(view).toHaveCount(0);
  const undo = page.getByRole('button', { name: `"${name}" 보기 복원` });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  await properties.click();
  await expect(properties).toHaveAttribute('aria-pressed', 'false');
});

test('모바일 소셜 입력 검증과 터치 대상은 44px 이상이다', async ({ page }) => {
  const alice = await socialUser('모바일앨리스');
  const bob = await socialUser('모바일밥');
  const carol = await socialUser('모바일캐롤');
  await befriend(alice, bob);
  const directRes = await alice.ctx.post(`${API}/social/conversations/direct`, {
    data: { friend_id: bob.id },
  });
  expect(directRes.ok(), await directRes.text()).toBeTruthy();

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#대화`);

  for (const locator of [
    page.locator('.recent-conversation').first(),
    page.getByRole('button', { name: '새 그룹 대화', exact: true }),
    page.getByRole('button', { name: '친구 찾기', exact: true }),
  ]) {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(43.99);
  }

  await page.getByRole('button', { name: '친구 찾기', exact: true }).click();
  const input = page.getByRole('textbox', { name: '친구 아이디 검색' });
  const submit = page.getByRole('button', { name: '요청 보내기', exact: true });

  await input.fill('없는사용자');
  await expect(submit).toBeDisabled();
  await expect(page.getByText('검색 결과에서 사용자를 선택하세요.')).toBeVisible();

  await input.fill(alice.username);
  await expect(submit).toBeDisabled();
  await expect(page.getByText('본인에게는 친구 요청을 보낼 수 없습니다.')).toBeVisible();

  await input.fill(carol.username);
  await expect(submit).toBeEnabled();

  await alice.ctx.dispose();
  await bob.ctx.dispose();
  await carol.ctx.dispose();
});

test('서버 참여 직후 이전 서버 채널로 요청하지 않는다', async ({ page }) => {
  const alice = await socialUser('서버앨리스');
  const bob = await socialUser('서버밥');
  const aName = `A채널-${tag()}`;
  const bName = `B채널-${tag()}`;

  const aServerRes = await alice.ctx.post(`${API}/servers`, { data: { name: `A-${tag()}` } });
  expect(aServerRes.ok(), await aServerRes.text()).toBeTruthy();
  const aServer = (await aServerRes.json()) as { id: string };
  const aChannelRes = await alice.ctx.post(`${API}/servers/${aServer.id}/channels`, {
    data: { name: aName, project_id: null },
  });
  expect(aChannelRes.ok(), await aChannelRes.text()).toBeTruthy();
  const aChannel = (await aChannelRes.json()) as { id: string };

  const bServerRes = await bob.ctx.post(`${API}/servers`, { data: { name: `B-${tag()}` } });
  expect(bServerRes.ok(), await bServerRes.text()).toBeTruthy();
  const bServer = (await bServerRes.json()) as { id: string };
  const bChannelRes = await bob.ctx.post(`${API}/servers/${bServer.id}/channels`, {
    data: { name: bName, project_id: null },
  });
  expect(bChannelRes.ok(), await bChannelRes.text()).toBeTruthy();
  const inviteRes = await bob.ctx.post(`${API}/servers/${bServer.id}/invites`, { data: {} });
  expect(inviteRes.ok(), await inviteRes.text()).toBeTruthy();
  const invite = (await inviteRes.json()) as { code: string };

  await loginPage(page, alice.username);
  await page.goto(`${BASE}/#서버/${aServer.id}`);
  await page.getByRole('button', { name: aName, exact: true }).click();

  const staleRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes(`/servers/${bServer.id}/channels/${aChannel.id}`)) {
      staleRequests.push(request.url());
    }
  });

  await page.goto(`${BASE}/#서버/new`);
  await page.getByRole('textbox', { name: '초대 코드 입력' }).fill(invite.code);
  await page.getByRole('button', { name: '참여', exact: true }).click();
  await page.waitForTimeout(700);
  expect(staleRequests).toEqual([]);
  await expect(page.getByRole('button', { name: bName, exact: true })).toBeVisible();

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});
test('알림함 모두 읽음 후 상단 배지가 새로고침 없이 사라진다', async ({ page }) => {
  const alice = await socialUser('알림배지앨리스');
  const bob = await socialUser('알림배지밥');
  await befriend(alice, bob);

  await loginPage(page, alice.username);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`${BASE}/#알림함`);

  const badge = page.locator('.topbar-bell-badge');
  const railBadge = page.locator('.rail-badge');
  await expect(badge).toBeVisible();
  await expect(railBadge).toBeVisible();
  await page.getByRole('button', { name: '모두 읽음', exact: true }).click();
  await expect(page.getByText('미확인 0건', { exact: true })).toBeVisible();
  await expect(badge).toHaveCount(0);
  await expect(railBadge).toHaveCount(0);

  await alice.ctx.dispose();
  await bob.ctx.dispose();
});

// 느린 기기에서처럼 다음 프레임 콜백이 React 재렌더보다 먼저 도는 순서를 만든다.
const runFramesEarly = (page: Page) =>
  page.addInitScript(() => {
    window.requestAnimationFrame = (cb) => {
      queueMicrotask(() => cb(performance.now()));
      return 0;
    };
  });

test.describe('2차 검증', () => {
  test('A11Y-003/004 컨텍스트 메뉴와 모달은 Escape 후 트리거로 포커스를 복원한다', async ({
    page,
  }) => {
    const username = tag();
    await signup(page.request, username, '컨텍스트포커스 테스터');
    const folderName = `포커스폴더-${tag()}`;
    await page.goto(`${BASE}/#정리`);
    await page.getByRole('button', { name: '새 폴더', exact: true }).click();
    await page.getByPlaceholder('새 폴더 이름').fill(folderName);
    await page.getByRole('button', { name: '확인', exact: true }).click();

    const folder = page.locator(`[data-cat-folder-path="${folderName}"]`);
    await folder.focus();
    await page.keyboard.press('Shift+F10');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(folder).toBeFocused();

    await folder.focus();
    await page.keyboard.press('Shift+F10');
    await page.getByRole('menuitem', { name: '폴더 이름 / 경로 변경' }).click();
    const dialog = page.getByRole('dialog', { name: '폴더 이름 / 경로 변경' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(folder).toBeFocused();
  });

  test('A11Y-002 첨부 삭제 확인은 포커스를 가두고 Escape로 트리거에 복귀한다', async ({
    page,
  }) => {
    const username = tag();
    await signup(page.request, username, '첨부포커스 테스터');
    const note = await createNote(page, '첨부 포커스 문서', '본문');
    const filename = 'focus.txt';
    const uploaded = await page.request.post(`${API}/notes/${note.id}/attachments`, {
      headers: HEADERS,
      multipart: {
        file: { name: filename, mimeType: 'text/plain', buffer: Buffer.from('focus') },
      },
    });
    expect(uploaded.ok(), await uploaded.text()).toBeTruthy();

    await page.goto(`${BASE}/#문서/${note.id}`);
    const remove = page.getByRole('button', { name: `${filename} 삭제`, exact: true });
    await remove.click();
    const confirm = page.getByRole('button', { name: '삭제 확인', exact: true });
    await expect(confirm).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('group', { name: `${filename} 삭제 확인` })).toHaveCount(0);
    await expect(remove).toBeFocused();
  });

  test('A11Y-005 빠른 이동을 Escape로 닫으면 열기 버튼으로 포커스가 돌아온다', async ({
    page,
  }) => {
    const username = tag();
    await signup(page.request, username, '빠른이동포커스 테스터');
    await page.goto(`${BASE}/#문서`);
    const open = page.getByRole('button', { name: '빠른 이동 열기', exact: true });
    await open.click();
    await expect(page.getByRole('dialog', { name: '빠른 이동' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '빠른 이동' })).toHaveCount(0);
    await expect(open).toBeFocused();
  });

  test('A11Y-008 북마크 토글 후에도 같은 결과의 버튼에 포커스가 남는다', async ({ page }) => {
    const alice = await socialUser('북마크포커스');
    const term = `북마크${tag()}`;
    const serverRes = await alice.ctx.post(`${API}/servers`, {
      data: { name: `검색-${tag()}` },
    });
    expect(serverRes.ok(), await serverRes.text()).toBeTruthy();
    const server = (await serverRes.json()) as { id: string };
    const channelRes = await alice.ctx.post(`${API}/servers/${server.id}/channels`, {
      data: { name: `채널-${tag()}`, project_id: null },
    });
    expect(channelRes.ok(), await channelRes.text()).toBeTruthy();
    const channel = (await channelRes.json()) as { id: string };
    const messageRes = await alice.ctx.post(
      `${API}/servers/${server.id}/channels/${channel.id}/messages`,
      { data: { body: `${term} 본문`, client_id: randomUUID() } },
    );
    expect(messageRes.ok(), await messageRes.text()).toBeTruthy();

    await runFramesEarly(page);
    await loginPage(page, alice.username);
    await page.goto(`${BASE}/#검색`);
    await page.getByRole('searchbox', { name: '검색어 입력' }).fill(term);
    await page.getByRole('button', { name: '검색', exact: true }).click();
    const add = page.getByRole('button', { name: '북마크 추가', exact: true });
    await expect(add).toBeVisible();
    await add.click();
    const remove = page.getByRole('button', { name: '북마크 해제', exact: true });
    await expect(remove).toBeVisible();
    await expect(remove).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: '북마크 추가', exact: true })).toBeFocused();

    await alice.ctx.dispose();
  });

  test('CAT-002 빈 폴더는 Delete와 확인으로 삭제할 수 있다', async ({ page }) => {
    const username = tag();
    await signup(page.request, username, '빈폴더 테스터');
    const name = `빈폴더-${tag()}`;
    await page.goto(`${BASE}/#정리`);
    await page.getByRole('button', { name: '새 폴더', exact: true }).click();
    await page.getByPlaceholder('새 폴더 이름').fill(name);
    await page.getByRole('button', { name: '확인', exact: true }).click();

    const folder = page.locator(`[data-cat-folder-path="${name}"]`);
    await expect(folder).toBeVisible();
    await folder.focus();
    await page.keyboard.press('Delete');
    await page.getByRole('alertdialog').getByRole('button', { name: '삭제' }).click();
    await expect(page.locator(`[data-cat-folder-path="${name}"]`)).toHaveCount(0);
  });

  test('CAT-009 문서 행은 태그를 두 개로 잘라내지 않는다', async ({ page }) => {
    const username = tag();
    await signup(page.request, username, '태그표시 테스터');
    const note = await createNote(page, '태그 표시 문서', '본문');
    const tags = ['알파', '베타', '감마'];
    const updated = await page.request.put(`${API}/catalog/notes/${note.id}`, {
      headers: HEADERS,
      data: { tags },
    });
    expect(updated.ok(), await updated.text()).toBeTruthy();

    await page.goto(`${BASE}/#정리`);
    const row = page.locator(`[data-cat-note-id="${note.id}"]`);
    for (const name of tags) {
      await expect(row.getByText(`#${name}`, { exact: true })).toBeVisible();
    }
  });

  test('DOC-011 변경 제안 제출 후 미제출 상태가 남지 않는다', async ({ page }) => {
    const alice = await socialUser('제안앨리스');
    const noteRes = await alice.ctx.post(`${API}/notes`, {
      data: { title: '제안 상태 문서', body: '원본', approval_required: true },
    });
    expect(noteRes.ok(), await noteRes.text()).toBeTruthy();
    const note = (await noteRes.json()) as { id: string };

    await loginPage(page, alice.username);
    await page.goto(`${BASE}/#문서/${note.id}`);
    const body = page.getByRole('textbox', { name: '마크다운 본문' });
    await body.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(' 제안 변경');
    await page.getByRole('button', { name: '변경 제안 제출', exact: true }).click();

    await expect(page.getByText('변경 없음', { exact: true })).toBeVisible();
    await expect(page.getByText('미제출 변경 있음', { exact: true })).toHaveCount(0);

    await alice.ctx.dispose();
  });

  test('DOC-048 음수 만료 시간은 한국어 인라인 오류로 안내한다', async ({ page }) => {
    const username = tag();
    await signup(page.request, username, '만료검증 테스터');
    const note = await createNote(page, '만료 검증 문서', '본문');
    await page.goto(`${BASE}/#문서/${note.id}`);
    await page.getByRole('button', { name: '공유 관리 0명', exact: true }).click();
    await page.getByLabel('사용자명', { exact: true }).fill('nobody');
    await page.getByLabel('만료 시간 (시간)', { exact: true }).fill('-1');
    await page.getByRole('button', { name: '공유 추가', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('만료 시간은 1 이상의 정수');
  });

  test('SOC-001 그룹 재초대 알림은 이전 읽음 상태와 분리된다', async () => {
    const alice = await socialUser('재초대앨리스');
    const bob = await socialUser('재초대밥');
    await befriend(alice, bob);
    const groupRes = await alice.ctx.post(`${API}/social/conversations/group`, {
      data: { title: `재초대-${tag()}`, member_ids: [bob.id] },
    });
    expect(groupRes.ok(), await groupRes.text()).toBeTruthy();
    const group = (await groupRes.json()) as { conversation: { id: string } };
    const groupId = group.conversation.id;

    const initial = (await (
      await bob.ctx.get(`${API}/notifications`)
    ).json()) as { unread_count: number; items: Array<{ kind: string; source_id: string }> };
    expect(initial.items.some((item) => item.kind === 'group_invite')).toBe(true);
    const readAll = await bob.ctx.post(`${API}/notifications/read-all`, { data: {} });
    expect(readAll.ok(), await readAll.text()).toBeTruthy();

    const left = await bob.ctx.post(`${API}/social/conversations/${groupId}/leave`);
    expect(left.ok(), await left.text()).toBeTruthy();
    const reinvite = await alice.ctx.post(`${API}/social/conversations/${groupId}/invite`, {
      data: { user_ids: [bob.id] },
    });
    expect(reinvite.ok(), await reinvite.text()).toBeTruthy();

    const after = (await (
      await bob.ctx.get(`${API}/notifications`)
    ).json()) as {
      unread_count: number;
      items: Array<{ kind: string; source_id: string; is_read: boolean }>;
    };
    const invite = after.items.find(
      (item) => item.kind === 'group_invite' && item.source_id === groupId,
    );
    expect(invite?.is_read).toBe(false);
    expect(after.unread_count).toBeGreaterThan(0);

    await alice.ctx.dispose();
    await bob.ctx.dispose();
  });
});
