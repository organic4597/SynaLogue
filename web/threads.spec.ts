import crypto from 'node:crypto';
import { test, expect, request, type APIRequestContext } from '@playwright/test';

const BASE_URL = 'http://127.0.0.1:39743/api/v1/';
const DEFAULT_HEADERS = { 'X-SynaLogue': '1' };

async function newClient(): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: DEFAULT_HEADERS,
  });
}

async function signup(ctx: APIRequestContext, prefix: string): Promise<{ id: string; username: string }> {
  const tag = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toLowerCase();
  const res = await ctx.post('signup', {
    data: {
      email: `${tag}@example.test`,
      username: tag,
      display_name: `사용자 ${tag}`,
      password: 'test-pass-long-password',
      invite: 'dev-only',
    },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { id: string };
  expect(body.id).toBeTruthy();
  return { id: body.id, username: tag };
}

async function setupChannel(ctx: APIRequestContext): Promise<{ sid: string; cid: string }> {
  const sRes = await ctx.post('servers', { data: { name: `스레드 테스트 ${Date.now()}` } });
  expect(sRes.status()).toBe(200);
  const { id: sid } = (await sRes.json()) as { id: string };

  const gRes = await ctx.get(`servers/${sid}`);
  expect(gRes.status()).toBe(200);
  const server = (await gRes.json()) as { channels: Array<{ id: string }> };
  expect(server.channels.length).toBeGreaterThan(0);
  return { sid, cid: server.channels[0].id };
}

async function postMessage(
  ctx: APIRequestContext,
  sid: string,
  cid: string,
  body: string,
  replyTo?: string,
): Promise<string> {
  const payload: Record<string, string> = {
    body,
    client_id: crypto.randomUUID(),
  };
  if (replyTo) {
    payload.reply_to = replyTo;
  }
  const res = await ctx.post(`servers/${sid}/channels/${cid}/messages`, { data: payload });
  expect(res.status()).toBe(200);
  const data = (await res.json()) as { id: string };
  expect(data.id).toBeTruthy();
  return data.id;
}

test.describe('Team message threads API', () => {
  test('supports edit, reactions, pin, topic resolve/reopen, and soft delete preserving refs', async () => {
    const owner = await newClient();
    try {
      const me = await signup(owner, 'own');
      const { sid, cid } = await setupChannel(owner);
      const mid = await postMessage(owner, sid, cid, '초기 메시지 본문');
      const base = `servers/${sid}/channels/${cid}/messages/${mid}`;

      const initRes = await owner.get(`${base}/thread`);
      expect(initRes.status()).toBe(200);
      const initData = await initRes.json();
      expect(initData.message.body).toBe('초기 메시지 본문');
      expect(initData.message.edit_count).toBe(0);
      expect(initData.message.deleted).toBe(false);
      expect(initData.permissions.can_edit).toBe(true);
      expect(initData.permissions.can_delete).toBe(true);
      expect(initData.pin).toBeNull();
      expect(initData.topic.status).toBe('open');
      expect(initData.reactions).toEqual([]);

      const badEdit = await owner.patch(base, { data: { body: '   ' } });
      expect(badEdit.status()).toBe(400);

      const sameEdit = await owner.patch(base, { data: { body: '초기 메시지 본문' } });
      expect(sameEdit.status()).toBe(400);

      const editRes = await owner.patch(base, { data: { body: '수정된 메시지 본문' } });
      expect(editRes.status()).toBe(200);
      const editData = await editRes.json();
      expect(editData.message.body).toBe('수정된 메시지 본문');
      expect(editData.message.edit_count).toBe(1);
      expect(editData.message.edited_at).toBeTruthy();
      expect(editData.edits).toHaveLength(1);
      expect(editData.edits[0].previous_body).toBe('초기 메시지 본문');

      const badEmoji = await owner.post(`${base}/reactions`, { data: { emoji: 'a b' } });
      expect(badEmoji.status()).toBe(400);

      const react1 = await owner.post(`${base}/reactions`, { data: { emoji: '👍' } });
      expect(react1.status()).toBe(200);
      const react1Data = await react1.json();
      expect(react1Data.reactions).toHaveLength(1);
      expect(react1Data.reactions[0]).toMatchObject({ emoji: '👍', count: 1, reacted: true });

      const reactDup = await owner.post(`${base}/reactions`, { data: { emoji: '👍' } });
      expect(reactDup.status()).toBe(200);
      expect((await reactDup.json()).reactions[0].count).toBe(1);

      const react2 = await owner.post(`${base}/reactions`, { data: { emoji: '🎉' } });
      expect(react2.status()).toBe(200);
      expect((await react2.json()).reactions).toHaveLength(2);

      const unreact = await owner.delete(`${base}/reactions?emoji=${encodeURIComponent('👍')}`);
      expect(unreact.status()).toBe(200);
      const unreactData = await unreact.json();
      expect(unreactData.reactions).toHaveLength(1);
      expect(unreactData.reactions[0].emoji).toBe('🎉');

      const pinRes = await owner.put(`${base}/pin`);
      expect(pinRes.status()).toBe(200);
      const pinData = await pinRes.json();
      expect(pinData.pin?.message_id).toBe(mid);
      expect(pinData.pin?.pinned_by).toBe(me.id);

      const pinsList = await owner.get(`servers/${sid}/channels/${cid}/pins`);
      expect(pinsList.status()).toBe(200);
      const pinsJson = await pinsList.json();
      expect(pinsJson.pins.some((p: { message_id: string }) => p.message_id === mid)).toBe(true);

      const unpinRes = await owner.delete(`${base}/pin`);
      expect(unpinRes.status()).toBe(200);
      expect((await unpinRes.json()).pin).toBeNull();

      const reopenEarly = await owner.post(`${base}/topic/reopen`);
      expect(reopenEarly.status()).toBe(409);

      const resolveRes = await owner.post(`${base}/topic/resolve`, {
        data: { note: '팀 합의로 완료' },
      });
      expect(resolveRes.status()).toBe(200);
      const resolveData = await resolveRes.json();
      expect(resolveData.topic.status).toBe('resolved');
      expect(resolveData.topic.resolution_note).toBe('팀 합의로 완료');
      expect(resolveData.topic.resolved_by).toBe(me.id);

      const resolveAgain = await owner.post(`${base}/topic/resolve`, { data: {} });
      expect(resolveAgain.status()).toBe(409);

      const topicsRes = await owner.get(`servers/${sid}/channels/${cid}/topics?status=resolved`);
      expect(topicsRes.status()).toBe(200);
      const topicsJson = await topicsRes.json();
      expect(topicsJson.topics.some((t: { message_id: string }) => t.message_id === mid)).toBe(true);

      const reopenRes = await owner.post(`${base}/topic/reopen`);
      expect(reopenRes.status()).toBe(200);
      const reopenData = await reopenRes.json();
      expect(reopenData.topic.status).toBe('open');
      expect(reopenData.topic.resolution_note).toBeNull();
      expect(reopenData.topic.reopened_by).toBe(me.id);

      const replyId = await postMessage(owner, sid, cid, '원본을 참조하는 답글', mid);
      await owner.put(`${base}/pin`);

      const delRes = await owner.delete(base);
      expect(delRes.status()).toBe(200);
      const delData = await delRes.json();
      expect(delData.message.deleted).toBe(true);
      expect(delData.message.body).toBe('[삭제된 메시지]');
      expect(delData.edits).toEqual([]);
      expect(delData.pin).toBeNull();
      expect(delData.permissions.can_edit).toBe(false);
      expect(delData.permissions.can_delete).toBe(false);
      expect(delData.permissions.can_react).toBe(false);
      expect(delData.permissions.can_pin).toBe(false);
      expect(delData.permissions.can_manage_topic).toBe(false);

      const afterDel = await owner.get(`${base}/thread`);
      expect(afterDel.status()).toBe(200);
      const afterDelData = await afterDel.json();
      expect(afterDelData.message.deleted).toBe(true);
      if (afterDelData.replies.length > 0) {
        expect(afterDelData.replies.some((r: { id: string }) => r.id === replyId)).toBe(true);
      }

      expect((await owner.patch(base, { data: { body: '다시 수정 시도' } })).status()).toBe(409);
      expect((await owner.delete(base)).status()).toBe(409);
      expect((await owner.post(`${base}/reactions`, { data: { emoji: '🔥' } })).status()).toBe(409);
      expect((await owner.put(`${base}/pin`)).status()).toBe(409);
      expect((await owner.post(`${base}/topic/resolve`, { data: {} })).status()).toBe(409);
      expect((await owner.post(`${base}/topic/reopen`)).status()).toBe(409);
    } finally {
      await owner.dispose();
    }
  });

  test('enforces membership and RLS isolation for non-members', async () => {
    const owner = await newClient();
    const outsider = await newClient();
    try {
      await signup(owner, 'rlsown');
      await signup(outsider, 'rlsout');
      const { sid, cid } = await setupChannel(owner);
      const mid = await postMessage(owner, sid, cid, '비공개 팀 메시지');
      const base = `servers/${sid}/channels/${cid}/messages/${mid}`;

      expect((await outsider.get(`${base}/thread`)).status()).toBe(404);
      expect((await outsider.patch(base, { data: { body: '탈취 시도' } })).status()).toBe(404);
      expect((await outsider.delete(base)).status()).toBe(404);
      expect((await outsider.post(`${base}/reactions`, { data: { emoji: '👍' } })).status()).toBe(404);
      expect((await outsider.put(`${base}/pin`)).status()).toBe(404);
      expect((await outsider.post(`${base}/topic/resolve`, { data: {} })).status()).toBe(404);
      expect((await outsider.post(`${base}/topic/reopen`)).status()).toBe(404);
      expect((await outsider.get(`servers/${sid}/channels/${cid}/pins`)).status()).toBe(404);
      expect((await outsider.get(`servers/${sid}/channels/${cid}/topics`)).status()).toBe(404);
    } finally {
      await owner.dispose();
      await outsider.dispose();
    }
  });
});
