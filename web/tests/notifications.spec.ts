import { request, expect, test, type APIRequestContext } from '@playwright/test';

const API_BASE = 'http://127.0.0.1:39743/api/v1/';
const DEFAULT_HEADERS = { 'X-SynaLogue': '1' };
const TEST_PASSWORD = 'test-pass-long-password';

interface SignedUpUser {
  ctx: APIRequestContext;
  id: string;
  username: string;
  displayName: string;
}

interface NotificationItemDto {
  id: string;
  kind: 'mention' | 'reply' | 'task' | 'friend_request';
  source_id: string;
  server_id: string | null;
  channel_id: string | null;
  channel_name: string | null;
  actor_username: string | null;
  body: string | null;
  link: string;
  is_read: boolean;
  muted: boolean;
}

interface NotificationsListDto {
  items: NotificationItemDto[];
  unread_count: number;
  muted_unread_count: number;
  counts: {
    all: number;
    mention: number;
    reply: number;
    task: number;
    friend_request: number;
  };
  muted_channels: Array<{
    channel_id: string;
    channel_name: string;
    server_id: string;
  }>;
}

function extractId(payload: Record<string, unknown>, nestedKey?: string): string {
  if (typeof payload.id === 'string') return payload.id;
  if (nestedKey && payload[nestedKey] && typeof payload[nestedKey] === 'object') {
    const nested = payload[nestedKey] as Record<string, unknown>;
    if (typeof nested.id === 'string') return nested.id;
  }
  throw new Error(`응답에서 id를 찾을 수 없습니다: ${JSON.stringify(payload)}`);
}

async function signupUser(
  request: { newContext: (opts: Record<string, unknown>) => Promise<APIRequestContext> },
  prefix: string,
): Promise<SignedUpUser> {
  const tag = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  const username = `${prefix}_${tag}`.toLowerCase();
  const displayName = `${prefix} ${tag}`;
  const ctx = await request.newContext({
    baseURL: API_BASE,
    extraHTTPHeaders: DEFAULT_HEADERS,
  });
  const res = await ctx.post('signup', {
    data: {
      email: `${username}@example.test`,
      username,
      display_name: displayName,
      password: TEST_PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.status(), await res.text()).toBeLessThan(300);
  const body = (await res.json()) as Record<string, unknown>;
  return {
    ctx,
    id: extractId(body),
    username,
    displayName,
  };
}

async function setupSharedTeamChannel(
  owner: SignedUpUser,
  member: SignedUpUser,
): Promise<{ serverId: string; channelId: string }> {
  const createServer = await owner.ctx.post('servers', {
    data: { name: `알림테스트-${crypto.randomUUID().slice(0, 6)}` },
  });
  expect(createServer.status(), await createServer.text()).toBeLessThan(300);
  const serverId = extractId((await createServer.json()) as Record<string, unknown>, 'server');

  const inviteRes = await owner.ctx.post(`servers/${serverId}/invites`, { data: {} });
  expect(inviteRes.status(), await inviteRes.text()).toBeLessThan(300);
  const { code } = (await inviteRes.json()) as { code: string };
  expect(code).toBeTruthy();

  const joinRes = await member.ctx.post('servers/join', { data: { code } });
  expect(joinRes.status(), await joinRes.text()).toBeLessThan(300);

  const serverRes = await owner.ctx.get(`servers/${serverId}`);
  expect(serverRes.status(), await serverRes.text()).toBeLessThan(300);
  const serverData = (await serverRes.json()) as { channels: Array<{ id: string }> };
  expect(serverData.channels.length).toBeGreaterThan(0);

  return { serverId, channelId: serverData.channels[0].id };
}

test.describe('통합 알림함 API 및 RLS 격리', () => {
  test('팀 멘션·읽음 상태 전환·모두 읽음·RLS 비공개 격리', async () => {
    const alice = await signupUser(request, 'alice');
    const bob = await signupUser(request, 'bob');
    const outsider = await signupUser(request, 'outsider');

    try {
      const { serverId, channelId } = await setupSharedTeamChannel(alice, bob);

      // 1) 자기 자신 멘션 및 잘못된 경계(이메일/접미사)는 알림에 잡히지 않아야 함
      const selfMsg = await alice.ctx.post(`servers/${serverId}/channels/${channelId}/messages`, {
        data: {
          body: `@${alice.username} 스스로 멘션 테스트 및 email@${bob.username}.com @${bob.username}extra`,
          client_id: crypto.randomUUID(),
        },
      });
      expect(selfMsg.status(), await selfMsg.text()).toBeLessThan(300);

      const aliceListBefore = (await (await alice.ctx.get('notifications')).json()) as NotificationsListDto;
      expect(aliceListBefore.items.some((i) => i.kind === 'mention')).toBe(false);

      const bobFalsePositive = (await (await bob.ctx.get('notifications')).json()) as NotificationsListDto;
      expect(bobFalsePositive.unread_count).toBe(0);

      // 2) Alice가 Bob을 한국어 조사와 함께 @멘션
      const mentionRes = await alice.ctx.post(
        `servers/${serverId}/channels/${channelId}/messages`,
        {
          data: {
            body: `안녕하세요 @${bob.username}님, 일정 검토 부탁드립니다.`,
            client_id: crypto.randomUUID(),
          },
        },
      );
      expect(mentionRes.status(), await mentionRes.text()).toBeLessThan(300);
      const mentionMsgId = extractId(
        (await mentionRes.json()) as Record<string, unknown>,
        'message',
      );

      // Bob 수신함 확인
      const bobListRes = await bob.ctx.get('notifications');
      expect(bobListRes.status()).toBe(200);
      const bobList = (await bobListRes.json()) as NotificationsListDto;
      const mentionItem = bobList.items.find(
        (i) => i.kind === 'mention' && i.source_id === mentionMsgId,
      );
      expect(mentionItem).toBeTruthy();
      expect(mentionItem?.server_id).toBe(serverId);
      expect(mentionItem?.channel_id).toBe(channelId);
      expect(mentionItem?.actor_username).toBe(alice.username);
      expect(mentionItem?.link).toBe(`#서버/${serverId}/${channelId}`);
      expect(mentionItem?.is_read).toBe(false);
      expect(mentionItem?.muted).toBe(false);
      expect(bobList.unread_count).toBeGreaterThanOrEqual(1);
      expect(bobList.counts.mention).toBeGreaterThanOrEqual(1);

      // 3) 외부 사용자(outsider)는 RLS로 인해 어떤 알림도 볼 수 없고 조작할 수 없음
      const outsiderList = (await (await outsider.ctx.get('notifications')).json()) as NotificationsListDto;
      expect(outsiderList.items.some((i) => i.source_id === mentionMsgId)).toBe(false);

      const outsiderRead = await outsider.ctx.post('notifications/read', {
        data: { kind: 'mention', source_id: mentionMsgId, is_read: true },
      });
      expect(outsiderRead.status()).toBe(404);

      const outsiderMute = await outsider.ctx.put(`notifications/mutes/${channelId}`);
      expect(outsiderMute.status()).toBe(404);

      // 4) 단건 읽음 -> 미확인으로 되돌리기
      const markReadRes = await bob.ctx.post('notifications/read', {
        data: { kind: 'mention', source_id: mentionMsgId, is_read: true },
      });
      expect(markReadRes.status(), await markReadRes.text()).toBe(200);
      const markReadJson = (await markReadRes.json()) as { unread_count: number; is_read: boolean };
      expect(markReadJson.is_read).toBe(true);
      expect(markReadJson.unread_count).toBe(0);

      const unreadOnlyRes = (await (
        await bob.ctx.get('notifications?unread_only=true')
      ).json()) as NotificationsListDto;
      expect(unreadOnlyRes.items.some((i) => i.source_id === mentionMsgId)).toBe(false);

      const markUnreadRes = await bob.ctx.post('notifications/read', {
        data: { kind: 'mention', source_id: mentionMsgId, is_read: false },
      });
      expect(markUnreadRes.status()).toBe(200);
      const summaryAfterUnread = (await (
        await bob.ctx.get('notifications/summary')
      ).json()) as { unread_count: number };
      expect(summaryAfterUnread.unread_count).toBeGreaterThanOrEqual(1);

      // 5) Bob이 메시지 작성 후 Alice가 reply_to로 답장하는 경우(서버 지원 시) 확인
      const bobMsgRes = await bob.ctx.post(
        `servers/${serverId}/channels/${channelId}/messages`,
        {
          data: { body: '초안 올렸습니다.', client_id: crypto.randomUUID() },
        },
      );
      expect(bobMsgRes.status()).toBeLessThan(300);
      const bobMsgId = extractId(
        (await bobMsgRes.json()) as Record<string, unknown>,
        'message',
      );

      const replyRes = await alice.ctx.post(
        `servers/${serverId}/channels/${channelId}/messages`,
        {
          data: {
            body: '확인했습니다, 바로 반영할게요.',
            reply_to: bobMsgId,
            client_id: crypto.randomUUID(),
          },
        },
      );
      if (replyRes.ok()) {
        const replyPayload = (await replyRes.json()) as Record<string, unknown>;
        if (replyPayload.reply_to === bobMsgId) {
          const replyId = extractId(replyPayload, 'message');
          const repliesList = (await (
            await bob.ctx.get('notifications?kind=reply')
          ).json()) as NotificationsListDto;
          const replyItem = repliesList.items.find(
            (i) => i.kind === 'reply' && i.source_id === replyId,
          );
          expect(replyItem).toBeTruthy();
          expect(replyItem?.link).toBe(`#서버/${serverId}/${channelId}`);
        }
      }

      // 6) 모두 읽음 처리
      const readAllRes = await bob.ctx.post('notifications/read-all', { data: {} });
      expect(readAllRes.status(), await readAllRes.text()).toBe(200);
      const readAllData = (await readAllRes.json()) as { ok: boolean; unread_count: number };
      expect(readAllData.ok).toBe(true);
      expect(readAllData.unread_count).toBe(0);
    } finally {
      await Promise.all([alice.ctx.dispose(), bob.ctx.dispose(), outsider.ctx.dispose()]);
    }
  });

  test('채널별 음소거·해제 및 include_muted 조회', async () => {
    const alice = await signupUser(request, 'mute_a');
    const bob = await signupUser(request, 'mute_b');

    try {
      const { serverId, channelId } = await setupSharedTeamChannel(alice, bob);

      // Bob이 채널을 음소거
      const muteRes = await bob.ctx.put(`notifications/mutes/${channelId}`);
      expect(muteRes.status(), await muteRes.text()).toBe(200);
      const muteData = (await muteRes.json()) as { ok: boolean; muted: boolean };
      expect(muteData.ok).toBe(true);
      expect(muteData.muted).toBe(true);

      const mutesList = (await (
        await bob.ctx.get('notifications/mutes')
      ).json()) as { muted_channels: Array<{ channel_id: string }> };
      expect(mutesList.muted_channels.some((c) => c.channel_id === channelId)).toBe(true);

      // 음소거된 채널에서 Alice가 Bob을 멘션
      const msgRes = await alice.ctx.post(
        `servers/${serverId}/channels/${channelId}/messages`,
        {
          data: {
            body: `@${bob.username} 음소거 채널 알림 테스트`,
            client_id: crypto.randomUUID(),
          },
        },
      );
      expect(msgRes.status(), await msgRes.text()).toBeLessThan(300);
      const msgId = extractId((await msgRes.json()) as Record<string, unknown>, 'message');

      // 기본 목록에서는 숨겨지고 unread_count에 포함되지 않지만 muted_unread_count는 증가
      const defaultList = (await (await bob.ctx.get('notifications')).json()) as NotificationsListDto;
      expect(defaultList.items.some((i) => i.source_id === msgId)).toBe(false);
      expect(defaultList.unread_count).toBe(0);
      expect(defaultList.muted_unread_count).toBeGreaterThanOrEqual(1);

      // include_muted=true로 조회하면 음소거 표시와 함께 노출됨
      const withMuted = (await (
        await bob.ctx.get('notifications?include_muted=true')
      ).json()) as NotificationsListDto;
      const mutedItem = withMuted.items.find((i) => i.source_id === msgId);
      expect(mutedItem).toBeTruthy();
      expect(mutedItem?.muted).toBe(true);
      expect(mutedItem?.is_read).toBe(false);

      // 음소거 해제 후 기본 목록과 unread_count에 즉시 반영
      const unmuteRes = await bob.ctx.delete(`notifications/mutes/${channelId}`);
      expect(unmuteRes.status(), await unmuteRes.text()).toBe(200);
      const unmuteData = (await unmuteRes.json()) as {
        ok: boolean;
        muted: boolean;
        unread_count: number;
      };
      expect(unmuteData.ok).toBe(true);
      expect(unmuteData.muted).toBe(false);
      expect(unmuteData.unread_count).toBeGreaterThanOrEqual(1);

      const afterUnmute = (await (await bob.ctx.get('notifications')).json()) as NotificationsListDto;
      const visibleItem = afterUnmute.items.find((i) => i.source_id === msgId);
      expect(visibleItem).toBeTruthy();
      expect(visibleItem?.muted).toBe(false);
    } finally {
      await Promise.all([alice.ctx.dispose(), bob.ctx.dispose()]);
    }
  });

  test('인증 요구 및 잘못된 알림 유형 요청 검증', async () => {
    const anon = await request.newContext({
      baseURL: API_BASE,
      extraHTTPHeaders: DEFAULT_HEADERS,
    });
    const user = await signupUser(request, 'valid');

    try {
      const unauthRes = await anon.get('notifications');
      expect(unauthRes.status()).toBe(401);

      const badKindQuery = await user.ctx.get('notifications?kind=unknown_kind');
      expect(badKindQuery.status()).toBe(400);

      const badKindRead = await user.ctx.post('notifications/read', {
        data: { kind: 'invalid', source_id: crypto.randomUUID(), is_read: true },
      });
      expect(badKindRead.status()).toBe(400);
    } finally {
      await Promise.all([anon.dispose(), user.ctx.dispose()]);
    }
  });
});
