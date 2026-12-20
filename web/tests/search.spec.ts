import { test, expect, request, type APIRequestContext } from '@playwright/test';

const BASE_URL = 'http://127.0.0.1:39743/api/v1/';
const HEADERS = { 'X-SynaLogue': '1' };

async function signupUser(tag: string): Promise<{ ctx: APIRequestContext; userId: string }> {
  const ctx = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: HEADERS,
  });
  const suffix = `${Date.now()}${Math.floor(Math.random() * 100000)}`;
  const username = `srch${tag}${suffix}`.toLowerCase().slice(0, 24);
  const res = await ctx.post('signup', {
    data: {
      email: `${username}@example.test`,
      username,
      display_name: `검색사용자_${tag}`,
      password: 'test-pass-long-password',
      invite: 'dev-only',
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  const body = (await res.json()) as { id: string };
  expect(body.id).toBeTruthy();
  return { ctx, userId: body.id };
}

function assertNoCountFields(payload: Record<string, unknown>) {
  for (const forbidden of ['count', 'total', 'total_count', 'totalCount', 'hidden_count']) {
    expect(Object.prototype.hasOwnProperty.call(payload, forbidden)).toBe(false);
  }
}

test('통합 검색, 서버 범위 필터, 북마크 수명주기 및 RLS 격리 검증', async () => {
  const owner = await signupUser('a');
  const outsider = await signupUser('b');

  try {
    const srv1Res = await owner.ctx.post('servers', { data: { name: '검색서버-알파' } });
    expect(srv1Res.status(), await srv1Res.text()).toBe(200);
    const srv1 = (await srv1Res.json()) as { id: string };

    const srv2Res = await owner.ctx.post('servers', { data: { name: '검색서버-베타' } });
    expect(srv2Res.status(), await srv2Res.text()).toBe(200);
    const srv2 = (await srv2Res.json()) as { id: string };

    const detail1Res = await owner.ctx.get(`servers/${srv1.id}`);
    expect(detail1Res.status()).toBe(200);
    const detail1 = (await detail1Res.json()) as { channels: Array<{ id: string }> };
    const chan1Id = detail1.channels[0].id;

    const detail2Res = await owner.ctx.get(`servers/${srv2.id}`);
    expect(detail2Res.status()).toBe(200);
    const detail2 = (await detail2Res.json()) as { channels: Array<{ id: string }> };
    const chan2Id = detail2.channels[0].id;

    const token = `tok${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const msg1Res = await owner.ctx.post(`servers/${srv1.id}/channels/${chan1Id}/messages`, {
      data: {
        client_id: crypto.randomUUID(),
        body: `분기 배포 계획 점검 ${token} 알파문서`,
      },
    });
    expect(msg1Res.status(), await msg1Res.text()).toBe(200);
    const msg1 = (await msg1Res.json()) as { id: string };

    const msg2Res = await owner.ctx.post(`servers/${srv2.id}/channels/${chan2Id}/messages`, {
      data: {
        client_id: crypto.randomUUID(),
        body: `운영 장애 회고 ${token} 베타기록`,
      },
    });
    expect(msg2Res.status(), await msg2Res.text()).toBe(200);
    const msg2 = (await msg2Res.json()) as { id: string };

    // 범위 조회 및 타 사용자 격리
    const ownerScopesRes = await owner.ctx.get('search/scopes');
    expect(ownerScopesRes.status()).toBe(200);
    const ownerScopes = (await ownerScopesRes.json()) as {
      servers: Array<{ id: string; channels: Array<{ id: string }> }>;
    };
    assertNoCountFields(ownerScopes as unknown as Record<string, unknown>);
    expect(ownerScopes.servers.some((s) => s.id === srv1.id)).toBe(true);
    expect(ownerScopes.servers.some((s) => s.id === srv2.id)).toBe(true);

    const outsiderScopesRes = await outsider.ctx.get('search/scopes');
    expect(outsiderScopesRes.status()).toBe(200);
    const outsiderScopes = (await outsiderScopesRes.json()) as { servers: Array<{ id: string }> };
    expect(outsiderScopes.servers.some((s) => s.id === srv1.id || s.id === srv2.id)).toBe(false);

    // 통합 검색 및 서버 범위 필터
    const allSearchRes = await owner.ctx.get(`search?q=${encodeURIComponent(token)}`);
    expect(allSearchRes.status()).toBe(200);
    const allSearch = (await allSearchRes.json()) as {
      items: Array<{
        kind: string;
        target_id: string;
        server_id: string;
        channel_id: string;
        href: string;
        bookmarked: boolean;
        bookmark_id: string | null;
      }>;
      has_more: boolean;
    };
    assertNoCountFields(allSearch as unknown as Record<string, unknown>);
    expect(allSearch.items.map((i) => i.target_id).sort()).toEqual([msg1.id, msg2.id].sort());
    const hit1 = allSearch.items.find((i) => i.target_id === msg1.id)!;
    expect(hit1.kind).toBe('message');
    expect(hit1.href).toBe(`#서버/${srv1.id}/${chan1Id}`);
    expect(hit1.bookmarked).toBe(false);

    const scopedRes = await owner.ctx.get(
      `search?server_id=${srv1.id}&q=${encodeURIComponent(`배포 ${token}`)}`,
    );
    expect(scopedRes.status()).toBe(200);
    const scoped = (await scopedRes.json()) as { items: Array<{ target_id: string }> };
    expect(scoped.items.map((i) => i.target_id)).toEqual([msg1.id]);

    // 작업/결정 유형 필터 시 메시지 제외
    const decisionOnlyRes = await owner.ctx.get(
      `search?kind=decision&q=${encodeURIComponent(token)}`,
    );
    expect(decisionOnlyRes.status()).toBe(200);
    const decisionOnly = (await decisionOnlyRes.json()) as { items: unknown[] };
    expect(decisionOnly.items).toHaveLength(0);

    // 권한 없는 사용자 검색 차단 (RLS 및 범위 보호)
    const outsiderSearchRes = await outsider.ctx.get(`search?q=${encodeURIComponent(token)}`);
    expect(outsiderSearchRes.status()).toBe(200);
    const outsiderSearch = (await outsiderSearchRes.json()) as { items: unknown[] };
    assertNoCountFields(outsiderSearch as unknown as Record<string, unknown>);
    expect(outsiderSearch.items).toHaveLength(0);

    const outsiderSrvRes = await outsider.ctx.get(
      `search?server_id=${srv1.id}&q=${encodeURIComponent(token)}`,
    );
    expect(outsiderSrvRes.status()).toBe(404);

    const outsiderChanRes = await outsider.ctx.get(
      `search?channel_id=${chan1Id}&q=${encodeURIComponent(token)}`,
    );
    expect(outsiderChanRes.status()).toBe(404);

    // 북마크 생성, 멱등성, 조회 및 타 사용자 차단
    const bmCreateRes = await owner.ctx.post('bookmarks', {
      data: { kind: 'message', target_id: msg1.id },
    });
    expect(bmCreateRes.status(), await bmCreateRes.text()).toBe(200);
    const bm1 = (await bmCreateRes.json()) as { id: string; created: boolean };
    expect(bm1.id).toBeTruthy();
    expect(bm1.created).toBe(true);

    const bmDupRes = await owner.ctx.post('bookmarks', {
      data: { kind: 'message', target_id: msg1.id },
    });
    expect(bmDupRes.status()).toBe(200);
    const bmDup = (await bmDupRes.json()) as { id: string; created: boolean };
    expect(bmDup.id).toBe(bm1.id);
    expect(bmDup.created).toBe(false);

    const afterBmSearchRes = await owner.ctx.get(
      `search?server_id=${srv1.id}&q=${encodeURIComponent(token)}`,
    );
    expect(afterBmSearchRes.status()).toBe(200);
    const afterBmSearch = (await afterBmSearchRes.json()) as {
      items: Array<{ target_id: string; bookmarked: boolean; bookmark_id: string | null }>;
    };
    expect(afterBmSearch.items[0].bookmarked).toBe(true);
    expect(afterBmSearch.items[0].bookmark_id).toBe(bm1.id);

    const listBmRes = await owner.ctx.get(`bookmarks?q=${encodeURIComponent(token)}`);
    expect(listBmRes.status()).toBe(200);
    const listBm = (await listBmRes.json()) as {
      items: Array<{ bookmark_id: string; target_id: string; href: string }>;
    };
    assertNoCountFields(listBm as unknown as Record<string, unknown>);
    expect(listBm.items).toHaveLength(1);
    expect(listBm.items[0].bookmark_id).toBe(bm1.id);
    expect(listBm.items[0].target_id).toBe(msg1.id);
    expect(listBm.items[0].href).toBe(`#서버/${srv1.id}/${chan1Id}`);

    const outsiderBmCreate = await outsider.ctx.post('bookmarks', {
      data: { kind: 'message', target_id: msg1.id },
    });
    expect(outsiderBmCreate.status()).toBe(404);

    const outsiderBmList = await outsider.ctx.get('bookmarks');
    expect(outsiderBmList.status()).toBe(200);
    const outsiderBmBody = (await outsiderBmList.json()) as { items: unknown[] };
    expect(outsiderBmBody.items).toHaveLength(0);

    const outsiderBmDel = await outsider.ctx.delete(`bookmarks/${bm1.id}`);
    expect(outsiderBmDel.status()).toBe(404);

    // 소유자 북마크 삭제 및 재삭제 시 404
    const ownerBmDel = await owner.ctx.delete(`bookmarks/${bm1.id}`);
    expect(ownerBmDel.status()).toBe(200);
    const delBody = (await ownerBmDel.json()) as { deleted: boolean };
    expect(delBody.deleted).toBe(true);

    const ownerBmDelAgain = await owner.ctx.delete(`bookmarks/${bm1.id}`);
    expect(ownerBmDelAgain.status()).toBe(404);

    const afterDelList = await owner.ctx.get(`bookmarks?q=${encodeURIComponent(token)}`);
    expect(afterDelList.status()).toBe(200);
    const afterDelBody = (await afterDelList.json()) as { items: unknown[] };
    expect(afterDelBody.items).toHaveLength(0);

    // 잘못된 필터 파라미터 검증
    const badKindRes = await owner.ctx.get('search?kind=invalid');
    expect(badKindRes.status()).toBe(400);

    const badLimitRes = await owner.ctx.get('search?limit=999');
    expect(badLimitRes.status()).toBe(400);
  } finally {
    await owner.ctx.dispose();
    await outsider.ctx.dispose();
  }
});
