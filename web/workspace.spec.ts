import { test, expect, request, type APIRequestContext } from '@playwright/test';

const newClient = () => request.newContext({ baseURL: 'http://127.0.0.1:39743/api/v1/', extraHTTPHeaders: { 'X-SynaLogue': '1' } });
const uid = (p: string) => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

async function signup(ctx: APIRequestContext, prefix: string): Promise<string> {
  const u = uid(prefix);
  const res = await ctx.post('signup', { data: { email: `${u}@synalogue.test`, username: u, display_name: u, password: 'test-pass-long-password', invite: 'dev-only' } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).id as string;
}

async function createServer(ctx: APIRequestContext, name: string): Promise<string> {
  const res = await ctx.post('servers', { data: { name } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).id as string;
}

test('워크스페이스 폴더 CRUD, 접기/순서, 다중 서버 배정, 개인 할 일 및 RLS 격리', async () => {
  const a = await newClient();
  const b = await newClient();
  try {
    await signup(a, 'wsa');
    await signup(b, 'wsb');
    const s1 = await createServer(a, '개발팀');
    const s2 = await createServer(a, '운영팀');

    const init = await (await a.get('workspace')).json();
    expect(init.workspaces.length).toBeGreaterThanOrEqual(1);
    const f1 = await (await a.post('workspace/folders', { data: { name: '핵심 프로젝트' } })).json();
    const f2 = await (await a.post('workspace/folders', { data: { name: '보관함' } })).json();

    const patched = await (await a.patch(`workspace/folders/${f1.id}`, { data: { name: '주요 팀', collapsed: true } })).json();
    expect(patched.name).toBe('주요 팀');
    expect(patched.collapsed).toBe(true);

    const reordered = await (await a.put('workspace/folders/reorder', { data: { folder_ids: [f2.id, f1.id] } })).json();
    expect(reordered.folders.map((x: { id: string }) => x.id)).toEqual([f2.id, f1.id]);

    expect((await (await a.post(`workspace/folders/${f1.id}/servers`, { data: { server_id: s1 } })).json()).server_ids).toEqual([s1]);
    expect((await (await a.post(`workspace/folders/${f2.id}/servers`, { data: { server_id: s1 } })).json()).server_ids).toEqual([s1]);
    expect((await (await a.post(`workspace/folders/${f1.id}/servers`, { data: { server_id: s2 } })).json()).server_ids).toEqual([s1, s2]);
    expect((await (await a.delete(`workspace/folders/${f1.id}/servers/${s2}`)).json()).server_ids).toEqual([s1]);

    expect((await a.delete(`workspace/folders/${f1.id}`)).ok()).toBeTruthy();
    const serversAfter = await (await a.get('servers')).json();
    expect(serversAfter.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([s1, s2]));

    expect((await a.post('workspace/tasks', { data: { title: '잘못된 날짜', due: '2026-02-30' } })).status()).toBe(400);
    const t1 = await (await a.post('workspace/tasks', { data: { title: '주간 보고 작성', due: '2026-12-31' } })).json();
    expect(t1.done).toBe(false);
    expect(t1.due).toBe('2026-12-31');
    const kept = await a.patch(`workspace/tasks/${t1.id}`, {data:{done:true}});
    expect((await kept.json()).due).toBe('2026-12-31');
    const t1Upd = await (await a.patch(`workspace/tasks/${t1.id}`, { data: { title: '주간 보고 완료', done: true, due: null } })).json();
    expect(t1Upd).toMatchObject({ title: '주간 보고 완료', done: true, due: null });

    const bWs = await (await b.get('workspace')).json();
    expect(bWs.folders).toEqual([]);
    expect(bWs.tasks).toEqual([]);
    expect((await b.patch(`workspace/folders/${f2.id}`, { data: { name: '침입' } })).status()).toBe(404);
    expect((await b.delete(`workspace/folders/${f2.id}`)).status()).toBe(404);
    expect((await b.post(`workspace/folders/${f2.id}/servers`, { data: { server_id: s1 } })).status()).toBe(404);
    expect((await b.put('workspace/folders/reorder', { data: { folder_ids: [f2.id] } })).status()).toBe(404);
    expect((await b.patch(`workspace/tasks/${t1.id}`, { data: { done: false } })).status()).toBe(404);
    expect((await b.delete(`workspace/tasks/${t1.id}`)).status()).toBe(404);

    expect((await a.delete(`workspace/tasks/${t1.id}`)).ok()).toBeTruthy();
    expect((await (await a.get('workspace')).json()).tasks).toEqual([]);
  } finally {
    await a.dispose();
    await b.dispose();
  }
});
