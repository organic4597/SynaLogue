import { ContextTray, useWorkspaceShell } from '../../app/InspectorContext';
import { SkeletonList } from '../../app/Skeleton';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  LogIn,
  LogOut,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldBan,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { enterSends, isTouchInput } from '../../lib/composerKeys';
import { markRoomRead } from '../../lib/roomRead';
import { safeDecode } from '../../lib/safeDecode';
import { mayKeepLocalText } from '../../lib/localText';
import { confirmDialog } from '../../lib/confirmDialog';

type Tab = 'conversations' | 'friends';

const tabFromHash = (): Tab =>
  safeDecode(location.hash.slice(1)).startsWith('소통/친구') ? 'friends' : 'conversations';

interface UserSummary {
  user_id: string;
  username: string;
  display_name: string;
}

interface SearchUserItem extends UserSummary {
  is_friend: boolean;
}

type PresenceStatus = 'online' | 'offline' | 'away' | 'dnd';
type PresenceMode = 'auto' | PresenceStatus | 'invisible';

interface PresenceResponse {
  mode: PresenceMode;
  status: PresenceStatus;
}

interface FriendItem extends UserSummary {
  since: string;
  presence: PresenceStatus;
}

interface FriendRequestItem extends UserSummary {
  id: string;
  status: string;
  created_at: string;
}

interface BlockItem extends UserSummary {
  created_at: string;
}

interface ConversationMember extends UserSummary {
  role: 'owner' | 'member';
  status: 'active' | 'invited' | 'left';
  join_seq: number;
  joined_at: string;
}

interface MessagePreview {
  id: string;
  seq: number;
  sender_id: string;
  sender_username: string;
  sender_display_name: string;
  body: string;
  created_at: string;
}

interface MessageItem extends MessagePreview {
  conversation_id: string;
  client_msg_id: string;
}

interface InvitedMember extends UserSummary {
  role: 'owner' | 'member';
  status: 'invited';
  invited_by: string | null;
  updated_at: string;
}

interface ConversationItem {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  created_by: string;
  audience_version: number;
  last_seq: number;
  my_status: 'active' | 'invited' | 'left';
  my_role: 'owner' | 'member';
  my_join_seq: number;
  created_at: string;
  updated_at: string;
  direct_peer: UserSummary | null;
  members: ConversationMember[];
  invited_members?: InvitedMember[];
  last_message: MessagePreview | null;
}

interface PollResponse {
  conversation_id: string;
  audience_version: number;
  last_seq: number;
  my_join_seq: number;
  members: ConversationMember[];
  messages: MessageItem[];
  has_more: boolean;
}

interface PendingConfirm {
  previousVersion: number;
  latestVersion: number;
  members: ConversationMember[];
  pendingBody: string | null;
  pendingClientMsgId: string | null;
}

function makeClientMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const PRESENCE_LABELS: Record<PresenceStatus, string> = {
  online: '온라인',
  offline: '오프라인',
  away: '자리비움',
  dnd: '방해금지',
};

function PresenceBadge({ status }: { status: PresenceStatus }) {
  return (
    <span className={`presence-badge is-${status}`} data-presence={status}>
      <span className="presence-dot" aria-hidden="true" />
      {PRESENCE_LABELS[status]}
    </span>
  );
}

function formatTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('ko-KR', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function isNetworkFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return (
    (typeof navigator !== 'undefined' && !navigator.onLine) ||
    /failed to fetch|networkerror|network request failed|load failed/i.test(message)
  );
}

function friendlyError(error: unknown, fallback: string): string {
  if (isNetworkFailure(error)) {
    return '네트워크 연결을 확인해 주세요. 연결되면 자동으로 다시 전송합니다.';
  }
  return error instanceof Error ? error.message : fallback;
}

function normalizeUsername(value: string): string {
  return value.trim().replace(/^@/, '').toLowerCase();
}

function conversationName(conv: ConversationItem): string {
  if (conv.kind === 'direct') {
    return conv.direct_peer ? conv.direct_peer.display_name : '1:1 대화';
  }
  return conv.title || '그룹 대화';
}

function mergeMessages(existing: MessageItem[], incoming: MessageItem[]): MessageItem[] {
  if (incoming.length === 0) return existing;
  const bySeq = new Map<number, MessageItem>();
  for (const m of existing) bySeq.set(m.seq, m);
  for (const m of incoming) bySeq.set(m.seq, m);
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

function socialDraftsKey(userId: string): string {
  return `syna:social:drafts:${userId}`;
}

function socialSelectedKey(userId: string): string {
  return `syna:social:selected:${userId}`;
}

function readStoredDrafts(userId: string): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(socialDraftsKey(userId)) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredDrafts(userId: string, drafts: Record<string, string>) {
  if (!mayKeepLocalText(userId)) return;
  try {
    localStorage.setItem(socialDraftsKey(userId), JSON.stringify(drafts));
  } catch {
    // Storage can be unavailable in private contexts; keep in-memory drafts.
  }
}

// 읽던 위치. 화면을 옮겼다 돌아와도 남도록 컴포넌트 밖에 두며 새로고침하면 사라진다.
const readingPositions = new Map<string, { seq: number; offset: number; lastSeq: number }>();

function TrayOrInline({ inline, children }: { inline: boolean; children: React.ReactNode }) {
  return inline ? <>{children}</> : <ContextTray>{children}</ContextTray>;
}

export default function Social({ me }: { me: Me }) {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  // 탭을 바꾸면 주소도 함께 바꿔 새로고침과 뒤로 가기가 같은 화면을 연다.
  const goTab = useCallback((next: Tab) => {
    setTab(next);
    const hash = next === 'friends' ? '소통/친구' : '소통/대화';
    if (safeDecode(location.hash.slice(1)) !== hash) location.hash = hash;
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [friends, setFriends] = useState<FriendItem[]>([]);
  const [myPresence, setMyPresence] = useState<PresenceResponse>({
    mode: 'auto',
    status: 'offline',
  });
  const [incomingReqs, setIncomingReqs] = useState<FriendRequestItem[]>([]);
  const [outgoingReqs, setOutgoingReqs] = useState<FriendRequestItem[]>([]);
  const [blocks, setBlocks] = useState<BlockItem[]>([]);
  const [conversations, setConversations] = useState<ConversationItem[]>([]);

  const [selectedConvId, setSelectedConvId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(socialSelectedKey(me.id));
    } catch {
      return null;
    }
  });
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [messagesLoading, setMessagesLoading] = useState<boolean>(false);
  const [confirmedVersion, setConfirmedVersion] = useState<number>(1);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const [draftBody, setDraftBody] = useState<string>('');
  const [draftClientMsgId, setDraftClientMsgId] = useState<string>(() => makeClientMsgId());
  const [newMessages, setNewMessages] = useState(0);

  const [friendUsername, setFriendUsername] = useState<string>('');
  const [searchResults, setSearchResults] = useState<SearchUserItem[]>([]);
  const [searching, setSearching] = useState<boolean>(false);
  const [blockUsername, setBlockUsername] = useState<string>('');
  const [blockSearchResults, setBlockSearchResults] = useState<SearchUserItem[]>([]);

  const [showNewGroup, setShowNewGroup] = useState<boolean>(false);
  const [groupTitle, setGroupTitle] = useState<string>('');
  const [groupFriendIds, setGroupFriendIds] = useState<string[]>([]);

  useEffect(() => {
    if (!showNewGroup) {
      setGroupTitle('');
      setGroupFriendIds([]);
    }
  }, [showNewGroup]);

  const [showInvite, setShowInvite] = useState<boolean>(false);
  const [inviteFriendIds, setInviteFriendIds] = useState<string[]>([]);

  const selectedConvRef = useRef<string | null>(null);
  const lastSeqRef = useRef<number>(0);
  const confirmedVersionRef = useRef<number>(1);
  const draftBodyRef = useRef<string>('');
  const draftsByConversationRef = useRef<Record<string, string>>(
    readStoredDrafts(me.id),
  );
  const conversationsRef = useRef<ConversationItem[]>([]);
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const messageInputRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingRetryRef = useRef<{
    convId: string;
    body: string;
    clientMsgId: string;
    expectedVersion: number;
  } | null>(null);
  const stickToBottomRef = useRef(true);
  const forceBottomRef = useRef(false);
  // 대화를 바꾸거나 목록이 다시 그려지면 읽던 위치를 한 번 되돌린다.
  const restorePendingRef = useRef(true);
  const restoreConvRef = useRef<string | null>(null);
  const attachMessageList = useCallback((node: HTMLDivElement | null) => {
    messageListRef.current = node;
    if (node) restorePendingRef.current = true;
  }, []);

  useEffect(() => {
    selectedConvRef.current = selectedConvId;
  }, [selectedConvId]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    confirmedVersionRef.current = confirmedVersion;
  }, [confirmedVersion]);

  useEffect(() => {
    draftBodyRef.current = draftBody;
  }, [draftBody]);

  const updateDraftBody = (value: string) => {
    pendingRetryRef.current = null;
    setDraftBody(value);
    draftBodyRef.current = value;
    const convId = selectedConvRef.current;
    if (convId) {
      draftsByConversationRef.current[convId] = value;
      writeStoredDrafts(me.id, draftsByConversationRef.current);
    }
  };

  useEffect(() => {
    const input = messageInputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  }, [draftBody, selectedConvId]);

  const scrollMessagesToBottom = useCallback(() => {
    const list = messageListRef.current;
    if (!list) return;
    list.scrollTop = list.scrollHeight;
    stickToBottomRef.current = true;
    forceBottomRef.current = false;
    setNewMessages(0);
  }, []);

  const onMessageScroll = () => {
    const list = messageListRef.current;
    if (!list) return;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    stickToBottomRef.current = atBottom;
    if (atBottom) setNewMessages(0);
    // 다른 대화의 메시지가 아직 화면에 있을 때는 기록하지 않는다.
    if (restorePendingRef.current || !selectedConvId || messages[0]?.conversation_id !== selectedConvId) return;
    const key = `${me.id}:${selectedConvId}`;
    if (atBottom) {
      readingPositions.delete(key);
      return;
    }
    const top = list.getBoundingClientRect().top;
    const first = Array.from(list.querySelectorAll<HTMLElement>('[data-seq]')).find(
      (node) => node.getBoundingClientRect().bottom > top,
    );
    if (!first) return;
    readingPositions.set(key, {
      seq: Number(first.dataset.seq),
      offset: first.getBoundingClientRect().top - top,
      // 마지막으로 끝까지 본 곳. 위를 읽는 동안 온 메시지는 계속 새 메시지로 센다.
      lastSeq: readingPositions.get(key)?.lastSeq ?? messages[messages.length - 1].seq,
    });
  };

  useLayoutEffect(() => {
    if (restoreConvRef.current !== selectedConvId) {
      restoreConvRef.current = selectedConvId;
      restorePendingRef.current = true;
    }
    const list = messageListRef.current;
    if (restorePendingRef.current) {
      if (!list || !selectedConvId || messages[0]?.conversation_id !== selectedConvId) return;
      restorePendingRef.current = false;
      const saved = readingPositions.get(`${me.id}:${selectedConvId}`);
      const anchor = saved
        && Array.from(list.querySelectorAll<HTMLElement>('[data-seq]')).find((node) => Number(node.dataset.seq) >= saved.seq);
      if (saved && anchor) {
        forceBottomRef.current = false;
        stickToBottomRef.current = false;
        list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset;
        setNewMessages(messages.filter((m) => m.seq > saved.lastSeq && m.sender_id !== me.id).length);
        return;
      }
      forceBottomRef.current = true;
    }
    if (forceBottomRef.current || stickToBottomRef.current) {
      scrollMessagesToBottom();
    }
  }, [messages, selectedConvId, tab, showNewGroup, me.id, scrollMessagesToBottom]);

  const selectedConv = useMemo(
    () => conversations.find((c) => c.id === selectedConvId) ?? null,
    [conversations, selectedConvId],
  );

  const invitableFriends = useMemo(() => {
    if (!selectedConv || selectedConv.kind !== 'group') return [];
    const unavailable = new Set([
      ...selectedConv.members.map((m) => m.user_id),
      ...(selectedConv.invited_members ?? []).map((m) => m.user_id),
    ]);
    return friends.filter((f) => !unavailable.has(f.user_id));
  }, [friends, selectedConv]);

  const directUnavailable = Boolean(
    selectedConv?.kind === 'direct' &&
      selectedConv.my_status === 'active' &&
      selectedConv.direct_peer &&
      !friends.some((f) => f.user_id === selectedConv.direct_peer?.user_id),
  );

  const friendQuery = normalizeUsername(friendUsername);
  const friendExact = searchResults.find((u) => u.username.toLowerCase() === friendQuery);
  const friendRequestBlockReason =
    friendQuery.length < 2
      ? '아이디를 2자 이상 입력하세요.'
      : friendQuery === me.username.toLowerCase()
        ? '본인에게는 친구 요청을 보낼 수 없습니다.'
        : blocks.some((b) => b.username.toLowerCase() === friendQuery)
          ? '차단한 사용자입니다. 차단을 해제한 뒤 요청하세요.'
          : friends.some((f) => f.username.toLowerCase() === friendQuery)
            ? '이미 친구입니다.'
            : outgoingReqs.some((r) => r.username.toLowerCase() === friendQuery)
              ? '이미 친구 요청을 보냈습니다.'
              : searching
                ? '사용자 검색 중...'
                : !friendExact
                  ? '검색 결과에서 사용자를 선택하세요.'
                  : null;

  const blockQuery = normalizeUsername(blockUsername);
  const blockExact = blockSearchResults.find(
    (u) => u.username.toLowerCase() === blockQuery,
  );
  const blockReason =
    blockQuery.length < 2
      ? '아이디를 2자 이상 입력하세요.'
      : blockQuery === me.username.toLowerCase()
        ? '본인은 차단할 수 없습니다.'
        : blocks.some((b) => b.username.toLowerCase() === blockQuery)
          ? '이미 차단한 사용자입니다.'
          : !blockExact
            ? '검색 결과에서 사용자를 선택하세요.'
            : null;

  const lastAppliedHashRef = useRef<string | null>(null);
  const applyConversationTarget = useCallback((convList: ConversationItem[]) => {
    const raw = safeDecode(location.hash.slice(1));
    if (lastAppliedHashRef.current === raw) return;
    const [pathPart, queryPart = ''] = raw.split('?');
    const [root, ...rest] = pathPart.split('/');
    if (root !== '대화' && root !== '소통') return;
    lastAppliedHashRef.current = raw;
    if (root === '소통') {
      if (rest[0] === '친구') {
        setTab('friends');
        return;
      }
      if (rest[0] === '대화') rest.shift();
      if (!rest[0] && !queryPart) setTab('conversations');
    }
    const convId = rest[0];
    const params = new URLSearchParams(queryPart);
    if (convId) {
      setShowNewGroup(false);
      setTab('conversations');
      setSelectedConvId(convId);
      return;
    }
    const peerId = params.get('peer');
    if (peerId) {
      const match = convList.find(
        (c) => c.kind === 'direct' && c.direct_peer?.user_id === peerId,
      );
      if (match) {
        window.history.replaceState(null, '', `#소통/대화/${match.id}`);
        setTab('conversations');
        setSelectedConvId(match.id);
      } else {
        setTab('friends');
      }
      return;
    }
    if (params.get('tab') === 'friends') setTab('friends');
  }, []);

  const loadSocialLists = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [fr, rq, bl, cv, presence] = await Promise.all([
        api<{ friends: FriendItem[] }>('/social/friends'),
        api<{ incoming: FriendRequestItem[]; outgoing: FriendRequestItem[] }>('/social/requests'),
        api<{ blocks: BlockItem[] }>('/social/blocks'),
        api<{ conversations: ConversationItem[] }>('/social/conversations'),
        api<PresenceResponse>('/social/presence'),
      ]);
      setFriends(fr.friends);
      setIncomingReqs(rq.incoming);
      setOutgoingReqs(rq.outgoing);
      setBlocks(bl.blocks);
      setConversations(cv.conversations);
      setMyPresence(presence);
      applyConversationTarget(cv.conversations);
    } catch (e) {
      if (!silent) setError(e instanceof Error ? e.message : '소셜 정보를 불러오지 못했습니다.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [applyConversationTarget]);

  useEffect(() => {
    const onHashChange = () => applyConversationTarget(conversationsRef.current);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [applyConversationTarget]);

  const handlePresenceModeChange = async (mode: PresenceMode) => {
    setError(null);
    try {
      const next = await api<PresenceResponse>('/social/presence', 'PATCH', { mode });
      setMyPresence(next);
      setNotice(`내 접속 상태를 '${PRESENCE_LABELS[next.status]}'(으)로 변경했습니다.`);
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '접속 상태를 변경하지 못했습니다.');
    }
  };

  const syncConversationDetail = useCallback(
    async (convId: string, resetMessages: boolean, silent = false) => {
      if (!silent) setMessagesLoading(true);
      try {
        const detail = await api<{ conversation: ConversationItem }>(`/social/conversations/${convId}`);
        if (selectedConvRef.current !== convId) return;
        const conv = detail.conversation;

        setConversations((prev) => {
          const exists = prev.some((c) => c.id === conv.id);
          return exists ? prev.map((c) => (c.id === conv.id ? conv : c)) : [conv, ...prev];
        });

        if (conv.my_status !== 'active') {
          setMessages([]);
          lastSeqRef.current = conv.my_join_seq;
          setConfirmedVersion(conv.audience_version);
          confirmedVersionRef.current = conv.audience_version;
          setPendingConfirm(null);
          return;
        }

        if (resetMessages) {
          setConfirmedVersion(conv.audience_version);
          confirmedVersionRef.current = conv.audience_version;
          forceBottomRef.current = true;
        }

        const afterSeq = resetMessages ? conv.my_join_seq : Math.max(lastSeqRef.current, conv.my_join_seq);
        const poll = await api<PollResponse>(
          `/social/conversations/${convId}/messages?after_seq=${afterSeq}&limit=100${
            resetMessages ? '&tail=true' : ''
          }`,
        );
        if (selectedConvRef.current !== convId) return;

        if (resetMessages) {
          setMessages(poll.messages);
          lastSeqRef.current =
            poll.messages.length > 0
              ? poll.messages[poll.messages.length - 1].seq
              : poll.my_join_seq;
          setConfirmedVersion(poll.audience_version);
          confirmedVersionRef.current = poll.audience_version;
          setPendingConfirm(null);
        } else {
          if (poll.messages.length > 0) {
            if (!stickToBottomRef.current) {
              setNewMessages((count) => count + poll.messages.length);
            }
            setMessages((prev) => mergeMessages(prev, poll.messages));
            lastSeqRef.current = Math.max(
              lastSeqRef.current,
              poll.messages[poll.messages.length - 1].seq,
            );
          }
          if (poll.audience_version !== confirmedVersionRef.current) {
            if (draftBodyRef.current.trim().length > 0) {
              setPendingConfirm((prev) => ({
                previousVersion: prev?.previousVersion ?? confirmedVersionRef.current,
                latestVersion: poll.audience_version,
                members: poll.members,
                pendingBody: prev?.pendingBody ?? null,
                pendingClientMsgId: prev?.pendingClientMsgId ?? null,
              }));
            } else {
              confirmedVersionRef.current = poll.audience_version;
              setConfirmedVersion(poll.audience_version);
            }
          }
        }

        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  audience_version: poll.audience_version,
                  last_seq: poll.last_seq,
                  my_join_seq: poll.my_join_seq,
                  members: poll.members,
                }
              : c,
          ),
        );
      } catch (e) {
        if (!silent) setError(e instanceof Error ? e.message : '대화 내용을 불러오지 못했습니다.');
      } finally {
        if (!silent) setMessagesLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadSocialLists(false);
  }, [loadSocialLists]);

  // 대화를 보고 있으면 그 방의 알림을 읽음으로 바꾼다. 보는 중에 온 메시지도 마찬가지다.
  const latestSeq = messages.length > 0 ? messages[messages.length - 1].seq : 0;
  useEffect(() => {
    if (tab !== 'conversations' || showNewGroup || !selectedConvId) return;
    const read = () => {
      if (!document.hidden) void markRoomRead({ conversation_id: selectedConvId });
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [tab, showNewGroup, selectedConvId, latestSeq]);

  useEffect(() => {
    setNewMessages(0);
    stickToBottomRef.current = true;
    forceBottomRef.current = true;
    try {
      if (selectedConvId) {
        localStorage.setItem(socialSelectedKey(me.id), selectedConvId);
      } else {
        localStorage.removeItem(socialSelectedKey(me.id));
      }
    } catch {
      // Ignore storage failures.
    }
    if (!selectedConvId) {
      setMessages([]);
      setDraftBody('');
      draftBodyRef.current = '';
      lastSeqRef.current = 0;
      setPendingConfirm(null);
      return;
    }
    const cached = conversationsRef.current.find((c) => c.id === selectedConvId);
    const nextVersion = cached?.audience_version ?? 1;
    const nextDraft = draftsByConversationRef.current[selectedConvId] ?? '';
    setConfirmedVersion(nextVersion);
    confirmedVersionRef.current = nextVersion;
    setPendingConfirm(null);
    setDraftBody(nextDraft);
    draftBodyRef.current = nextDraft;
    setShowInvite(false);
    setInviteFriendIds([]);
    setDraftClientMsgId(makeClientMsgId());
    void syncConversationDetail(selectedConvId, true, false);
  }, [selectedConvId, syncConversationDetail]);

  useEffect(() => {
    const poll = () => {
      if (document.hidden || !navigator.onLine) return;
      void loadSocialLists(true);
      const activeId = selectedConvRef.current;
      if (activeId) {
        void syncConversationDetail(activeId, false, true);
      }
    };
    const onOnline = () => {
      void loadSocialLists(true);
      const activeId = selectedConvRef.current;
      if (activeId) void syncConversationDetail(activeId, false, true);
    };
    const timer = window.setInterval(poll, 3000);
    window.addEventListener('online', onOnline);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [loadSocialLists, syncConversationDetail]);

  const handleSearchUsers = async (query: string) => {
    setFriendUsername(query);
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const res = await api<{ users: SearchUserItem[] }>(
        `/social/users/search?q=${encodeURIComponent(trimmed)}`,
      );
      setSearchResults(res.users);
    } catch {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const handleBlockSearch = async (query: string) => {
    setBlockUsername(query);
    const normalized = query.trim().replace(/^@/, '');
    if (normalized.length < 2) {
      setBlockSearchResults([]);
      return;
    }
    try {
      const res = await api<{ users: SearchUserItem[] }>(
        `/social/users/search?q=${encodeURIComponent(normalized)}`,
      );
      setBlockSearchResults(res.users);
    } catch {
      setBlockSearchResults([]);
    }
  };

  const handleSendFriendRequest = async (payload: { username?: string; user_id?: string }) => {
    setError(null);
    setNotice(null);
    setBusyAction('friend-request');
    try {
      await api('/social/requests', 'POST', payload);
      setFriendUsername('');
      setSearchResults([]);
      setNotice('친구 요청을 보냈습니다.');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '친구 요청 전송에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAcceptRequest = async (reqId: string) => {
    setError(null);
    setNotice(null);
    setBusyAction(`accept-${reqId}`);
    try {
      await api(`/social/requests/${reqId}/accept`, 'POST');
      setNotice('친구 요청을 수락했습니다.');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '친구 요청 수락에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeclineRequest = async (reqId: string) => {
    setError(null);
    setBusyAction(`decline-${reqId}`);
    try {
      await api(`/social/requests/${reqId}/decline`, 'POST');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '친구 요청 거절에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelRequest = async (reqId: string) => {
    setError(null);
    setBusyAction(`cancel-${reqId}`);
    try {
      await api(`/social/requests/${reqId}`, 'DELETE');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '친구 요청 취소에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveFriend = async (userId: string) => {
    setError(null);
    setNotice(null);
    setBusyAction(`remove-${userId}`);
    try {
      await api(`/social/friends/${userId}`, 'DELETE');
      setNotice('친구를 삭제했습니다.');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '친구 삭제에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBlockUser = async (payload: { user_id?: string; username?: string }) => {
    setError(null);
    setNotice(null);
    setBusyAction('block');
    try {
      await api('/social/blocks', 'POST', payload);
      setBlockUsername('');
      setBlockSearchResults([]);
      setNotice('사용자를 차단했습니다.');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '차단 처리에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnblockUser = async (userId: string) => {
    setError(null);
    setNotice(null);
    setBusyAction(`unblock-${userId}`);
    try {
      await api(`/social/blocks/${userId}`, 'DELETE');
      setNotice('차단을 해제했습니다. 다시 대화하려면 친구 요청을 다시 보내야 합니다.');
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '차단 해제에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenDirect = async (friendId: string) => {
    setError(null);
    setBusyAction(`direct-${friendId}`);
    try {
      const res = await api<{ conversation: ConversationItem }>('/social/conversations/direct', 'POST', {
        friend_id: friendId,
      });
      await loadSocialLists(true);
      setShowNewGroup(false);
      goTab('conversations');
      setSelectedConvId(res.conversation.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : '1:1 대화를 열지 못했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateGroup = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusyAction('create-group');
    try {
      const res = await api<{ conversation: ConversationItem }>('/social/conversations/group', 'POST', {
        title: groupTitle,
        member_ids: groupFriendIds,
      });
      setGroupTitle('');
      setGroupFriendIds([]);
      setShowNewGroup(false);
      await loadSocialLists(true);
      goTab('conversations');
      setSelectedConvId(res.conversation.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '그룹 대화 생성에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInviteMembers = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedConv) return;
    setError(null);
    setBusyAction('invite');
    try {
      const res = await api<{ conversation: ConversationItem }>(
        `/social/conversations/${selectedConv.id}/invite`,
        'POST',
        { user_ids: inviteFriendIds },
      );
      if (selectedConvRef.current === selectedConv.id) {
        setInviteFriendIds([]);
        setShowInvite(false);
        setConfirmedVersion(res.conversation.audience_version);
        setPendingConfirm(null);
      }
      setNotice('친구를 대화에 초대했습니다.');
      await syncConversationDetail(selectedConv.id, false, true);
      await loadSocialLists(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '초대에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleLeaveConversation = async () => {
    if (!selectedConv) return;
    const invited = selectedConv.my_status === 'invited';
    const action = invited
      ? '그룹 초대를 거절'
      : selectedConv.kind === 'direct'
        ? '대화에서 나가기'
        : '그룹 대화에서 나가기';
    const detail = invited
      ? ''
      : selectedConv.kind === 'direct'
        ? ' 다시 참여하면 현재 시점 이후의 새 메시지만 볼 수 있습니다.'
        : ' 다시 참여하려면 새 초대가 필요합니다.';
    const ok = await confirmDialog({
      title: invited ? '그룹 초대 거절' : action,
      message: `“${conversationName(selectedConv)}” ${
        invited ? '그룹 초대를 거절하시겠어요?' : selectedConv.kind === 'direct' ? '대화에서 나가시겠어요?' : '그룹 대화에서 나가시겠어요?'
      }${detail}`,
      confirmLabel: invited ? '거절' : '나가기',
      danger: true,
    });
    if (!ok) return;
    setError(null);
    setBusyAction('leave');
    try {
      await api(`/social/conversations/${selectedConv.id}/leave`, 'POST');
      setNotice(
        selectedConv.my_status === 'invited'
          ? '그룹 초대를 거절했습니다.'
          : selectedConv.kind === 'group'
            ? '그룹 대화에서 나갔습니다. 다시 참여하려면 새 초대가 필요합니다.'
            : '대화에서 나갔습니다. 언제든 다시 참여할 수 있습니다.',
      );
      setPendingConfirm(null);
      await syncConversationDetail(selectedConv.id, true, false);
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '대화 나가기에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejoinConversation = async () => {
    if (!selectedConv) return;
    setError(null);
    setBusyAction('rejoin');
    try {
      const res = await api<{ conversation: ConversationItem }>(
        `/social/conversations/${selectedConv.id}/rejoin`,
        'POST',
      );
      if (selectedConvRef.current === selectedConv.id) {
        setConfirmedVersion(res.conversation.audience_version);
        setPendingConfirm(null);
      }
      setNotice(
        selectedConv.my_status === 'invited'
          ? `그룹 초대를 수락했습니다. (#${res.conversation.my_join_seq} 이후 새 메시지부터 표시됩니다.)`
          : `대화에 다시 참여했습니다. (#${res.conversation.my_join_seq} 이후 새 메시지부터 표시됩니다.)`,
      );
      await syncConversationDetail(selectedConv.id, true, false);
      await loadSocialLists(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '대화 다시 참여에 실패했습니다.');
    } finally {
      setBusyAction(null);
    }
  };

  const transmitMessage = async (body: string, clientMsgId: string, expectedVersion: number) => {
    if (!selectedConv) return;
    // 응답이 오기 전에 다른 대화로 옮길 수 있다. 결과는 보낸 대화에만 반영한다.
    const convId = selectedConv.id;
    const stillOpen = () => selectedConvRef.current === convId;
    setError(null);
    setBusyAction('send');
    try {
      const res = await api<{
        message: MessageItem;
        deduplicated: boolean;
        audience_version: number;
      }>(`/social/conversations/${convId}/messages`, 'POST', {
        body,
        client_msg_id: clientMsgId,
        expected_audience_version: expectedVersion,
      });
      // 보낸 글만 초안에서 지운다. 그사이 더 쓴 내용은 남긴다.
      const sentDraft = (draftsByConversationRef.current[convId] ?? '').trim() === body;
      if (sentDraft) {
        draftsByConversationRef.current[convId] = '';
        writeStoredDrafts(me.id, draftsByConversationRef.current);
      }
      if (pendingRetryRef.current?.clientMsgId === clientMsgId) {
        pendingRetryRef.current = null;
      }
      if (stillOpen()) {
        forceBottomRef.current = true;
        stickToBottomRef.current = true;
        setMessages((prev) => mergeMessages(prev, [res.message]));
        lastSeqRef.current = Math.max(lastSeqRef.current, res.message.seq);
        setConfirmedVersion(res.audience_version);
        confirmedVersionRef.current = res.audience_version;
        setPendingConfirm(null);
        if (sentDraft) {
          setDraftBody('');
          draftBodyRef.current = '';
        }
        setDraftClientMsgId(makeClientMsgId());
        requestAnimationFrame(() => messageInputRef.current?.focus());
      }
      if (res.deduplicated) {
        setNotice('이미 전송된 중복 요청이 안전하게 처리되었습니다.');
      }
      await loadSocialLists(true);
    } catch (e) {
      const networkFailure = isNetworkFailure(e);
      const msg = friendlyError(e, '메시지 전송에 실패했습니다.');
      if (networkFailure) {
        pendingRetryRef.current = {
          convId,
          body,
          clientMsgId,
          expectedVersion,
        };
      }
      if (msg.includes('참여자가 변경')) {
        try {
          const detail = await api<{ conversation: ConversationItem }>(
            `/social/conversations/${convId}`,
          );
          const fresh = detail.conversation;
          setConversations((prev) => prev.map((c) => (c.id === fresh.id ? fresh : c)));
          if (!stillOpen()) {
            setError('이전 대화의 참여자가 변경되어 메시지를 보내지 않았습니다. 그 대화의 입력창에 남아 있습니다.');
            return;
          }
          setPendingConfirm({
            previousVersion: expectedVersion,
            latestVersion: fresh.audience_version,
            members: fresh.members,
            pendingBody: body,
            pendingClientMsgId: clientMsgId,
          });
        } catch {
          setError(msg);
        }
      } else {
        setError(stillOpen() ? msg : `이전 대화에 보내지 못했습니다: ${msg}`);
      }
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    const retryPending = () => {
      const pending = pendingRetryRef.current;
      if (!pending || !navigator.onLine) return;
      if (selectedConvRef.current !== pending.convId) return;
      pendingRetryRef.current = null;
      void transmitMessage(pending.body, pending.clientMsgId, pending.expectedVersion);
    };
    window.addEventListener('online', retryPending);
    return () => window.removeEventListener('online', retryPending);
  });

  const handleSubmitMessage = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !selectedConv ||
      selectedConv.my_status !== 'active' ||
      messagesLoading ||
      directUnavailable
    ) {
      return;
    }
    const trimmed = draftBody.trim();
    if (!trimmed) return;
    if (pendingConfirm) {
      setPendingConfirm((prev) =>
        prev
          ? { ...prev, pendingBody: trimmed, pendingClientMsgId: draftClientMsgId }
          : prev,
      );
      return;
    }
    await transmitMessage(trimmed, draftClientMsgId, confirmedVersion);
  };

  const handleConfirmAudienceAndSend = async () => {
    if (!pendingConfirm) return;
    const nextVersion = pendingConfirm.latestVersion;
    const bodyToSend = pendingConfirm.pendingBody;
    const msgId = pendingConfirm.pendingClientMsgId ?? draftClientMsgId;
    setConfirmedVersion(nextVersion);
    confirmedVersionRef.current = nextVersion;
    setPendingConfirm(null);
    if (bodyToSend && bodyToSend.trim().length > 0) {
      await transmitMessage(bodyToSend.trim(), msgId, nextVersion);
    }
  };

  const toggleSelection = (list: string[], id: string, setter: (next: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const { closeMobileDrawer, sidebarCollapsed, traySlot } = useWorkspaceShell();
  // 접힌 사이드바와 좁은 화면에는 트레이가 안 보이므로, 고른 대화가 없으면 목록을 본문에 둔다.
  const trayHidden = !traySlot || (sidebarCollapsed && !traySlot.closest('.mobile-drawer'));
  const inlineList = trayHidden && !selectedConvId && tab === 'conversations';
  return (
    <div className="social-workspace" aria-label="소셜 및 대화">
      <TrayOrInline inline={inlineList}>
      <aside className="stack" aria-label="소셜 탐색">
        <div className="row" role="tablist" aria-label="소셜 메뉴">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'conversations'}
            className={tab === 'conversations' ? 'primary' : ''}
            onClick={() => goTab('conversations')}
          >
            <MessageSquare size={15} /> 대화 ({conversations.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'friends'}
            className={tab === 'friends' ? 'primary' : ''}
            onClick={() => goTab('friends')}
          >
            <Users size={15} /> 친구 ({friends.length}
            {incomingReqs.length > 0 ? `+${incomingReqs.length}` : ''})
          </button>
        </div>

        {tab === 'conversations' && (
          <>
            <button
              type="button"
              className="primary"
              onClick={() => {
                closeMobileDrawer();
                setShowNewGroup((v) => !v);
                setError(null);
              }}
            >
              <Plus size={15} /> 새 그룹 대화 만들기
            </button>

            <div className="scroll stack syna-enter" role="group" aria-label="대화 목록">
              {loading && conversations.length === 0 ? (
                <SkeletonList rows={5} label="대화 목록을 불러오는 중…" />
              ) : conversations.length === 0 ? (
                <p className="muted">참여 중인 대화가 없습니다. 친구 탭에서 1:1 대화를 시작하거나 그룹 대화를 만들어 보세요.</p>
              ) : (
                conversations.map((conv) => (
                  <button
                    key={conv.id}
                    type="button"
                    aria-current={selectedConvId === conv.id ? 'true' : undefined}
                    aria-pressed={selectedConvId === conv.id}
                    className={`panel stack ${selectedConvId === conv.id ? 'selected' : ''}`}
                    style={{ textAlign: 'left', width: '100%' }}
                    onClick={() => {
                      setShowNewGroup(false);
                      closeMobileDrawer();
                      setSelectedConvId(conv.id);
                    }}
                  >
                    <div className="row social-conversation-row">
                      <strong className="social-conversation-title">{conversationName(conv)}</strong>
                      <span className="muted social-conversation-meta">
                        {conv.my_status === 'left' && conv.kind === 'group'
                          ? '나간 그룹'
                          : conv.kind === 'direct'
                            ? '1:1'
                            : `그룹 · ${conv.members.length || 0}명`}
                        {conv.my_status === 'invited'
                          ? ' · 초대됨'
                          : conv.my_status === 'left' && conv.kind === 'direct'
                            ? ' · 나감'
                            : ''}
                      </span>
                    </div>
                    <span className="muted social-conversation-preview" style={{ fontSize: '0.85em' }}>
                      {conv.my_status === 'invited'
                        ? '그룹 초대 대기 중 (수락 필요)'
                        : conv.my_status === 'left'
                          ? (conv.kind === 'group' ? '나간 그룹 대화 · 새 초대가 필요합니다.' : '나간 대화 (다시 참여 가능)')
                        : conv.last_message
                          ? `${conv.last_message.sender_display_name}: ${conv.last_message.body.slice(0, 32)}`
                          : '표시할 메시지가 없습니다.'}
                    </span>
                  </button>
                ))
              )}
            </div>
          </>
        )}

        {tab === 'friends' && (
          <div className="scroll stack syna-enter" aria-label="친구 요약 목록">
            <p className="muted">
              친구 {friends.length}명 · 받은 요청 {incomingReqs.length}건 · 보낸 요청 {outgoingReqs.length}건
            </p>
            {friends.map((f) => (
              <div key={f.user_id} className="panel stack" data-user-id={f.user_id}>
                <div className="friend-name-row">
                  <strong>{f.display_name}</strong>
                  <PresenceBadge status={f.presence} />
                </div>
                <span className="muted">@{f.username}</span>
                <button
                  type="button"
                  style={{ alignSelf: 'flex-start' }}
                  disabled={busyAction === `direct-${f.user_id}`}
                  onClick={() => void handleOpenDirect(f.user_id)}
                >
                  <MessageSquare size={14} /> 1:1 대화
                </button>
              </div>
            ))}
          </div>
        )}

      </aside>
      </TrayOrInline>

      <section className="social-detail stack" aria-label="상세 영역">
        {error && (
          <div className="panel row" role="alert" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="danger">
              <AlertTriangle size={15} /> {error}
            </span>
            <button type="button" aria-label="오류 닫기" onClick={() => setError(null)}>
              <X size={14} />
            </button>
          </div>
        )}

        {notice && (
          <div className="panel row" role="status" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span>{notice}</span>
            <button type="button" aria-label="알림 닫기" onClick={() => setNotice(null)}>
              <X size={14} />
            </button>
          </div>
        )}

        {tab === 'conversations' && showNewGroup && (
          <form className="panel stack syna-enter" onSubmit={handleCreateGroup}>
            <h3>새 그룹 대화 만들기</h3>
            <label className="stack" htmlFor="new-group-title">
              <span>그룹 이름</span>
              <input
                id="new-group-title"
                type="text"
                value={groupTitle}
                maxLength={100}
                required
                placeholder="예: 프로젝트 팀 대화"
                aria-describedby="new-group-title-count"
                onChange={(e) => setGroupTitle(e.target.value)}
              />
            </label>
            <span id="new-group-title-count" className="muted" style={{ fontSize: '0.78rem', marginTop: -8 }}>
              {groupTitle.length}/100
            </span>
            <div className="stack">
              <span>초대할 친구 선택 (수락된 친구만 초대 가능)</span>
              {friends.length === 0 ? (
                <p className="muted">초대할 수 있는 수락된 친구가 없습니다.</p>
              ) : (
                <div className="row">
                  {friends.map((f) => {
                    const checked = groupFriendIds.includes(f.user_id);
                    return (
                      <button
                        key={f.user_id}
                        type="button"
                        className={checked ? 'selected' : ''}
                        aria-pressed={checked}
                        onClick={() => toggleSelection(groupFriendIds, f.user_id, setGroupFriendIds)}
                      >
                        {checked ? <Check size={14} /> : <Plus size={14} />} {f.display_name} (@{f.username})
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="row">
              <button
                type="submit"
                className="primary"
                disabled={busyAction === 'create-group' || groupFriendIds.length === 0 || !groupTitle.trim()}
              >
                {busyAction === 'create-group' ? '생성 중...' : '그룹 대화 생성'}
              </button>
              <button type="button" onClick={() => setShowNewGroup(false)}>
                취소
              </button>
            </div>
          </form>
        )}

        {tab === 'conversations' && !showNewGroup && !selectedConv && (
          <div className="conversation-start stack syna-enter">
            <h2>{conversations.length ? '최근 대화' : '누구와 이야기할까요?'}</h2>
            {conversations.slice(0, 8).map(conv => (
              <button key={conv.id} type="button" className="recent-conversation"
                onClick={() => setSelectedConvId(conv.id)}>
                <MessageSquare size={17} aria-hidden="true" />{conversationName(conv)}
              </button>
            ))}
            {!conversations.length && <p className="muted">친구를 찾거나 그룹을 만들어 첫 메시지를 보내세요.</p>}
            <div className="row">
              <button type="button" className="primary" onClick={() => goTab('friends')}>친구 찾기</button>
              <button type="button" onClick={() => setShowNewGroup(true)}>새 그룹 대화</button>
            </div>
          </div>
        )}

        {tab === 'conversations' && !showNewGroup && selectedConv && (
          <div key={selectedConv.id} className="social-conversation stack syna-enter">
            <header className="social-conversation-header panel stack">
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div className="row" style={{ alignItems: 'center' }}>
                  <h3>{conversationName(selectedConv)}</h3>
                  <span className="muted social-conversation-subtitle">
                    {selectedConv.my_status === 'left'
                      ? selectedConv.kind === 'group'
                        ? '나간 그룹'
                        : '나간 1:1 대화'
                      : selectedConv.my_status === 'invited'
                        ? selectedConv.kind === 'group'
                          ? '그룹 초대 대기 중'
                          : '1:1 초대 대기 중'
                        : `${selectedConv.kind === 'direct' ? '1:1 대화' : '그룹 대화'} · 참여자 ${selectedConv.members.length}명`}
                  </span>
                </div>
                <div className="row">
                  <button
                    type="button"
                    aria-label="새로고침"
                    onClick={() => void syncConversationDetail(selectedConv.id, false, false)}
                  >
                    <RefreshCw size={14} /> 동기화
                  </button>
                  {selectedConv.my_status === 'invited' && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busyAction === 'rejoin'}
                      onClick={() => void handleRejoinConversation()}
                    >
                      <LogIn size={14} /> {busyAction === 'rejoin' ? '수락 중...' : '초대 수락'}
                    </button>
                  )}
                  {selectedConv.kind === 'group' && selectedConv.my_status === 'active' && (
                    <button type="button" onClick={() => setShowInvite((v) => !v)}>
                      <UserPlus size={14} /> 친구 초대
                    </button>
                  )}
                  {selectedConv.my_status === 'active' || selectedConv.my_status === 'invited' ? (
                    <button
                      type="button"
                      className="danger"
                      disabled={busyAction === 'leave'}
                      onClick={() => void handleLeaveConversation()}
                    >
                      <LogOut size={14} /> {selectedConv.my_status === 'invited' ? '초대 거절' : '나가기'}
                    </button>
                  ) : selectedConv.kind === 'direct' ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={busyAction === 'rejoin'}
                      onClick={() => void handleRejoinConversation()}
                    >
                      <LogIn size={14} /> 다시 참여
                    </button>
                  ) : null}
                </div>
              </div>

              {selectedConv.my_status === 'active' && (
                <div className="row" aria-label="현재 참여자 목록">
                  <span className="muted">참여자 ({selectedConv.members.length}명):</span>
                  {selectedConv.members.map((m) => (
                    <span key={m.user_id} className={m.user_id === me.id ? 'selected' : 'muted'}>
                      {m.display_name} (@{m.username})
                      {selectedConv.kind === 'group' && m.role === 'owner' ? ' · 방장' : ''}
                      {m.user_id === me.id ? ' · 나' : ''}
                    </span>
                  ))}
                </div>
              )}

              {selectedConv.my_status === 'active' &&
                (selectedConv.invited_members?.length ?? 0) > 0 && (
                  <div className="row" aria-label="초대 대기 목록">
                    <span className="muted">초대 대기 중:</span>
                    {selectedConv.invited_members?.map((m) => (
                      <span key={m.user_id} className="muted">
                        {m.display_name} (@{m.username})
                      </span>
                    ))}
                  </div>
                )}

              {showInvite && selectedConv.kind === 'group' && selectedConv.my_status === 'active' && (
                <form className="panel stack" onSubmit={handleInviteMembers}>
                  <strong>그룹에 초대할 친구</strong>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    이미 참여 중인 친구는 제외됩니다.
                  </span>
                  {invitableFriends.length === 0 ? (
                    <p className="muted">추가로 초대할 수 있는 친구가 없습니다.</p>
                  ) : (
                    <div className="row">
                      {invitableFriends.map((f) => {
                        const checked = inviteFriendIds.includes(f.user_id);
                        return (
                          <button
                            key={f.user_id}
                            type="button"
                            className={checked ? 'selected' : ''}
                            aria-pressed={checked}
                            onClick={() => toggleSelection(inviteFriendIds, f.user_id, setInviteFriendIds)}
                          >
                            {checked ? <Check size={14} /> : <Plus size={14} />} {f.display_name} (@{f.username})
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div className="row">
                    <button
                      type="submit"
                      className="primary"
                      disabled={busyAction === 'invite' || inviteFriendIds.length === 0}
                    >
                      {busyAction === 'invite' ? '초대 중...' : '선택한 친구 초대'}
                    </button>
                    <button type="button" onClick={() => setShowInvite(false)}>
                      닫기
                    </button>
                  </div>
                </form>
              )}
            </header>

            {selectedConv.my_status !== 'active' ? (
              <div className="panel stack">
                <h4>
                  {selectedConv.my_status === 'invited'
                    ? '그룹 대화 초대를 받았습니다'
                    : '이 대화에서 나간 상태입니다'}
                </h4>
                <p className="muted">
                  {selectedConv.my_status === 'invited'
                    ? `초대를 수락하면 현재 시점(#${selectedConv.last_seq}) 이후의 새 메시지부터 확인할 수 있으며, 수락 전 메시지나 참여자 목록은 열람할 수 없습니다.`
                    : selectedConv.kind === 'group'
                      ? '그룹 대화에서 나간 상태입니다. 다시 참여하려면 기존 참여자의 새 초대가 필요합니다.'
                      : `다시 참여하면 현재 시점(#${selectedConv.last_seq}) 이후의 새 메시지부터 확인할 수 있으며, 나간 동안이나 이전의 대화 기록은 열람할 수 없습니다.`}
                </p>
                <div className="row">
                  <button
                    type="button"
                    className="primary"
                    disabled={
                      busyAction === 'rejoin' ||
                      (selectedConv.kind === 'group' && selectedConv.my_status === 'left')
                    }
                    onClick={() => void handleRejoinConversation()}
                  >
                    <LogIn size={15} />{' '}
                    {selectedConv.my_status === 'invited'
                      ? busyAction === 'rejoin'
                        ? '수락 중...'
                        : '초대 수락하기'
                      : selectedConv.kind === 'group'
                        ? '재초대 후 참여 가능'
                        : busyAction === 'rejoin'
                          ? '참여 중...'
                          : '대화 다시 참여하기'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {selectedConv.my_join_seq > 0 && (
                  <p className="muted" style={{ fontSize: '0.85em' }}>
                    참여 전 대화는 표시되지 않아요. #{selectedConv.my_join_seq} 이후 새 메시지부터 표시됩니다.
                  </p>
                )}

                <div
                  ref={attachMessageList}
                  className="panel scroll stack social-message-list"
                  aria-live="polite"
                  aria-label="메시지 목록"
                  onScroll={onMessageScroll}
                >
                  {messagesLoading && messages.length === 0 ? (
                    <SkeletonList rows={4} label="메시지를 불러오는 중…" />
                  ) : messages.length === 0 ? (
                    <p className="muted">아직 표시할 메시지가 없습니다. 첫 메시지를 보내 보세요.</p>
                  ) : (
                    messages.map((m) => {
                      const mine = m.sender_id === me.id;
                      return (
                        <article
                          key={m.id}
                          data-seq={m.seq}
                          className={`panel stack message-bubble ${mine ? 'mine' : 'other'}`}
                          aria-label={`${m.sender_display_name}님의 메시지`}
                        >
                          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                            <strong>
                              {m.sender_display_name} <span className="muted">@{m.sender_username}</span>
                            </strong>
                            <span className="muted social-message-meta">
                              #{m.seq} · {formatTime(m.created_at)}
                            </span>
                          </div>
                          <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.body}</div>
                        </article>
                      );
                    })
                  )}
                </div>

                {newMessages > 0 && (
                  <button type="button" onClick={scrollMessagesToBottom}>
                    새 메시지 {newMessages}개 ↓
                  </button>
                )}

                {pendingConfirm && (
                  <div className="panel stack" role="alert">
                    <strong className="danger">
                      <AlertTriangle size={15} /> 대화 참여자가 변경되었습니다 (v
                      {pendingConfirm.previousVersion} → v{pendingConfirm.latestVersion})
                    </strong>
                    <p className="muted">
                      현재 참여자:{' '}
                      {pendingConfirm.members
                        .map((m) => `${m.display_name}(@${m.username})`)
                        .join(', ')}
                    </p>
                    <div className="row">
                      <button
                        type="button"
                        className="primary"
                        disabled={busyAction === 'send'}
                        onClick={() => void handleConfirmAudienceAndSend()}
                      >
                        <Check size={14} />{' '}
                        {pendingConfirm.pendingBody ? '변경된 참여자 확인 및 전송' : '변경된 참여자 확인'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmedVersion(pendingConfirm.latestVersion);
                          setPendingConfirm(null);
                        }}
                      >
                        전송 취소
                      </button>
                    </div>
                  </div>
                )}

                <form className="panel stack social-composer" onSubmit={handleSubmitMessage}>
                  {directUnavailable && (
                    <p role="alert" className="muted" style={{ margin: 0 }}>
                      친구 관계가 아니어서 메시지를 보낼 수 없습니다. 친구 요청을 수락하거나
                      차단을 해제한 뒤 다시 시도하세요.
                    </p>
                  )}
                  <label className="stack">
                    <span className="muted" style={{ fontSize: '0.85em' }}>
                      메시지 입력
                    </span>
                    <textarea
                      ref={messageInputRef}
                      rows={3}
                      maxLength={4000}
                      value={draftBody}
                      disabled={directUnavailable}
                      aria-label="메시지 입력"
                      placeholder="메시지를 입력하세요..."
                      onChange={(e) => updateDraftBody(e.target.value)}
                      onKeyDown={(e) => {
                        // 보낼 수 없는 상태는 handleSubmitMessage가 거르고, 초안은 그대로 남는다.
                        if (enterSends(e) && !busyAction) e.currentTarget.form?.requestSubmit();
                      }}
                    />
                  </label>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="row muted" style={{ fontSize: '0.8em', gap: '0.6rem' }}>
                      <span role="status">
                        {messagesLoading && draftBody.trim()
                          ? '불러오는 중이라 아직 보낼 수 없습니다. 내용은 남아 있습니다.'
                          : `3초마다 새 메시지 확인 · ${isTouchInput() ? '전송 버튼으로 보내기' : 'Enter 전송 · Ctrl/Shift+Enter 줄바꿈'}`}
                      </span>
                      <span aria-live="polite">{draftBody.length}/4000</span>
                    </span>
                    <button
                      type="submit"
                      className="primary"
                      disabled={
                        busyAction === 'send' ||
                        messagesLoading ||
                        directUnavailable ||
                        !draftBody.trim()
                      }
                    >
                      <Send size={14} /> {busyAction === 'send' ? '전송 중...' : '전송'}
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>
        )}

        {tab === 'friends' && (
          <div className="stack syna-enter">
            <section className="panel stack presence-settings" aria-label="친구 설정">
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0 }}>친구 설정</h3>
                <span className="muted" aria-live="polite">
                  내 상태: {PRESENCE_LABELS[myPresence.status]}
                </span>
              </div>
              <label className="stack">
                <span className="muted">상태 선택</span>
                <select
                  aria-label="내 접속 상태"
                  value={myPresence.mode}
                  onChange={(e) => void handlePresenceModeChange(e.target.value as PresenceMode)}
                >
                  <option value="auto">자동 (온라인/오프라인)</option>
                  <option value="online">온라인</option>
                  <option value="away">자리비움</option>
                  <option value="dnd">방해금지</option>
                  <option value="invisible">오프라인으로 표시</option>
                </select>
              </label>
              <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
                자동은 최근 90초 내 활동이 있으면 온라인으로 표시합니다. 수동 상태는 활동이
                끊기면 오프라인으로 바뀌고, 오프라인으로 표시를 선택하면 친구에게 항상
                오프라인으로 보입니다.
              </p>
              <details className="friend-blocks">
                <summary><ShieldBan size={15} /> 차단 관리 ({blocks.length})</summary>
                <div className="stack">
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (blockExact && !blockReason) {
                  void handleBlockUser({ user_id: blockExact.user_id });
                }
              }}
            >
              <h4>사용자 차단</h4>
              <p className="muted social-policy-copy" style={{ margin: 0 }}>
                차단하면 친구 관계와 대기 중인 친구 요청이 정리되며 1:1 대화 및 요청이 제한됩니다.
                해제 후 다시 대화하려면 친구 요청을 다시 보내야 합니다.
              </p>
              <div className="row">
                <input
                  type="text"
                  value={blockUsername}
                  placeholder="차단할 사용자 아이디 입력"
                  aria-label="차단할 사용자 아이디"
                  onChange={(e) => void handleBlockSearch(e.target.value)}
                />
                <button
                  type="submit"
                  className="danger"
                  disabled={busyAction === 'block' || !blockExact || Boolean(blockReason)}
                >
                  <ShieldBan size={14} /> 차단하기
                </button>
              </div>
              {blockUsername.trim() && blockReason && (
                <p className="muted" role="status">
                  {blockReason}
                </p>
              )}
              {blockSearchResults.length > 0 && (
                <div className="stack" aria-label="차단 사용자 검색 결과">
                  {blockSearchResults.map((u) => (
                    <button
                      key={u.user_id}
                      type="button"
                      onClick={() => setBlockUsername(u.username)}
                    >
                      {u.display_name} (@{u.username})
                    </button>
                  ))}
                </div>
              )}
            </form>

            <div className="stack">
              <h4>차단 목록</h4>
              {blocks.length === 0 ? (
                <div className="stack" style={{ alignItems: 'flex-start', gap: 8 }}>
                  <p className="muted" style={{ margin: 0 }}>차단한 사용자가 없습니다.</p>
                </div>
              ) : (
                blocks.map((b) => (
                  <div key={b.user_id} className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <strong>{b.display_name}</strong> <span className="muted">@{b.username}</span>
                      <span className="muted" style={{ marginLeft: 8, fontSize: '0.85em' }}>
                        차단 시각: {formatTime(b.created_at)}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busyAction === `unblock-${b.user_id}`}
                      onClick={() => void handleUnblockUser(b.user_id)}
                    >
                      차단 해제
                    </button>
                  </div>
                ))
              )}
            </div>
                </div>
              </details>
            </section>

            <form
              className="panel stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (friendExact && !friendRequestBlockReason) {
                  void handleSendFriendRequest({ user_id: friendExact.user_id });
                }
              }}
            >
              <h3>친구 요청 보내기</h3>
              <div className="row">
                <input
                  type="text"
                  value={friendUsername}
                  placeholder="사용자 아이디(@없이 입력 또는 검색)"
                  aria-label="친구 아이디 검색"
                  onChange={(e) => void handleSearchUsers(e.target.value)}
                />
                <button
                  type="submit"
                  className="primary"
                  disabled={
                    busyAction === 'friend-request' ||
                    searching ||
                    !friendExact ||
                    Boolean(friendRequestBlockReason)
                  }
                >
                  <UserPlus size={14} /> 요청 보내기
                </button>
              </div>
              {friendUsername.trim() && friendRequestBlockReason && (
                <p className="muted" role="status">
                  {friendRequestBlockReason}
                </p>
              )}
              {searching && <p className="muted">사용자 검색 중...</p>}
              {searchResults.length > 0 && (
                <div className="stack" aria-label="검색 결과">
                  {searchResults.map((u) => (
                    <div key={u.user_id} className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>
                        <Search size={13} /> <strong>{u.display_name}</strong>{' '}
                        <span className="muted">@{u.username}</span>
                      </span>
                      {u.is_friend ? (
                        <span className="muted">이미 친구</span>
                      ) : u.username.toLowerCase() === me.username.toLowerCase() ? (
                        <span className="muted">본인</span>
                      ) : blocks.some((b) => b.user_id === u.user_id) ? (
                        <span className="muted">차단됨</span>
                      ) : outgoingReqs.some((r) => r.user_id === u.user_id) ? (
                        <span className="muted">요청 보냄</span>
                      ) : (
                        <button
                          type="button"
                          className="primary"
                          disabled={busyAction === 'friend-request'}
                          onClick={() => void handleSendFriendRequest({ user_id: u.user_id })}
                        >
                          <UserPlus size={13} /> 친구 요청
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </form>

            <div className="panel stack">
              <h3>받은 친구 요청 ({incomingReqs.length})</h3>
              {incomingReqs.length === 0 ? (
                <p className="muted">받은 친구 요청이 없습니다.</p>
              ) : (
                incomingReqs.map((r) => (
                  <div key={r.id} className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <strong>{r.display_name}</strong> <span className="muted">@{r.username}</span>
                      <span className="muted" style={{ marginLeft: 8, fontSize: '0.85em' }}>
                        {formatTime(r.created_at)}
                      </span>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="primary"
                        disabled={busyAction === `accept-${r.id}`}
                        onClick={() => void handleAcceptRequest(r.id)}
                      >
                        <Check size={14} /> 수락
                      </button>
                      <button
                        type="button"
                        disabled={busyAction === `decline-${r.id}`}
                        onClick={() => void handleDeclineRequest(r.id)}
                      >
                        <X size={14} /> 거절
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled={busyAction === 'block'}
                        onClick={() => void handleBlockUser({ user_id: r.user_id })}
                      >
                        <ShieldBan size={14} /> 차단
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="panel stack">
              <h3>보낸 친구 요청 ({outgoingReqs.length})</h3>
              {outgoingReqs.length === 0 ? (
                <p className="muted">보낸 친구 요청이 없습니다.</p>
              ) : (
                outgoingReqs.map((r) => (
                  <div key={r.id} className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <strong>{r.display_name}</strong> <span className="muted">@{r.username}</span>
                      <span className="muted" style={{ marginLeft: 8, fontSize: '0.85em' }}>
                        {formatTime(r.created_at)}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busyAction === `cancel-${r.id}`}
                      onClick={() => void handleCancelRequest(r.id)}
                    >
                      <X size={14} /> 요청 취소
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="panel stack">
              <h3>내 친구 목록 ({friends.length})</h3>
              {friends.length === 0 ? (
                <p className="muted">등록된 친구가 없습니다.</p>
              ) : (
                friends.map((f) => (
                  <div
                    key={f.user_id}
                    className="row"
                    data-user-id={f.user_id}
                    style={{ justifyContent: 'space-between', alignItems: 'center' }}
                  >
                    <div>
                      <div className="friend-name-row">
                        <strong>{f.display_name}</strong>
                        <span className="muted">@{f.username}</span>
                        <PresenceBadge status={f.presence} />
                      </div>
                      <span className="muted" style={{ fontSize: '0.85em' }}>
                        친구 등록: {formatTime(f.since)}
                      </span>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="primary"
                        disabled={busyAction === `direct-${f.user_id}`}
                        onClick={() => void handleOpenDirect(f.user_id)}
                      >
                        <MessageSquare size={14} /> 1:1 대화
                      </button>
                      <button
                        type="button"
                        disabled={busyAction === `remove-${f.user_id}`}
                        onClick={() => void handleRemoveFriend(f.user_id)}
                      >
                        <Trash2 size={14} /> 삭제
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled={busyAction === 'block'}
                        onClick={() => void handleBlockUser({ user_id: f.user_id })}
                      >
                        <ShieldBan size={14} /> 차단
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

      </section>
    </div>
  );
}
