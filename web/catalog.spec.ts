import { expect, request, test, type APIRequestContext } from '@playwright/test';

const BASE_URL = 'http://127.0.0.1:39743/api/v1/';
const HEADERS = { 'X-SynaLogue': '1' };

async function createAuthedUser(prefix: string) {
  const ctx = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: HEADERS,
  });
  const rand = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const username = `${prefix}${rand}`.toLowerCase().slice(0, 24);
  const res = await ctx.post('signup', {
    data: {
      email: `${username}@example.test`,
      username,
      display_name: `사용자_${prefix}`,
      password: 'test-pass-long-password',
      invite: 'dev-only',
    },
  });
  expect(res.status(), await res.text()).toBeLessThan(300);
  const body = (await res.json()) as { id: string };
  expect(body.id).toBeTruthy();
  return { ctx, userId: body.id, username };
}

async function createNote(ctx: APIRequestContext, title: string, body = '테스트 본문') {
  const res = await ctx.post('notes', {
    data: { title, body, approval_required: false },
  });
  expect(res.status(), await res.text()).toBeLessThan(300);
  const data = (await res.json()) as { id: string };
  expect(data.id).toBeTruthy();
  return data.id;
}

test.describe('노트 카탈로그 API 및 RLS 검증', () => {
  test('계층, 속성(태그·상태·마감일), 필터·정렬 및 저장된 보기', async () => {
    const { ctx } = await createAuthedUser('catv');
    try {
      const rootId = await createNote(ctx, '프로젝트 루트');
      const childA = await createNote(ctx, '알파 작업');
      const childB = await createNote(ctx, '베타 작업');

      const notesRes = await ctx.get('notes?q=작업');
      expect(notesRes.status()).toBe(200);
      const notesList = (await notesRes.json()) as Array<{
        id: string;
        title: string;
        owner: boolean;
        trashed: boolean;
      }>;
      expect(notesList.some((n) => n.id === childA && n.owner && !n.trashed)).toBe(true);

      const uRoot = await ctx.put(`catalog/notes/${rootId}`, {
        data: { status: 'in_progress', tags: ['프로젝트', '핵심'], position: 1 },
      });
      expect(uRoot.status(), await uRoot.text()).toBe(200);

      const uA = await ctx.put(`catalog/notes/${childA}`, {
        data: {
          parent_note_id: rootId,
          status: 'todo',
          due_date: '2026-12-25',
          tags: ['백엔드', '긴급'],
          position: 2,
        },
      });
      expect(uA.status(), await uA.text()).toBe(200);

      const uB = await ctx.put(`catalog/notes/${childB}`, {
        data: {
          parent_note_id: rootId,
          status: 'done',
          due_date: '2026-12-22',
          tags: ['프론트'],
          position: 1,
        },
      });
      expect(uB.status(), await uB.text()).toBe(200);

      const filtered = await ctx.get('catalog/items?status=todo&tag=긴급&sort=due_asc');
      expect(filtered.status()).toBe(200);
      const filteredBody = (await filtered.json()) as {
        items: Array<{ id: string; parent_note_id: string | null; status: string; due_date: string }>;
        tags: string[];
      };
      expect(filteredBody.items.map((i) => i.id)).toEqual([childA]);
      expect(filteredBody.items[0].parent_note_id).toBe(rootId);
      expect(filteredBody.items[0].due_date).toBe('2026-12-25');
      expect(filteredBody.tags).toEqual(expect.arrayContaining(['백엔드', '긴급', '프론트']));

      const sortedChildren = await ctx.get(`catalog/items?parent_id=${rootId}&sort=position_asc`);
      expect(sortedChildren.status()).toBe(200);
      const sortedBody = (await sortedChildren.json()) as { items: Array<{ id: string }> };
      expect(sortedBody.items.map((i) => i.id)).toEqual([childB, childA]);

      const treeRes = await ctx.get('catalog/tree');
      expect(treeRes.status()).toBe(200);
      const treeBody = (await treeRes.json()) as {
        items: Array<{ id: string; parent_note_id: string | null }>;
      };
      expect(treeBody.items.find((n) => n.id === childA)?.parent_note_id).toBe(rootId);

      const createView = await ctx.post('catalog/views', {
        data: {
          name: '긴급 할 일',
          query_text: '',
          status_filter: 'todo',
          tag_filter: '긴급',
          due_filter: 'has_due',
          parent_note_id: rootId,
          include_trashed: false,
          sort_by: 'due_asc',
        },
      });
      expect(createView.status(), await createView.text()).toBe(200);
      const view = (await createView.json()) as { id: string; name: string };

      const dupView = await ctx.post('catalog/views', {
        data: { name: '긴급 할 일', due_filter: 'all', sort_by: 'updated_desc' },
      });
      expect(dupView.status()).toBe(409);

      const updView = await ctx.patch(`catalog/views/${view.id}`, {
        data: { name: '최우선 할 일', sort_by: 'title_asc' },
      });
      expect(updView.status()).toBe(200);
      expect(((await updView.json()) as { name: string }).name).toBe('최우선 할 일');

      const delView = await ctx.delete(`catalog/views/${view.id}`);
      expect(delView.status()).toBe(200);

      const resetA = await ctx.delete(`catalog/notes/${childA}`);
      expect(resetA.status()).toBe(200);
      const resetBody = (await resetA.json()) as {
        parent_note_id: string | null;
        status: string;
        tags: string[];
      };
      expect(resetBody.parent_note_id).toBeNull();
      expect(resetBody.status).toBe('none');
      expect(resetBody.tags).toEqual([]);
    } finally {
      await ctx.dispose();
    }
  });

  test('자기 참조·전이 순환 및 동시 경합 순환 계층 차단', async () => {
    const { ctx } = await createAuthedUser('catc');
    try {
      const a = await createNote(ctx, '노드 A');
      const b = await createNote(ctx, '노드 B');
      const c = await createNote(ctx, '노드 C');

      const selfRes = await ctx.put(`catalog/notes/${a}`, {
        data: { parent_note_id: a },
      });
      expect(selfRes.status()).toBe(409);

      expect((await ctx.put(`catalog/notes/${b}`, { data: { parent_note_id: a } })).status()).toBe(200);
      expect((await ctx.put(`catalog/notes/${c}`, { data: { parent_note_id: b } })).status()).toBe(200);

      const cycleRes = await ctx.put(`catalog/notes/${a}`, {
        data: { parent_note_id: c },
      });
      expect(cycleRes.status()).toBe(409);

      const x = await createNote(ctx, '경합 X');
      const y = await createNote(ctx, '경합 Y');
      const [r1, r2] = await Promise.all([
        ctx.put(`catalog/notes/${x}`, { data: { parent_note_id: y } }),
        ctx.put(`catalog/notes/${y}`, { data: { parent_note_id: x } }),
      ]);
      const statuses = [r1.status(), r2.status()].sort((m, n) => m - n);
      expect(statuses).toEqual([200, 409]);

      const treeRes = await ctx.get('catalog/tree');
      const tree = ((await treeRes.json()) as {
        items: Array<{ id: string; parent_note_id: string | null }>;
      }).items;
      const px = tree.find((n) => n.id === x)?.parent_note_id;
      const py = tree.find((n) => n.id === y)?.parent_note_id;
      expect(px === y && py === x).toBe(false);
    } finally {
      await ctx.dispose();
    }
  });

  test('소유자 전용 RLS 격리로 타 사용자 비공개 계층·속성·보기 차단', async () => {
    const userA = await createAuthedUser('cata');
    const userB = await createAuthedUser('catb');
    try {
      const noteA = await createNote(userA.ctx, 'A의 기밀 노트');
      const noteB = await createNote(userB.ctx, 'B의 일반 노트');

      expect(
        (
          await userA.ctx.put(`catalog/notes/${noteA}`, {
            data: { status: 'todo', due_date: '2026-12-30', tags: ['기밀태그'] },
          })
        ).status(),
      ).toBe(200);

      const viewARes = await userA.ctx.post('catalog/views', {
        data: { name: 'A 전용 보기', status_filter: 'todo', due_filter: 'all', sort_by: 'updated_desc' },
      });
      expect(viewARes.status()).toBe(200);
      const viewAId = ((await viewARes.json()) as { id: string }).id;

      const listB = await userB.ctx.get('catalog/items');
      expect(listB.status()).toBe(200);
      const listBBody = (await listB.json()) as {
        items: Array<{ id: string }>;
        tags: string[];
      };
      expect(listBBody.items.some((i) => i.id === noteA)).toBe(false);
      expect(listBBody.tags).not.toContain('기밀태그');

      const getBOnA = await userB.ctx.get(`catalog/notes/${noteA}`);
      expect(getBOnA.status()).toBe(404);

      const putBOnA = await userB.ctx.put(`catalog/notes/${noteA}`, {
        data: { status: 'done' },
      });
      expect(putBOnA.status()).toBe(404);

      const attachBToA = await userB.ctx.put(`catalog/notes/${noteB}`, {
        data: { parent_note_id: noteA },
      });
      expect(attachBToA.status()).toBe(404);

      const viewsB = await userB.ctx.get('catalog/views');
      expect(viewsB.status()).toBe(200);
      const viewsBBody = (await viewsB.json()) as { views: Array<{ id: string }> };
      expect(viewsBBody.views.some((v) => v.id === viewAId)).toBe(false);

      const delBViewA = await userB.ctx.delete(`catalog/views/${viewAId}`);
      expect(delBViewA.status()).toBe(404);
    } finally {
      await userA.ctx.dispose();
      await userB.ctx.dispose();
    }
  });
});
