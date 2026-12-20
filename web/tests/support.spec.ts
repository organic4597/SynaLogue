import { test, expect, request, type APIRequestContext } from '@playwright/test';

const API_OPTS = { baseURL: 'http://127.0.0.1:39743/api/v1/', extraHTTPHeaders: { 'X-SynaLogue': '1' } };
const PASSWORD = 'test-pass-long-password';

async function signup(ctx: APIRequestContext, tag: string) {
  const username = `sup${tag}${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 1000)}`;
  const res = await ctx.post('signup', {
    data: { email: `${username}@example.test`, username, display_name: `사용자 ${tag}`, password: PASSWORD, invite: 'dev-only' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as { id: string };
  return { id: body.id, username };
}

test('scoped operator support grants enforce RLS, TTL, read isolation, no self-extension, and revocation', async () => {
  const [reqCtx, otherCtx, opCtx] = await Promise.all([
    request.newContext(API_OPTS),
    request.newContext(API_OPTS),
    request.newContext(API_OPTS),
  ]);
  try {
    await signup(reqCtx, 'req');
    const other = await signup(otherCtx, 'oth');

    const opLogin = await opCtx.post('login', { data: { email: 'operator@example.test', password: PASSWORD } });
    expect(opLogin.ok(), await opLogin.text()).toBeTruthy();
    const opMe = (await (await opCtx.get('me')).json()) as { operator: boolean; username: string };
    expect(opMe.operator).toBe(true);
    expect(opMe.username).toBe('operator');

    const noteRes = await reqCtx.post('notes', { data: { title: '비공개 지원 테스트 노트', body: '민감한 원문 텍스트 1234' } });
    expect(noteRes.ok(), await noteRes.text()).toBeTruthy();
    const { id: noteId } = (await noteRes.json()) as { id: string };

    // Operator has no default visibility on regular notes endpoints
    const opNotesBefore = (await (await opCtx.get('notes')).json()) as Array<{ id: string }>;
    expect(opNotesBefore.some((n) => n.id === noteId)).toBe(false);
    expect((await opCtx.get(`notes/${noteId}`)).ok()).toBe(false);

    // Reject non-operator target, out-of-range TTL, and non-owner grant attempts
    expect((await reqCtx.post('support/grants', { data: { note_id: noteId, operator_username: other.username } })).status()).toBe(400);
    expect((await reqCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator', ttl_minutes: 1441 } })).status()).toBe(400);
    expect((await reqCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator', ttl_minutes: 0 } })).status()).toBe(400);
    expect([403, 404]).toContain((await otherCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator' } })).status());
    expect([403, 404]).toContain((await opCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator' } })).status());

    // Create default 2h grant and verify duplicate active grant is blocked
    const createRes = await reqCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator', reason: '서식 확인 요청' } });
    expect(createRes.ok(), await createRes.text()).toBeTruthy();
    const grant = (await createRes.json()) as { id: string; status: string; created_at: string; expires_at: string; note_title: string | null };
    expect(grant.status).toBe('active');
    expect(grant.note_title).toBe('비공개 지원 테스트 노트');
    const ttlMins = (Date.parse(grant.expires_at) - Date.parse(grant.created_at)) / 60000;
    expect(ttlMins).toBeGreaterThanOrEqual(119);
    expect(ttlMins).toBeLessThanOrEqual(121);
    expect((await reqCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator' } })).status()).toBe(409);

    // Regular notes endpoints remain hidden even with an active grant; list hides note title from operator
    const opNotesDuring = (await (await opCtx.get('notes')).json()) as Array<{ id: string }>;
    expect(opNotesDuring.some((n) => n.id === noteId)).toBe(false);
    expect((await opCtx.get(`notes/${noteId}`)).ok()).toBe(false);
    const opList = (await (await opCtx.get('support/grants?role=operator')).json()) as { grants: Array<{ id: string; note_title: string | null }> };
    const listed = opList.grants.find((g) => g.id === grant.id);
    expect(listed).toBeTruthy();
    expect(listed?.note_title).toBeNull();

    // Dedicated GET endpoint returns current note text for the named operator only
    const readRes = await opCtx.get(`support/grants/${grant.id}/note`);
    expect(readRes.ok(), await readRes.text()).toBeTruthy();
    const readBody = (await readRes.json()) as { grant_id: string; note: { id: string; title: string; body: string } };
    expect(readBody.grant_id).toBe(grant.id);
    expect(readBody.note.id).toBe(noteId);
    expect(readBody.note.title).toBe('비공개 지원 테스트 노트');
    expect(readBody.note.body).toBe('민감한 원문 텍스트 1234');
    expect((await otherCtx.get(`support/grants/${grant.id}/note`)).status()).toBe(403);

    // No self-extension and operator cannot revoke requester's grant
    expect([404, 405]).toContain((await opCtx.patch(`support/grants/${grant.id}`, { data: { ttl_minutes: 1440 } })).status());
    expect((await opCtx.post(`support/grants/${grant.id}/revoke`)).status()).toBe(403);

    // Revocation immediately hides content and prevents duplicate revoke
    const revRes = await reqCtx.post(`support/grants/${grant.id}/revoke`);
    expect(revRes.ok(), await revRes.text()).toBeTruthy();
    expect(((await revRes.json()) as { status: string }).status).toBe('revoked');
    expect((await reqCtx.post(`support/grants/${grant.id}/revoke`)).status()).toBe(409);
    expect((await opCtx.get(`support/grants/${grant.id}/note`)).status()).toBe(403);

    // Re-granting after revocation up to max 24h succeeds
    const maxRes = await reqCtx.post('support/grants', { data: { note_id: noteId, operator_username: 'operator', ttl_minutes: 1440 } });
    expect(maxRes.ok(), await maxRes.text()).toBeTruthy();
    const maxGrant = (await maxRes.json()) as { id: string; created_at: string; expires_at: string };
    expect((Date.parse(maxGrant.expires_at) - Date.parse(maxGrant.created_at)) / 60000).toBeCloseTo(1440, 0);
    expect((await reqCtx.post(`support/grants/${maxGrant.id}/revoke`)).ok()).toBeTruthy();
  } finally {
    await Promise.all([reqCtx.dispose(), otherCtx.dispose(), opCtx.dispose()]);
  }
});
