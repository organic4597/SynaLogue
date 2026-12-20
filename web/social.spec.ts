import { test, expect, request, type APIRequestContext, type APIResponse } from '@playwright/test';

const BASE_URL = 'http://127.0.0.1:39743/api/v1/';
const DEFAULT_HEADERS: Record<string, string> = {
  'X-SynaLogue': '1',
};
const TEST_PASSWORD = 'test-pass-long-password';
const TEST_INVITE = 'dev-only';
const MISSING_UUID = '00000000-0000-7000-8000-000000000001';

interface SignupResponse {
  id: string;
}

interface SearchUserItem {
  user_id: string;
  username: string;
  display_name: string;
  is_friend: boolean;
}

interface SearchUsersResponse {
  users: SearchUserItem[];
}

interface FriendItem {
  user_id: string;
  username: string;
  display_name: string;
  since: string;
}

interface FriendsResponse {
  friends: FriendItem[];
}

interface RemoveFriendResponse {
  removed: boolean;
  user_id: string;
}

interface FriendRequestItem {
  id: string;
  status: string;
  created_at: string;
  user_id: string;
  username: string;
  display_name: string;
}

interface RequestsResponse {
  incoming: FriendRequestItem[];
  outgoing: FriendRequestItem[];
}

interface SendRequestResponse {
  request: FriendRequestItem;
}

interface AcceptRequestResponse {
  accepted: boolean;
  friend: FriendItem;
}

interface DeclineRequestResponse {
  declined: boolean;
  id: string;
}

interface CancelRequestResponse {
  canceled: boolean;
  id: string;
  status: string;
}

interface BlockItem {
  user_id: string;
  username: string;
  display_name: string;
  created_at: string;
}

interface BlocksResponse {
  blocks: BlockItem[];
}

interface BlockUserResponse {
  blocked: BlockItem;
}

interface UnblockUserResponse {
  unblocked: boolean;
  user_id: string;
}

interface DirectPeer {
  user_id: string;
  username: string;
  display_name: string;
}

interface ConversationMember {
  user_id: string;
  username: string;
  display_name: string;
  role: 'owner' | 'member';
  status: 'active' | 'invited' | 'left';
  join_seq: number;
  joined_at: string;
}

interface InvitedMember {
  user_id: string;
  username: string;
  display_name: string;
  role: 'owner' | 'member';
  status: 'invited';
  invited_by: string | null;
  updated_at: string;
}

interface LastMessage {
  id: string;
  seq: number;
  sender_id: string;
  sender_username: string;
  sender_display_name: string;
  body: string;
  created_at: string;
}

interface Conversation {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  created_by: string;
  audience_version: number;
  last_seq: number;
  my_status: 'active' | 'invited' | 'left';
  my_role: 'owner' | 'member';
  my_join_seq: number;
  invited_by: string | null;
  created_at: string;
  updated_at: string;
  direct_peer: DirectPeer | null;
  members: ConversationMember[];
  invited_members: InvitedMember[];
  last_message: LastMessage | null;
}

interface ConversationsResponse {
  conversations: Conversation[];
}

interface ConversationResponse {
  conversation: Conversation;
}

interface InviteMembersResponse {
  conversation: Conversation;
  invited_count: number;
}

interface LeaveConversationResponse {
  conversation_id: string;
  status: string;
  audience_version: number;
}

interface SocialMessage {
  id: string;
  conversation_id: string;
  seq: number;
  sender_id: string;
  sender_username: string;
  sender_display_name: string;
  client_msg_id: string;
  body: string;
  created_at: string;
}

interface PollMessagesResponse {
  conversation_id: string;
  audience_version: number;
  last_seq: number;
  my_join_seq: number;
  members: ConversationMember[];
  messages: SocialMessage[];
  has_more: boolean;
}

interface SendMessageResponse {
  message: SocialMessage;
  deduplicated: boolean;
  audience_version: number;
}

interface TestUser {
  id: string;
  username: string;
  displayName: string;
  email: string;
  ctx: APIRequestContext;
}

let msgCounter = 0;

function uniqueClientMsgId(prefix: string): string {
  msgCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${msgCounter}`;
}

function makeRunTag(): string {
  const ts = Date.now().toString(36).slice(-5);
  const rand = Math.floor(Math.random() * 1679616)
    .toString(36)
    .padStart(4, '0');
  return `${ts}${rand}`.toLowerCase();
}

async function createApiContext(): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: DEFAULT_HEADERS,
  });
}

async function expectJson<T>(res: APIResponse, expectedStatus = 200): Promise<T> {
  const status = res.status();
  if (status !== expectedStatus) {
    const raw = await res.text();
    throw new Error(
      `Expected HTTP ${expectedStatus} for ${res.url()}, got ${status}: ${raw}`,
    );
  }
  return (await res.json()) as T;
}

async function expectError(
  res: APIResponse,
  expectedStatus: number,
  expectedMessagePart?: string,
): Promise<string> {
  const raw = await res.text();
  expect(
    res.status(),
    `Expected HTTP ${expectedStatus} for ${res.url()}, got ${res.status()}: ${raw}`,
  ).toBe(expectedStatus);
  if (expectedMessagePart) {
    expect(raw).toContain(expectedMessagePart);
  }
  return raw;
}

async function signupUser(username: string, displayName: string): Promise<TestUser> {
  const normalized = username.toLowerCase();
  expect(normalized).toBe(username);
  const email = `${normalized}@synalogue.test`;
  const ctx = await createApiContext();
  const res = await ctx.post('signup', {
    data: {
      email,
      username: normalized,
      display_name: displayName,
      password: TEST_PASSWORD,
      invite: TEST_INVITE,
    },
  });
  if (!res.ok()) {
    const raw = await res.text();
    await ctx.dispose();
    throw new Error(`Signup failed for ${normalized} (${res.status()}): ${raw}`);
  }
  const body = (await res.json()) as SignupResponse;
  expect(typeof body.id).toBe('string');
  expect(body.id.length).toBeGreaterThan(0);
  return {
    id: body.id,
    username: normalized,
    displayName,
    email,
    ctx,
  };
}

async function establishFriendship(sender: TestUser, recipient: TestUser): Promise<FriendItem> {
  const sendRes = await sender.ctx.post('social/requests', {
    data: { user_id: recipient.id },
  });
  const sent = await expectJson<SendRequestResponse>(sendRes);
  const acceptRes = await recipient.ctx.post(`social/requests/${sent.request.id}/accept`);
  const accepted = await expectJson<AcceptRequestResponse>(acceptRes);
  expect(accepted.accepted).toBe(true);
  return accepted.friend;
}

test.describe.serial('SynaLogue Social REST API 통합 테스트', () => {
  const runTag = makeRunTag();
  let unauthCtx: APIRequestContext;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;

  let directConvId = '';
  let directAudienceVersion = 0;
  let groupConvId = '';
  let groupAudienceVersion = 0;
  let sharedClientMsgKey = '';

  test.beforeAll(async () => {
    unauthCtx = await createApiContext();
    alice = await signupUser(`soc${runTag}a`, `소셜알리스${runTag}`);
    bob = await signupUser(`soc${runTag}b`, `소셜밥${runTag}`);
    carol = await signupUser(`soc${runTag}c`, `소셜캐롤${runTag}`);

    expect(new Set([alice.username, bob.username, carol.username]).size).toBe(3);
    expect(new Set([alice.id, bob.id, carol.id]).size).toBe(3);
    for (const user of [alice, bob, carol]) {
      expect(user.username).toMatch(/^[a-z0-9]+$/);
    }
  });

  test.afterAll(async () => {
    await Promise.all([
      unauthCtx?.dispose(),
      alice?.ctx.dispose(),
      bob?.ctx.dispose(),
      carol?.ctx.dispose(),
    ]);
  });

  test('인증 없는 소셜 API 요청 거부 및 신규 사용자 초기 빈 상태 확인', async () => {
    await expectError(await unauthCtx.get('social/friends'), 401);
    await expectError(await unauthCtx.get('social/requests'), 401);
    await expectError(await unauthCtx.get('social/blocks'), 401);
    await expectError(await unauthCtx.get('social/conversations'), 401);
    await expectError(
      await unauthCtx.get('social/users/search', { params: { q: `soc${runTag}` } }),
      401,
    );
    await expectError(
      await unauthCtx.post('social/requests', { data: { user_id: bob.id } }),
      401,
    );

    const friends = await expectJson<FriendsResponse>(await alice.ctx.get('social/friends'));
    expect(friends.friends).toEqual([]);

    const requests = await expectJson<RequestsResponse>(await alice.ctx.get('social/requests'));
    expect(requests.incoming).toEqual([]);
    expect(requests.outgoing).toEqual([]);

    const blocks = await expectJson<BlocksResponse>(await alice.ctx.get('social/blocks'));
    expect(blocks.blocks).toEqual([]);

    const convs = await expectJson<ConversationsResponse>(
      await alice.ctx.get('social/conversations'),
    );
    expect(convs.conversations).toEqual([]);
  });

  test('사용자 검색: 최소 길이, 본인 제외, 대소문자 무시, 한글 표시 이름 매칭', async () => {
    const emptyRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search'),
    );
    expect(emptyRes.users).toEqual([]);

    const shortRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', { params: { q: 's' } }),
    );
    expect(shortRes.users).toEqual([]);

    const blankShortRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', { params: { q: '  a  ' } }),
    );
    expect(blankShortRes.users).toEqual([]);

    const prefixRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', { params: { q: `soc${runTag}` } }),
    );
    expect(prefixRes.users.map((u) => u.username)).toEqual([bob.username, carol.username]);
    expect(prefixRes.users.every((u) => u.user_id !== alice.id)).toBe(true);
    expect(prefixRes.users.every((u) => u.is_friend === false)).toBe(true);

    const upperRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', {
        params: { q: `  SOC${runTag.toUpperCase()}B  ` },
      }),
    );
    expect(upperRes.users).toHaveLength(1);
    expect(upperRes.users[0].user_id).toBe(bob.id);
    expect(upperRes.users[0].display_name).toBe(bob.displayName);

    const koreanRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', {
        params: { q: `소셜캐롤${runTag}` },
      }),
    );
    expect(koreanRes.users).toHaveLength(1);
    expect(koreanRes.users[0].user_id).toBe(carol.id);

    const noneRes = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', {
        params: { q: `nomatch${runTag}zzz` },
      }),
    );
    expect(noneRes.users).toEqual([]);
  });

  test('친구 요청 검증, 취소/거절/수락, RLS 격리 및 친구 삭제 흐름', async () => {
    await expectError(
      await alice.ctx.post('social/requests', { data: {} }),
      400,
      '대상 사용자 아이디 또는 식별자를 입력해 주세요.',
    );
    await expectError(
      await alice.ctx.post('social/requests', { data: { username: '   ' } }),
      400,
      '사용자 아이디를 입력해 주세요.',
    );
    await expectError(
      await alice.ctx.post('social/requests', { data: { user_id: MISSING_UUID } }),
      404,
    );
    await expectError(
      await alice.ctx.post('social/requests', {
        data: { username: `missing${runTag}user` },
      }),
      404,
    );
    await expectError(
      await alice.ctx.post('social/requests', { data: { user_id: alice.id } }),
      400,
      '자기 자신에게는 친구 요청을 보낼 수 없습니다.',
    );
    await expectError(
      await alice.ctx.post('social/requests', { data: { username: alice.username } }),
      400,
      '자기 자신에게는 친구 요청을 보낼 수 없습니다.',
    );

    // 1) username 정규화(공백+대문자)로 요청 생성
    const req1 = await expectJson<SendRequestResponse>(
      await alice.ctx.post('social/requests', {
        data: { username: `  ${bob.username.toUpperCase()}  ` },
      }),
    );
    expect(req1.request.status).toBe('pending');
    expect(req1.request.user_id).toBe(bob.id);
    expect(req1.request.username).toBe(bob.username);

    // 중복 요청 및 역방향 요청 충돌 검증
    await expectError(
      await alice.ctx.post('social/requests', { data: { user_id: bob.id } }),
      409,
      '이미 친구 요청을 보냈습니다.',
    );
    await expectError(
      await bob.ctx.post('social/requests', { data: { user_id: alice.id } }),
      409,
      '상대방이 이미 친구 요청을 보냈습니다.',
    );

    // 목록 가시성 및 RLS 검증
    const aliceReqs = await expectJson<RequestsResponse>(await alice.ctx.get('social/requests'));
    expect(aliceReqs.outgoing.map((r) => r.id)).toEqual([req1.request.id]);
    expect(aliceReqs.incoming).toEqual([]);

    const bobReqs = await expectJson<RequestsResponse>(await bob.ctx.get('social/requests'));
    expect(bobReqs.incoming.map((r) => r.id)).toEqual([req1.request.id]);
    expect(bobReqs.incoming[0].user_id).toBe(alice.id);
    expect(bobReqs.outgoing).toEqual([]);

    const carolReqs = await expectJson<RequestsResponse>(await carol.ctx.get('social/requests'));
    expect(carolReqs.incoming).toEqual([]);
    expect(carolReqs.outgoing).toEqual([]);

    // 제3자(Carol)는 RLS로 인해 요청 행 조회 불가(404), 발신자(Alice)는 수락/거절 불가(403)
    await expectError(await carol.ctx.post(`social/requests/${req1.request.id}/accept`), 404);
    await expectError(await carol.ctx.post(`social/requests/${req1.request.id}/decline`), 404);
    await expectError(await carol.ctx.delete(`social/requests/${req1.request.id}`), 404);
    await expectError(await alice.ctx.post(`social/requests/${req1.request.id}/accept`), 403);
    await expectError(await alice.ctx.post(`social/requests/${req1.request.id}/decline`), 403);

    // 발신자 취소 -> status = 'canceled'
    const canceled = await expectJson<CancelRequestResponse>(
      await alice.ctx.delete(`social/requests/${req1.request.id}`),
    );
    expect(canceled).toEqual({
      canceled: true,
      id: req1.request.id,
      status: 'canceled',
    });
    await expectError(
      await alice.ctx.delete(`social/requests/${req1.request.id}`),
      409,
      '이미 처리된 친구 요청입니다.',
    );
    await expectError(
      await bob.ctx.post(`social/requests/${req1.request.id}/accept`),
      409,
      '이미 처리된 친구 요청입니다.',
    );

    // 2) 재요청 후 수신자 거절 -> decline
    const req2 = await expectJson<SendRequestResponse>(
      await alice.ctx.post('social/requests', { data: { user_id: bob.id } }),
    );
    const declined = await expectJson<DeclineRequestResponse>(
      await bob.ctx.post(`social/requests/${req2.request.id}/decline`),
    );
    expect(declined).toEqual({ declined: true, id: req2.request.id });
    await expectError(
      await bob.ctx.post(`social/requests/${req2.request.id}/decline`),
      409,
      '이미 처리된 친구 요청입니다.',
    );

    // 3) 재요청 후 수신자가 DELETE로 취소 -> status = 'declined'
    const req3 = await expectJson<SendRequestResponse>(
      await alice.ctx.post('social/requests', { data: { user_id: bob.id } }),
    );
    const recipientCanceled = await expectJson<CancelRequestResponse>(
      await bob.ctx.delete(`social/requests/${req3.request.id}`),
    );
    expect(recipientCanceled).toEqual({
      canceled: true,
      id: req3.request.id,
      status: 'declined',
    });

    // 4) 재요청 후 수락 -> 친구 관계 형성
    const req4 = await expectJson<SendRequestResponse>(
      await alice.ctx.post('social/requests', { data: { user_id: bob.id } }),
    );
    const accepted = await expectJson<AcceptRequestResponse>(
      await bob.ctx.post(`social/requests/${req4.request.id}/accept`),
    );
    expect(accepted.accepted).toBe(true);
    expect(accepted.friend.user_id).toBe(alice.id);
    expect(accepted.friend.username).toBe(alice.username);

    await expectError(
      await bob.ctx.post(`social/requests/${req4.request.id}/accept`),
      409,
      '이미 처리된 친구 요청입니다.',
    );
    await expectError(
      await alice.ctx.post('social/requests', { data: { user_id: bob.id } }),
      409,
      '이미 친구로 등록된 사용자입니다.',
    );

    // 양측 친구 목록 및 검색의 is_friend 반영 확인
    const aliceFriends = await expectJson<FriendsResponse>(await alice.ctx.get('social/friends'));
    expect(aliceFriends.friends.map((f) => f.user_id)).toEqual([bob.id]);

    const bobFriends = await expectJson<FriendsResponse>(await bob.ctx.get('social/friends'));
    expect(bobFriends.friends.map((f) => f.user_id)).toEqual([alice.id]);

    const searchAfterFriend = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', { params: { q: `soc${runTag}` } }),
    );
    const bobEntry = searchAfterFriend.users.find((u) => u.user_id === bob.id);
    const carolEntry = searchAfterFriend.users.find((u) => u.user_id === carol.id);
    expect(bobEntry?.is_friend).toBe(true);
    expect(carolEntry?.is_friend).toBe(false);

    // 친구 삭제 검증
    await expectError(
      await alice.ctx.delete(`social/friends/${alice.id}`),
      400,
      '유효하지 않은 대상입니다.',
    );
    await expectError(await alice.ctx.delete(`social/friends/${carol.id}`), 404);

    const removed = await expectJson<RemoveFriendResponse>(
      await alice.ctx.delete(`social/friends/${bob.id}`),
    );
    expect(removed).toEqual({ removed: true, user_id: bob.id });
    await expectError(await alice.ctx.delete(`social/friends/${bob.id}`), 404);

    expect(
      (await expectJson<FriendsResponse>(await alice.ctx.get('social/friends'))).friends,
    ).toEqual([]);
    expect(
      (await expectJson<FriendsResponse>(await bob.ctx.get('social/friends'))).friends,
    ).toEqual([]);

    // 이후 대화 테스트를 위해 Alice<->Bob, Alice<->Carol 친구 관계 설정 (Bob과 Carol은 비친구 유지)
    await establishFriendship(alice, bob);
    await establishFriendship(alice, carol);

    const aliceFinalFriends = await expectJson<FriendsResponse>(
      await alice.ctx.get('social/friends'),
    );
    expect(aliceFinalFriends.friends.map((f) => f.user_id).sort()).toEqual(
      [bob.id, carol.id].sort(),
    );
  });

  test('1:1 대화 생성, 비참여자 접근 차단, 메시지 검증/페이지네이션 및 client_msg_id 중복 방지', async () => {
    // 1:1 대화 생성 가드
    await expectError(
      await alice.ctx.post('social/conversations/direct', { data: { friend_id: alice.id } }),
      400,
      '자기 자신과는 1:1 대화를 시작할 수 없습니다.',
    );
    await expectError(
      await bob.ctx.post('social/conversations/direct', { data: { friend_id: carol.id } }),
      400,
      '수락된 친구와만 1:1 대화를 시작할 수 있습니다.',
    );

    // Alice -> Bob 1:1 대화 시작
    const opened = await expectJson<ConversationResponse>(
      await alice.ctx.post('social/conversations/direct', { data: { friend_id: bob.id } }),
    );
    directConvId = opened.conversation.id;
    directAudienceVersion = opened.conversation.audience_version;

    expect(opened.conversation.kind).toBe('direct');
    expect(opened.conversation.title).toBe('');
    expect(opened.conversation.audience_version).toBe(1);
    expect(opened.conversation.last_seq).toBe(0);
    expect(opened.conversation.my_status).toBe('active');
    expect(opened.conversation.my_role).toBe('owner');
    expect(opened.conversation.my_join_seq).toBe(0);
    expect(opened.conversation.direct_peer?.user_id).toBe(bob.id);
    expect(opened.conversation.members.map((m) => m.user_id).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect(opened.conversation.last_message).toBeNull();

    // 1:1 대화 재오픈 멱등성 (Alice, Bob 모두 동일 conversation 반환)
    const reopenedByAlice = await expectJson<ConversationResponse>(
      await alice.ctx.post('social/conversations/direct', { data: { friend_id: bob.id } }),
    );
    expect(reopenedByAlice.conversation.id).toBe(directConvId);
    expect(reopenedByAlice.conversation.audience_version).toBe(1);

    const openedByBob = await expectJson<ConversationResponse>(
      await bob.ctx.post('social/conversations/direct', { data: { friend_id: alice.id } }),
    );
    expect(openedByBob.conversation.id).toBe(directConvId);
    expect(openedByBob.conversation.my_role).toBe('member');
    expect(openedByBob.conversation.direct_peer?.user_id).toBe(alice.id);

    // 1:1 대화에는 초대 불가
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/invite`, {
        data: { user_id: carol.id },
      }),
      400,
      '1:1 대화에는 다른 사용자를 초대할 수 없습니다.',
    );

    // 비참여자(Carol)의 대화/메시지/상태 변경 접근 전면 차단 (RLS -> 404)
    await expectError(await carol.ctx.get(`social/conversations/${directConvId}`), 404);
    await expectError(await carol.ctx.get(`social/conversations/${directConvId}/messages`), 404);
    await expectError(
      await carol.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '비참여자 침입 시도',
          client_msg_id: uniqueClientMsgId('intrude'),
          expected_audience_version: 1,
        },
      }),
      404,
    );
    await expectError(await carol.ctx.post(`social/conversations/${directConvId}/leave`), 404);
    await expectError(await carol.ctx.post(`social/conversations/${directConvId}/rejoin`), 404);
    await expectError(
      await carol.ctx.post(`social/conversations/${directConvId}/invite`, {
        data: { user_id: alice.id },
      }),
      404,
    );
    const carolConvs = await expectJson<ConversationsResponse>(
      await carol.ctx.get('social/conversations'),
    );
    expect(carolConvs.conversations.some((c) => c.id === directConvId)).toBe(false);

    // 메시지 입력 유효성 검증
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '   ',
          client_msg_id: uniqueClientMsgId('empty'),
          expected_audience_version: 1,
        },
      }),
      400,
      '메시지 내용은 1~4000자 이내로 입력해 주세요.',
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '가'.repeat(4001),
          client_msg_id: uniqueClientMsgId('long'),
          expected_audience_version: 1,
        },
      }),
      400,
      '메시지 내용은 1~4000자 이내로 입력해 주세요.',
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '키 누락 테스트',
          client_msg_id: '   ',
          expected_audience_version: 1,
        },
      }),
      400,
      '유효한 메시지 중복 방지 키가 필요합니다.',
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '키 길이 초과 테스트',
          client_msg_id: 'k'.repeat(129),
          expected_audience_version: 1,
        },
      }),
      400,
      '유효한 메시지 중복 방지 키가 필요합니다.',
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '버전 불일치 테스트',
          client_msg_id: uniqueClientMsgId('badver'),
          expected_audience_version: 99,
        },
      }),
      409,
      '대화 참여자가 변경되었습니다.',
    );

    // 메시지 전송 및 trim 확인
    sharedClientMsgKey = uniqueClientMsgId('dedup-key');
    const msg1 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '  안녕하세요 밥! 첫 메시지입니다.  ',
          client_msg_id: sharedClientMsgKey,
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(msg1.deduplicated).toBe(false);
    expect(msg1.audience_version).toBe(1);
    expect(msg1.message.seq).toBe(1);
    expect(msg1.message.body).toBe('안녕하세요 밥! 첫 메시지입니다.');
    expect(msg1.message.sender_id).toBe(alice.id);
    expect(msg1.message.client_msg_id).toBe(sharedClientMsgKey);

    // 동일 발신자 + 동일 client_msg_id 재전송 -> deduplicated: true, 기존 메시지 그대로 반환
    const msg1Retry = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '다른 본문으로 재시도',
          client_msg_id: sharedClientMsgKey,
          expected_audience_version: 999,
        },
      }),
    );
    expect(msg1Retry.deduplicated).toBe(true);
    expect(msg1Retry.message.id).toBe(msg1.message.id);
    expect(msg1Retry.message.seq).toBe(1);
    expect(msg1Retry.message.body).toBe('안녕하세요 밥! 첫 메시지입니다.');

    // 다른 발신자(Bob)는 동일한 client_msg_id 사용 가능 (발신자 단위 스코프)
    const msg2 = await expectJson<SendMessageResponse>(
      await bob.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '반가워요 알리스!',
          client_msg_id: sharedClientMsgKey,
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(msg2.deduplicated).toBe(false);
    expect(msg2.message.seq).toBe(2);
    expect(msg2.message.sender_id).toBe(bob.id);

    // 페이지네이션 검증을 위해 2건 추가 전송 (총 seq 1..4)
    const msg3 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '세 번째 메시지',
          client_msg_id: uniqueClientMsgId('d3'),
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(msg3.message.seq).toBe(3);

    const msg4 = await expectJson<SendMessageResponse>(
      await bob.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '네 번째 메시지',
          client_msg_id: uniqueClientMsgId('d4'),
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(msg4.message.seq).toBe(4);

    // 페이지네이션: limit=2, after_seq=0 -> [1, 2], has_more=true
    const page1 = await expectJson<PollMessagesResponse>(
      await alice.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 0, limit: 2 },
      }),
    );
    expect(page1.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(page1.has_more).toBe(true);
    expect(page1.last_seq).toBe(4);
    expect(page1.my_join_seq).toBe(0);
    expect(page1.audience_version).toBe(1);
    expect(page1.members).toHaveLength(2);

    // 페이지네이션: after_seq=2, limit=2 -> [3, 4], has_more=false
    const page2 = await expectJson<PollMessagesResponse>(
      await bob.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 2, limit: 2 },
      }),
    );
    expect(page2.messages.map((m) => m.seq)).toEqual([3, 4]);
    expect(page2.has_more).toBe(false);

    // 페이지네이션: after_seq=4 -> []
    const page3 = await expectJson<PollMessagesResponse>(
      await alice.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 4, limit: 10 },
      }),
    );
    expect(page3.messages).toEqual([]);
    expect(page3.has_more).toBe(false);

    const convDetail = await expectJson<ConversationResponse>(
      await alice.ctx.get(`social/conversations/${directConvId}`),
    );
    expect(convDetail.conversation.last_seq).toBe(4);
    expect(convDetail.conversation.last_message?.seq).toBe(4);
    expect(convDetail.conversation.last_message?.body).toBe('네 번째 메시지');
  });

  test('그룹 대화 생성, 초대 시 audience_version 충돌 및 신규 초대자 과거 메시지 차단', async () => {
    // 그룹 생성 유효성 검증
    await expectError(
      await alice.ctx.post('social/conversations/group', {
        data: { title: '   ', member_ids: [bob.id] },
      }),
      400,
      '그룹 대화 이름은 1~100자 이내로 입력해 주세요.',
    );
    await expectError(
      await alice.ctx.post('social/conversations/group', {
        data: { title: '방'.repeat(101), member_ids: [bob.id] },
      }),
      400,
      '그룹 대화 이름은 1~100자 이내로 입력해 주세요.',
    );
    await expectError(
      await alice.ctx.post('social/conversations/group', {
        data: { title: '혼자 방', member_ids: [alice.id] },
      }),
      400,
      '그룹 대화에 초대할 친구를 1명 이상 선택해 주세요.',
    );
    // Bob은 Carol과 친구가 아니므로 초대 불가
    await expectError(
      await bob.ctx.post('social/conversations/group', {
        data: { title: '비친구 포함 방', member_ids: [alice.id, carol.id] },
      }),
      400,
      '수락된 친구만 그룹 대화에 초대할 수 있습니다.',
    );

    // Alice가 Bob을 포함해 그룹 생성 (중복 ID 및 본인 ID 포함 시 자동 정리 확인)
    const created = await expectJson<ConversationResponse>(
      await alice.ctx.post('social/conversations/group', {
        data: {
          title: '  SynaLogue 팀 채팅  ',
          member_ids: [bob.id, bob.id, alice.id],
        },
      }),
    );
    groupConvId = created.conversation.id;
    groupAudienceVersion = created.conversation.audience_version;

    expect(created.conversation.kind).toBe('group');
    expect(created.conversation.title).toBe('SynaLogue 팀 채팅');
    expect(created.conversation.audience_version).toBe(1);
    expect(created.conversation.last_seq).toBe(0);
    expect(created.conversation.direct_peer).toBeNull();
    expect(created.conversation.my_status).toBe('active');
    expect(created.conversation.my_role).toBe('owner');
    expect(created.conversation.members.map((m) => m.user_id)).toEqual([alice.id]);
    expect(created.conversation.invited_members.map((m) => m.user_id)).toEqual([bob.id]);
    expect(created.conversation.invited_members[0].status).toBe('invited');
    expect(created.conversation.invited_members[0].invited_by).toBe(alice.id);

    // 초대 대기 상태의 Bob은 수락 전까지 참여자 목록/메시지 열람 및 전송/초대 불가
    const bobPendingDetail = await expectJson<ConversationResponse>(
      await bob.ctx.get(`social/conversations/${groupConvId}`),
    );
    expect(bobPendingDetail.conversation.my_status).toBe('invited');
    expect(bobPendingDetail.conversation.invited_by).toBe(alice.id);
    expect(bobPendingDetail.conversation.members).toEqual([]);
    expect(bobPendingDetail.conversation.invited_members).toEqual([]);
    expect(bobPendingDetail.conversation.last_message).toBeNull();

    await expectError(await bob.ctx.get(`social/conversations/${groupConvId}/messages`), 403);
    await expectError(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '초대 수락 전 밥 전송 시도',
          client_msg_id: uniqueClientMsgId('bob-pending-send'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
      403,
    );
    await expectError(
      await bob.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: alice.id },
      }),
      403,
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: bob.id },
      }),
      409,
      '선택한 친구가 이미 대화에 참여 중이거나 초대 대기 중입니다.',
    );

    // Bob이 명시적으로 초대 수락(/rejoin) -> audience_version 1 -> 2 증가
    const bobAccepted = await expectJson<ConversationResponse>(
      await bob.ctx.post(`social/conversations/${groupConvId}/rejoin`),
    );
    expect(bobAccepted.conversation.my_status).toBe('active');
    expect(bobAccepted.conversation.my_join_seq).toBe(0);
    expect(bobAccepted.conversation.audience_version).toBe(2);
    expect(bobAccepted.conversation.members.map((m) => m.user_id).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect(bobAccepted.conversation.invited_members).toEqual([]);
    groupAudienceVersion = bobAccepted.conversation.audience_version;

    // Carol 초대 전 메시지 2건 전송 (기존 대화와 동일 client_msg_id 재사용 가능 확인)
    const gMsg1 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '초대 전 기밀 메시지 1',
          client_msg_id: sharedClientMsgKey,
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg1.deduplicated).toBe(false);
    expect(gMsg1.message.seq).toBe(1);

    const gMsg2 = await expectJson<SendMessageResponse>(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '초대 전 기밀 메시지 2',
          client_msg_id: uniqueClientMsgId('g2'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg2.message.seq).toBe(2);

    // 초대 전 Carol 접근 불가 (404)
    await expectError(await carol.ctx.get(`social/conversations/${groupConvId}`), 404);
    await expectError(await carol.ctx.get(`social/conversations/${groupConvId}/messages`), 404);

    // 초대 검증: 빈 대상(400), 이미 참여 중인 Bob(409), 비친구 초대 시도(400)
    await expectError(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_ids: [alice.id] },
      }),
      400,
      '초대할 친구를 선택해 주세요.',
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: bob.id },
      }),
      409,
      '선택한 친구가 이미 대화에 참여 중이거나 초대 대기 중입니다.',
    );
    await expectError(
      await bob.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: carol.id },
      }),
      400,
      '수락된 친구만 그룹 대화에 초대할 수 있습니다.',
    );

    // Alice가 Carol 초대 -> 초대 대기 상태에서는 audience_version(2) 유지
    const invited = await expectJson<InviteMembersResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: carol.id },
      }),
    );
    expect(invited.invited_count).toBe(1);
    expect(invited.conversation.audience_version).toBe(2);
    expect(invited.conversation.members.map((m) => m.user_id).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect(invited.conversation.invited_members.map((m) => m.user_id)).toEqual([carol.id]);
    expect(invited.conversation.invited_members[0].status).toBe('invited');
    expect(invited.conversation.invited_members[0].invited_by).toBe(alice.id);

    // 초대 대기 중인 Carol 중복 초대 불가 (409)
    await expectError(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: carol.id },
      }),
      409,
      '선택한 친구가 이미 대화에 참여 중이거나 초대 대기 중입니다.',
    );

    // 초대 대기 상태의 Carol은 메시지/참여자 목록 열람 및 전송/초대 불가
    const carolPendingConv = await expectJson<ConversationResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}`),
    );
    expect(carolPendingConv.conversation.my_status).toBe('invited');
    expect(carolPendingConv.conversation.invited_by).toBe(alice.id);
    expect(carolPendingConv.conversation.members).toEqual([]);
    expect(carolPendingConv.conversation.invited_members).toEqual([]);
    expect(carolPendingConv.conversation.last_message).toBeNull();

    await expectError(await carol.ctx.get(`social/conversations/${groupConvId}/messages`), 403);
    await expectError(
      await carol.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '초대 수락 전 캐롤 전송 시도',
          client_msg_id: uniqueClientMsgId('carol-pending-send'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
      403,
    );
    await expectError(
      await carol.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: bob.id },
      }),
      403,
    );

    // Carol이 명시적으로 초대 수락(/rejoin) -> audience_version 2 -> 3 증가, Carol의 join_seq = 2
    const carolAccepted = await expectJson<ConversationResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/rejoin`),
    );
    expect(carolAccepted.conversation.my_status).toBe('active');
    expect(carolAccepted.conversation.my_join_seq).toBe(2);
    expect(carolAccepted.conversation.audience_version).toBe(3);
    expect(carolAccepted.conversation.members.map((m) => m.user_id).sort()).toEqual(
      [alice.id, bob.id, carol.id].sort(),
    );
    expect(carolAccepted.conversation.invited_members).toEqual([]);
    expect(carolAccepted.conversation.last_message).toBeNull();
    groupAudienceVersion = carolAccepted.conversation.audience_version;

    // 참여자 변경(audience_version=3) 이후 구 버전(2)으로 전송 시도 -> 409 충돌
    await expectError(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '구 버전으로 전송 시도',
          client_msg_id: uniqueClientMsgId('stale-after-invite'),
          expected_audience_version: 2,
        },
      }),
      409,
      '대화 참여자가 변경되었습니다.',
    );

    // Bob이 최신 참여자/버전 확인 후 새 버전(3)으로 전송 성공 (seq=3)
    const bobPoll = await expectJson<PollMessagesResponse>(
      await bob.ctx.get(`social/conversations/${groupConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(bobPoll.audience_version).toBe(3);
    expect(bobPoll.members).toHaveLength(3);

    const gMsg3 = await expectJson<SendMessageResponse>(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '캐롤님 합류 후 첫 메시지',
          client_msg_id: uniqueClientMsgId('g3'),
          expected_audience_version: bobPoll.audience_version,
        },
      }),
    );
    expect(gMsg3.message.seq).toBe(3);
    expect(gMsg3.audience_version).toBe(3);

    // 신규 초대자 Carol은 초대 이전 메시지(seq 1, 2) 열람 불가, seq 3만 조회 가능
    const carolConv = await expectJson<ConversationResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}`),
    );
    expect(carolConv.conversation.my_status).toBe('active');
    expect(carolConv.conversation.my_join_seq).toBe(2);
    expect(carolConv.conversation.last_message?.seq).toBe(3);

    const carolPoll = await expectJson<PollMessagesResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(carolPoll.my_join_seq).toBe(2);
    expect(carolPoll.last_seq).toBe(3);
    expect(carolPoll.messages.map((m) => m.seq)).toEqual([3]);
    expect(carolPoll.messages[0].body).toBe('캐롤님 합류 후 첫 메시지');
  });

  test('나가기, 나간 상태 차단, 재입장/재초대 시 과거 및 부재중 메시지 전면 차단과 재입장 후 dedup 키 충돌', async () => {
    // Carol이 나가기 전 메시지 전송 (seq=4) 및 client_msg_id 기록
    const carolPreLeaveKey = uniqueClientMsgId('carol-pre-leave');
    const gMsg4 = await expectJson<SendMessageResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '나가기 직전 캐롤 메시지',
          client_msg_id: carolPreLeaveKey,
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg4.message.seq).toBe(4);

    // 참여 중 상태에서 재입장 시도 -> 409
    await expectError(
      await carol.ctx.post(`social/conversations/${groupConvId}/rejoin`),
      409,
      '이미 참여 중인 대화입니다.',
    );

    // Carol 그룹 나가기 -> audience_version 3 -> 4
    const leftRes = await expectJson<LeaveConversationResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/leave`),
    );
    expect(leftRes).toEqual({
      conversation_id: groupConvId,
      status: 'left',
      audience_version: 4,
    });
    groupAudienceVersion = leftRes.audience_version;

    // 중복 나가기 거부 (RLS 정책에 따라 403/404 또는 409)
    const dupLeaveRes = await carol.ctx.post(`social/conversations/${groupConvId}/leave`);
    expect([403, 404, 409]).toContain(dupLeaveRes.status());
    if (dupLeaveRes.status() === 409) {
      expect(await dupLeaveRes.text()).toContain('이미 나간 대화입니다.');
    }

    // 나간 상태의 Carol: 대화 메타에서 members=[] 및 last_message=null, 메시지 조회/전송/초대/임의 재입장 차단
    const leftDetail = await expectJson<ConversationResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}`),
    );
    expect(leftDetail.conversation.my_status).toBe('left');
    expect(leftDetail.conversation.members).toEqual([]);
    expect(leftDetail.conversation.invited_members).toEqual([]);
    expect(leftDetail.conversation.last_message).toBeNull();

    const leftList = await expectJson<ConversationsResponse>(
      await carol.ctx.get('social/conversations'),
    );
    const listedGroup = leftList.conversations.find((c) => c.id === groupConvId);
    expect(listedGroup?.my_status).toBe('left');
    expect(listedGroup?.members).toEqual([]);
    expect(listedGroup?.last_message).toBeNull();

    await expectError(await carol.ctx.get(`social/conversations/${groupConvId}/messages`), 403);
    const leftSendRes = await carol.ctx.post(`social/conversations/${groupConvId}/messages`, {
      data: {
        body: '나간 상태 전송 시도',
        client_msg_id: uniqueClientMsgId('left-send'),
        expected_audience_version: groupAudienceVersion,
      },
    });
    expect([403, 404]).toContain(leftSendRes.status());

    const leftInviteRes = await carol.ctx.post(`social/conversations/${groupConvId}/invite`, {
      data: { user_id: bob.id },
    });
    expect([403, 404]).toContain(leftInviteRes.status());

    // 그룹 대화에서 나간 상태에서는 재초대 없이 임의 재입장 불가
    const selfRejoinDenied = await carol.ctx.post(`social/conversations/${groupConvId}/rejoin`);
    expect([403, 404]).toContain(selfRejoinDenied.status());

    // 나가기로 audience_version이 4가 되었으므로 Alice가 구 버전(3)으로 전송 시 409
    await expectError(
      await alice.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '나가기 반영 전 전송 시도',
          client_msg_id: uniqueClientMsgId('stale-after-leave'),
          expected_audience_version: 3,
        },
      }),
      409,
      '대화 참여자가 변경되었습니다.',
    );

    // Carol 부재중 메시지 2건 전송 (seq 5, 6)
    const gMsg5 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '캐롤 부재중 비밀 메시지 A',
          client_msg_id: uniqueClientMsgId('g5'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg5.message.seq).toBe(5);

    const gMsg6 = await expectJson<SendMessageResponse>(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '캐롤 부재중 비밀 메시지 B',
          client_msg_id: uniqueClientMsgId('g6'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg6.message.seq).toBe(6);

    // 재초대 전에는 여전히 재입장 불가
    const stillNoSelfRejoin = await carol.ctx.post(`social/conversations/${groupConvId}/rejoin`);
    expect([403, 404]).toContain(stillNoSelfRejoin.status());

    // Alice가 Carol 재초대 -> 수락 전까지 audience_version(4) 유지 및 메시지 접근 차단
    const reinviteFirst = await expectJson<InviteMembersResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_id: carol.id },
      }),
    );
    expect(reinviteFirst.invited_count).toBe(1);
    expect(reinviteFirst.conversation.audience_version).toBe(4);
    expect(reinviteFirst.conversation.invited_members.map((m) => m.user_id)).toEqual([carol.id]);

    const carolPendingReinvite = await expectJson<ConversationResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}`),
    );
    expect(carolPendingReinvite.conversation.my_status).toBe('invited');
    expect(carolPendingReinvite.conversation.members).toEqual([]);
    expect(carolPendingReinvite.conversation.last_message).toBeNull();
    await expectError(await carol.ctx.get(`social/conversations/${groupConvId}/messages`), 403);
    await expectError(
      await carol.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '재초대 수락 전 전송 시도',
          client_msg_id: uniqueClientMsgId('carol-reinvite-pending-send'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
      403,
    );

    // Carol 재초대 수락(/rejoin) -> audience_version 4 -> 5, my_join_seq = 6, last_message = null
    const rejoined = await expectJson<ConversationResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/rejoin`),
    );
    expect(rejoined.conversation.my_status).toBe('active');
    expect(rejoined.conversation.my_join_seq).toBe(6);
    expect(rejoined.conversation.audience_version).toBe(5);
    expect(rejoined.conversation.last_message).toBeNull();
    expect(rejoined.conversation.members).toHaveLength(3);
    expect(rejoined.conversation.invited_members).toEqual([]);
    groupAudienceVersion = rejoined.conversation.audience_version;

    // 재입장 직후 after_seq=0 및 after_seq=1 조회 -> 과거/부재중 메시지(seq 1..6) 전부 거부되어 빈 배열
    const carolAfterRejoin0 = await expectJson<PollMessagesResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(carolAfterRejoin0.my_join_seq).toBe(6);
    expect(carolAfterRejoin0.last_seq).toBe(6);
    expect(carolAfterRejoin0.audience_version).toBe(5);
    expect(carolAfterRejoin0.messages).toEqual([]);

    const carolAfterRejoin1 = await expectJson<PollMessagesResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}/messages`, {
        params: { after_seq: 1 },
      }),
    );
    expect(carolAfterRejoin1.messages).toEqual([]);

    // 재초대 수락으로 audience_version=5 증가 -> Bob의 구 버전(4) 전송 409
    await expectError(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '재입장 미확인 전송 시도',
          client_msg_id: uniqueClientMsgId('stale-after-rejoin'),
          expected_audience_version: 4,
        },
      }),
      409,
      '대화 참여자가 변경되었습니다.',
    );

    // 재입장 이후 새 메시지 전송 (seq=7) -> Carol은 오직 seq=7만 열람 가능
    const gMsg7 = await expectJson<SendMessageResponse>(
      await bob.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '재입장 후 새로운 메시지',
          client_msg_id: uniqueClientMsgId('g7'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg7.message.seq).toBe(7);

    const carolPostRejoinPoll = await expectJson<PollMessagesResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(carolPostRejoinPoll.messages.map((m) => m.seq)).toEqual([7]);
    expect(carolPostRejoinPoll.messages[0].body).toBe('재입장 후 새로운 메시지');

    // 재입장 후 과거(seq <= join_seq)에 사용했던 client_msg_id 재사용 시 RLS로 기존행 비가시 + UNIQUE 제약(23505) -> 409
    await expectError(
      await carol.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '과거 중복 방지 키 재사용 시도',
          client_msg_id: carolPreLeaveKey,
          expected_audience_version: groupAudienceVersion,
        },
      }),
      409,
      '이미 사용된 메시지 중복 방지 키입니다.',
    );

    // 새 키로는 정상 전송 (seq=8)
    const gMsg8 = await expectJson<SendMessageResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '새 키로 정상 전송',
          client_msg_id: uniqueClientMsgId('g8'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg8.message.seq).toBe(8);

    // 다시 나간 뒤 재초대 거절 -> 재입장 불가, 재초대 후 명시적 수락 시 join_seq 갱신 및 과거 메시지 차단
    const leaveAgain = await expectJson<LeaveConversationResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/leave`),
    );
    expect(leaveAgain.audience_version).toBe(6);
    groupAudienceVersion = leaveAgain.audience_version;

    const gMsg9 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/messages`, {
        data: {
          body: '재초대 전 부재중 메시지',
          client_msg_id: uniqueClientMsgId('g9'),
          expected_audience_version: groupAudienceVersion,
        },
      }),
    );
    expect(gMsg9.message.seq).toBe(9);

    const noRejoinBeforeSecondInvite = await carol.ctx.post(
      `social/conversations/${groupConvId}/rejoin`,
    );
    expect([403, 404]).toContain(noRejoinBeforeSecondInvite.status());

    const reinvited = await expectJson<InviteMembersResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_ids: [carol.id] },
      }),
    );
    expect(reinvited.invited_count).toBe(1);
    expect(reinvited.conversation.audience_version).toBe(6);
    expect(reinvited.conversation.invited_members.map((m) => m.user_id)).toEqual([carol.id]);

    // 초대 거절(/leave) 시 audience_version 변화 없음(6) 및 재입장 불가
    const declinedInvite = await expectJson<LeaveConversationResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/leave`),
    );
    expect(declinedInvite).toEqual({
      conversation_id: groupConvId,
      status: 'left',
      audience_version: 6,
    });
    const noRejoinAfterDecline = await carol.ctx.post(
      `social/conversations/${groupConvId}/rejoin`,
    );
    expect([403, 404]).toContain(noRejoinAfterDecline.status());

    // 다시 재초대 후 수락 전 메시지 차단 확인 -> 명시적 수락(/rejoin)으로 audience_version 6 -> 7
    const reinvitedAgain = await expectJson<InviteMembersResponse>(
      await alice.ctx.post(`social/conversations/${groupConvId}/invite`, {
        data: { user_ids: [carol.id] },
      }),
    );
    expect(reinvitedAgain.invited_count).toBe(1);
    expect(reinvitedAgain.conversation.audience_version).toBe(6);
    await expectError(await carol.ctx.get(`social/conversations/${groupConvId}/messages`), 403);

    const carolAcceptedAgain = await expectJson<ConversationResponse>(
      await carol.ctx.post(`social/conversations/${groupConvId}/rejoin`),
    );
    expect(carolAcceptedAgain.conversation.my_status).toBe('active');
    expect(carolAcceptedAgain.conversation.my_join_seq).toBe(9);
    expect(carolAcceptedAgain.conversation.audience_version).toBe(7);
    expect(carolAcceptedAgain.conversation.last_message).toBeNull();
    groupAudienceVersion = carolAcceptedAgain.conversation.audience_version;

    const carolAfterReinvite = await expectJson<PollMessagesResponse>(
      await carol.ctx.get(`social/conversations/${groupConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(carolAfterReinvite.my_join_seq).toBe(9);
    expect(carolAfterReinvite.last_seq).toBe(9);
    expect(carolAfterReinvite.messages).toEqual([]);

    // 1:1 대화 나가기 후 POST /conversations/direct 로 재오픈 시에도 join_seq 갱신 및 과거 메시지 차단
    const directLeave = await expectJson<LeaveConversationResponse>(
      await bob.ctx.post(`social/conversations/${directConvId}/leave`),
    );
    expect(directLeave.status).toBe('left');
    expect(directLeave.audience_version).toBe(2);
    directAudienceVersion = directLeave.audience_version;

    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '1:1 구 버전 전송 시도',
          client_msg_id: uniqueClientMsgId('d-stale'),
          expected_audience_version: 1,
        },
      }),
      409,
      '대화 참여자가 변경되었습니다.',
    );

    const dMsg5 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '1:1 밥 부재중 메시지',
          client_msg_id: uniqueClientMsgId('d5'),
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(dMsg5.message.seq).toBe(5);

    const bobDirectReopen = await expectJson<ConversationResponse>(
      await bob.ctx.post('social/conversations/direct', {
        data: { friend_id: alice.id },
      }),
    );
    expect(bobDirectReopen.conversation.id).toBe(directConvId);
    expect(bobDirectReopen.conversation.my_status).toBe('active');
    expect(bobDirectReopen.conversation.my_join_seq).toBe(5);
    expect(bobDirectReopen.conversation.audience_version).toBe(3);
    expect(bobDirectReopen.conversation.last_message).toBeNull();
    directAudienceVersion = bobDirectReopen.conversation.audience_version;

    const bobDirectPollBefore = await expectJson<PollMessagesResponse>(
      await bob.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(bobDirectPollBefore.messages).toEqual([]);
    expect(bobDirectPollBefore.my_join_seq).toBe(5);

    const dMsg6 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '1:1 재오픈 이후 새 메시지',
          client_msg_id: uniqueClientMsgId('d6'),
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(dMsg6.message.seq).toBe(6);

    const bobDirectPollAfter = await expectJson<PollMessagesResponse>(
      await bob.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(bobDirectPollAfter.messages.map((m) => m.seq)).toEqual([6]);
    expect(bobDirectPollAfter.messages[0].body).toBe('1:1 재오픈 이후 새 메시지');
  });

  test('차단/차단해제: 친구 관계 해제, 대기 요청 자동 거절, 검색 은닉, 1:1 메시지/재입장 차단 및 복구', async () => {
    // 차단 입력 검증
    await expectError(
      await alice.ctx.post('social/blocks', { data: { user_id: alice.id } }),
      400,
      '자기 자신은 차단할 수 없습니다.',
    );
    await expectError(
      await alice.ctx.post('social/blocks', { data: { user_id: MISSING_UUID } }),
      404,
    );
    await expectError(await alice.ctx.delete(`social/blocks/${bob.id}`), 404);

    // 1) 대기 중인 친구 요청이 있을 때 차단하면 자동 declined 처리 및 차단 목록 비공개 확인
    const pendingReq = await expectJson<SendRequestResponse>(
      await bob.ctx.post('social/requests', { data: { user_id: carol.id } }),
    );
    const carolBlockedBob = await expectJson<BlockUserResponse>(
      await carol.ctx.post('social/blocks', { data: { username: bob.username } }),
    );
    expect(carolBlockedBob.blocked.user_id).toBe(bob.id);

    // 양측 대기 요청 목록에서 제거되고 수락 시 409
    expect(
      (await expectJson<RequestsResponse>(await bob.ctx.get('social/requests'))).outgoing,
    ).toEqual([]);
    expect(
      (await expectJson<RequestsResponse>(await carol.ctx.get('social/requests'))).incoming,
    ).toEqual([]);
    await expectError(
      await carol.ctx.post(`social/requests/${pendingReq.request.id}/accept`),
      409,
      '이미 처리된 친구 요청입니다.',
    );

    // 차단 목록은 차단한 본인(Carol)에게만 노출, 피차단자(Bob)는 타인의 차단 해제 불가
    const carolBlocks = await expectJson<BlocksResponse>(await carol.ctx.get('social/blocks'));
    expect(carolBlocks.blocks.map((b) => b.user_id)).toEqual([bob.id]);

    const bobBlocks = await expectJson<BlocksResponse>(await bob.ctx.get('social/blocks'));
    expect(bobBlocks.blocks).toEqual([]);

    await expectError(await bob.ctx.delete(`social/blocks/${carol.id}`), 404);

    const carolUnblockedBob = await expectJson<UnblockUserResponse>(
      await carol.ctx.delete(`social/blocks/${bob.id}`),
    );
    expect(carolUnblockedBob).toEqual({ unblocked: true, user_id: bob.id });

    // 2) 친구인 Bob을 Alice가 차단 -> 친구 관계 해제 + 중복 차단 멱등성 확인
    const aliceBlockedBob = await expectJson<BlockUserResponse>(
      await alice.ctx.post('social/blocks', { data: { user_id: bob.id } }),
    );
    expect(aliceBlockedBob.blocked.user_id).toBe(bob.id);

    const aliceBlockedBobAgain = await expectJson<BlockUserResponse>(
      await alice.ctx.post('social/blocks', { data: { user_id: bob.id } }),
    );
    expect(aliceBlockedBobAgain.blocked.user_id).toBe(bob.id);

    // 양측 친구 목록에서 즉시 제거
    const aliceFriendsAfterBlock = await expectJson<FriendsResponse>(
      await alice.ctx.get('social/friends'),
    );
    expect(aliceFriendsAfterBlock.friends.map((f) => f.user_id)).toEqual([carol.id]);

    const bobFriendsAfterBlock = await expectJson<FriendsResponse>(
      await bob.ctx.get('social/friends'),
    );
    expect(bobFriendsAfterBlock.friends).toEqual([]);

    // 양방향 검색 은닉 확인
    const aliceSearchBlocked = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', { params: { q: `soc${runTag}` } }),
    );
    expect(aliceSearchBlocked.users.map((u) => u.user_id)).toEqual([carol.id]);

    const bobSearchBlocked = await expectJson<SearchUsersResponse>(
      await bob.ctx.get('social/users/search', { params: { q: `soc${runTag}` } }),
    );
    expect(bobSearchBlocked.users.map((u) => u.user_id)).toEqual([carol.id]);

    // 차단 상태 친구 요청 거부 (차단자 409, 피차단자 403)
    await expectError(
      await alice.ctx.post('social/requests', { data: { user_id: bob.id } }),
      409,
      '차단한 사용자입니다.',
    );
    await expectError(
      await bob.ctx.post('social/requests', { data: { user_id: alice.id } }),
      403,
    );

    // 차단 상태 1:1 대화 열기/메시지 전송 거부 (403) 및 새 그룹 초대 거부 (400)
    await expectError(
      await alice.ctx.post('social/conversations/direct', { data: { friend_id: bob.id } }),
      403,
    );
    await expectError(
      await bob.ctx.post('social/conversations/direct', { data: { friend_id: alice.id } }),
      403,
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '차단 상태에서 1:1 전송 시도',
          client_msg_id: uniqueClientMsgId('blk-a'),
          expected_audience_version: directAudienceVersion,
        },
      }),
      403,
    );
    await expectError(
      await bob.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '피차단 상태에서 1:1 전송 시도',
          client_msg_id: uniqueClientMsgId('blk-b'),
          expected_audience_version: directAudienceVersion,
        },
      }),
      403,
    );
    await expectError(
      await alice.ctx.post('social/conversations/group', {
        data: { title: '차단자 초대 시도', member_ids: [bob.id] },
      }),
      400,
      '수락된 친구만 그룹 대화에 초대할 수 있습니다.',
    );

    // 차단 상태에서 Bob이 1:1 대화 나간 뒤 재입장 시도 -> 403
    const bobLeftBlockedDirect = await expectJson<LeaveConversationResponse>(
      await bob.ctx.post(`social/conversations/${directConvId}/leave`),
    );
    expect(bobLeftBlockedDirect.audience_version).toBe(4);
    directAudienceVersion = bobLeftBlockedDirect.audience_version;

    await expectError(
      await bob.ctx.post(`social/conversations/${directConvId}/rejoin`),
      403,
    );

    // 3) 차단 해제 후에도 친구 관계는 자동 복구되지 않음
    const aliceUnblockedBob = await expectJson<UnblockUserResponse>(
      await alice.ctx.delete(`social/blocks/${bob.id}`),
    );
    expect(aliceUnblockedBob).toEqual({ unblocked: true, user_id: bob.id });
    expect(
      (await expectJson<BlocksResponse>(await alice.ctx.get('social/blocks'))).blocks,
    ).toEqual([]);

    // 검색에는 다시 나타나지만 is_friend=false
    const searchAfterUnblock = await expectJson<SearchUsersResponse>(
      await alice.ctx.get('social/users/search', { params: { q: bob.username } }),
    );
    expect(searchAfterUnblock.users).toHaveLength(1);
    expect(searchAfterUnblock.users[0].user_id).toBe(bob.id);
    expect(searchAfterUnblock.users[0].is_friend).toBe(false);

    // 비친구 상태이므로 1:1 대화 시작(400), 메시지 전송(403), 재입장(403) 여전히 차단
    await expectError(
      await alice.ctx.post('social/conversations/direct', { data: { friend_id: bob.id } }),
      400,
      '수락된 친구와만 1:1 대화를 시작할 수 있습니다.',
    );
    await expectError(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '비친구 1:1 전송 시도',
          client_msg_id: uniqueClientMsgId('unfriended-send'),
          expected_audience_version: directAudienceVersion,
        },
      }),
      403,
    );
    await expectError(
      await bob.ctx.post(`social/conversations/${directConvId}/rejoin`),
      403,
    );

    // 4) 다시 친구 요청 및 수락 후 1:1 재입장 및 메시지 정상 복구 (과거 메시지는 계속 차단)
    await establishFriendship(bob, alice);

    const bobRejoinedAfterRecovery = await expectJson<ConversationResponse>(
      await bob.ctx.post(`social/conversations/${directConvId}/rejoin`),
    );
    expect(bobRejoinedAfterRecovery.conversation.my_status).toBe('active');
    expect(bobRejoinedAfterRecovery.conversation.my_join_seq).toBe(6);
    expect(bobRejoinedAfterRecovery.conversation.audience_version).toBe(5);
    expect(bobRejoinedAfterRecovery.conversation.last_message).toBeNull();
    directAudienceVersion = bobRejoinedAfterRecovery.conversation.audience_version;

    const bobPollAfterRecovery = await expectJson<PollMessagesResponse>(
      await bob.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(bobPollAfterRecovery.messages).toEqual([]);

    const dMsg7 = await expectJson<SendMessageResponse>(
      await alice.ctx.post(`social/conversations/${directConvId}/messages`, {
        data: {
          body: '친구 복구 후 첫 1:1 메시지',
          client_msg_id: uniqueClientMsgId('d7'),
          expected_audience_version: directAudienceVersion,
        },
      }),
    );
    expect(dMsg7.message.seq).toBe(7);

    const bobFinalPoll = await expectJson<PollMessagesResponse>(
      await bob.ctx.get(`social/conversations/${directConvId}/messages`, {
        params: { after_seq: 0 },
      }),
    );
    expect(bobFinalPoll.messages.map((m) => m.seq)).toEqual([7]);
    expect(bobFinalPoll.messages[0].body).toBe('친구 복구 후 첫 1:1 메시지');
  });
});
