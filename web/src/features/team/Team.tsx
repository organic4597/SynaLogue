import ServerSettings, { preferredChannel } from './ServerSettings';
import { Badge } from '@astryxdesign/core/Badge';
import { Bot } from 'lucide-react';
import { ServerAgentsPanel, type ServerAgent } from '../agents/ServerAgentsPanel';
import { TeamSkeleton } from './TeamSkeleton';
import { TaskHandoffBox, type HandoffItem } from '../agents/TaskHandoffBox';
import Teamfiles from "./Teamfiles";
import Threads from "./Threads";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  Archive,
  Check,
  CheckSquare,
  ChevronRight,
  FolderOpen,
  Copy,
  Flag,
  Folder,
  Globe,
  Hash,
  Lock,
  Plus,
  RefreshCw,
  Reply,
  RotateCcw,
  Search,
  Send,
  Settings,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { api, type Me } from '../../lib/api';
import { useWorkspaceShell } from '../../app/InspectorContext';

type Visibility = 'restricted' | 'server_all';
type TaskStatus = 'todo' | 'doing' | 'done';
type ViewTab = 'chat' | 'tasks' | 'agents' | 'projects' | 'members';

export interface Server {
  id: string;
  name: string;
  owner_id: string;
}

interface Member {
  id: string;
  username: string;
  display_name: string;
}

interface Project {
  id: string;
  name: string;
  visibility: Visibility;
  quota: number;
  member_ids: string[];
  archived: boolean;
}

interface Channel {
  id: string;
  name: string;
  project_id: string | null;
}

interface Task {
  id: string;
  title: string;
  channel_id: string;
  message_id: string;
  assignee_id: string | null;
  due: string | null;
  status: TaskStatus;
  decision: boolean;
}

export interface ServerDetail {
  members: Member[];
  projects: Project[];
  channels: Channel[];
  tasks: Task[];
}

interface MessageAgent {
  id: string;
  name: string;
  slug: string;
  role: string;
  origin_label: string;
}

interface Message {
  id: string;
  author_id: string;
  agent_session_id?: string | null;
  agent?: MessageAgent | null;
  body: string;
  reply_to: string | null;
  created_at: string;
  seq: number;
}

const STATUS_LABELS: Record<TaskStatus, string> = {
  todo: '할 일',
  doing: '진행 중',
  done: '완료',
};

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function errMsg(err: unknown, fallback = '요청을 처리하지 못했습니다.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ko-KR', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getMentionToken(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = before.match(/(?:^|\s)@([a-z0-9._-]*)$/i);
  if (!match) return null;
  const query = match[1] ?? '';
  return { start: caret - query.length - 1, query: query.toLowerCase() };
}

function renderMessageBody(body: string, myUsername: string, search: string) {
  const tokens = body.split(/(@[a-z0-9._-]+)/gi);
  const needle = search.trim().toLowerCase();
  const meTag = `@${myUsername.toLowerCase()}`;
  return tokens.map((part, idx) => {
    if (part.startsWith('@') && part.length > 1) {
      if (part.toLowerCase() === meTag) {
        return <mark key={idx}>{part}</mark>;
      }
      return <strong key={idx}>{part}</strong>;
    }
    if (needle && part.toLowerCase().includes(needle)) {
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const sub = part.split(new RegExp(`(${escaped})`, 'gi'));
      return (
        <span key={idx}>
          {sub.map((s, j) =>
            s.toLowerCase() === needle ? <mark key={j}>{s}</mark> : <span key={j}>{s}</span>
          )}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export default function Team({ me }: { me: Me }) {
  const { traySlot, closeMobileDrawer, openInspector, closeInspector } = useWorkspaceShell();
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const [showServerForms, setShowServerForms] = useState(location.hash.endsWith('/new'));
  const [servers, setServers] = useState<Server[]>([]);
  const [selectedServerId, setSelectedServerId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ServerDetail | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [serverAgents, setServerAgents] = useState<ServerAgent[]>([]);
  const [handoffs, setHandoffs] = useState<HandoffItem[]>([]);
  const [activeTab, setActiveTab] = useState<ViewTab>('chat');
  useEffect(() => closeInspector, [selectedServerId, selectedChannelId, activeTab, closeInspector]);

  const [loadingServers, setLoadingServers] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const detailCacheRef = useRef<Map<string, ServerDetail>>(new Map());
  const msgCacheRef = useRef<Map<string, Message[]>>(new Map());
  const agentsCacheRef = useRef<Map<string, ServerAgent[]>>(new Map());
  const handoffsCacheRef = useRef<Map<string, HandoffItem[]>>(new Map());
  useEffect(() => {
    detailCacheRef.current.clear();
    msgCacheRef.current.clear();
    agentsCacheRef.current.clear();
    handoffsCacheRef.current.clear();
  }, [me.id]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [newServerName, setNewServerName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const [newChannelName, setNewChannelName] = useState('');
  const [newChannelProjectId, setNewChannelProjectId] = useState('');

  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectVis, setNewProjectVis] = useState<Visibility | ''>('');
  const [newProjectQuota, setNewProjectQuota] = useState('');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [draftMemberIds, setDraftMemberIds] = useState<string[]>([]);

  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftKey = `${selectedServerId}/${selectedChannelId}`;
  const draft = drafts[draftKey] ?? '';
  function setDraft(value: string) {
    setDrafts(prev => ({ ...prev, [draftKey]: value }));
  }
  const [caretPos, setCaretPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);

  const [taskDraft, setTaskDraft] = useState<{
    messageId: string;
    channelId: string;
    title: string;
    assigneeId: string;
    due: string;
    decision: boolean;
  } | null>(null);
  const [taskFilterType, setTaskFilterType] = useState<'all' | 'task' | 'decision'>('all');
  const [taskFilterStatus, setTaskFilterStatus] = useState<'all' | TaskStatus>('all');
  const [taskFilterChannelOnly, setTaskFilterChannelOnly] = useState(false);

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const pendingClientIdRef = useRef<string | null>(null);
  const lastReadSentRef = useRef<Record<string, number>>({});
  const detailReqRef = useRef(0);
  const msgReqRef = useRef(0);
  const lastSyncAtRef = useRef(0);

  const selectedServer = useMemo(
    () => servers.find((s) => s.id === selectedServerId) ?? null,
    [servers, selectedServerId]
  );
  const isOwner = selectedServer?.owner_id === me.id;

  const memberMap = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of detail?.members ?? []) map.set(m.id, m);
    return map;
  }, [detail]);

  const projectMap = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of detail?.projects ?? []) map.set(p.id, p);
    return map;
  }, [detail]);

  const channelMap = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const c of detail?.channels ?? []) map.set(c.id, c);
    return map;
  }, [detail]);

  const selectedChannel = useMemo(
    () => (selectedChannelId ? channelMap.get(selectedChannelId) ?? null : null),
    [channelMap, selectedChannelId]
  );

  const selectedProject = useMemo(
    () => (selectedChannel?.project_id ? projectMap.get(selectedChannel.project_id) ?? null : null),
    [selectedChannel, projectMap]
  );

  const isSelectedArchived = Boolean(selectedProject?.archived);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [creation, setCreation] = useState<'project' | 'channel' | null>(null);
  const creationDialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const id = selectedProject?.id;
    if (id) setExpanded(prev => ({ ...prev, [id]: true }));
  }, [selectedProject?.id, selectedChannelId]);

  function startCreation(kind: 'project' | 'channel', projectId = '') {
    setError(null);
    setNewChannelProjectId(projectId);
    setCreation(kind);
  }

  useEffect(() => {
    if (creation) creationDialog.current?.showModal();
  }, [creation]);

  const eligibleMembersForChannel = useCallback(
    (channelId: string | null): Member[] => {
      if (!detail) return [];
      const ch = channelId ? channelMap.get(channelId) : null;
      const proj = ch?.project_id ? projectMap.get(ch.project_id) : null;
      if (proj && proj.visibility === 'restricted') {
        const allowed = new Set(proj.member_ids);
        return detail.members.filter((m) => allowed.has(m.id));
      }
      return detail.members;
    },
    [detail, channelMap, projectMap]
  );

  const activeEligibleMembers = useMemo(
    () => eligibleMembersForChannel(selectedChannelId),
    [eligibleMembersForChannel, selectedChannelId]
  );

  const mentionToken = useMemo(() => getMentionToken(draft, caretPos), [draft, caretPos]);
  const mentionCandidates = useMemo(() => {
    if (!mentionToken) return [];
    const q = mentionToken.query;
    const memberHits = activeEligibleMembers
      .filter(
        (m) =>
          m.username.toLowerCase().includes(q) || m.display_name.toLowerCase().includes(q)
      );
    const agentHits: Member[] = serverAgents
      .filter((a) => a.slug.toLowerCase().includes(q) || a.name.toLowerCase().includes(q))
      .map((a) => ({
        id: `agent:${a.id}`,
        username: a.slug,
        display_name: `${a.name} · 에이전트`,
      }));
    return [...agentHits, ...memberHits].slice(0, 6);
  }, [mentionToken, activeEligibleMembers, serverAgents]);

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionToken?.query]);

  const tasksByMessage = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const t of detail?.tasks ?? []) {
      const list = map.get(t.message_id) ?? [];
      list.push(t);
      map.set(t.message_id, list);
    }
    return map;
  }, [detail]);

  const messageMap = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const maxSeq = useMemo(
    () => messages.reduce((acc, m) => (m.seq > acc ? m.seq : acc), 0),
    [messages]
  );

  const loadServers = useCallback(async (silent = false) => {
    if (!silent) setLoadingServers(true);
    try {
      const list = await api<Server[]>('/servers');
      setServers(list);
      const hashParts = decodeURIComponent(location.hash.slice(1)).split('/');
      const hashServerId = hashParts[0] === '서버' ? hashParts[1] : undefined;
      setSelectedServerId((prev) => {
        if (hashServerId && list.some((s) => s.id === hashServerId)) return hashServerId;
        if (prev && list.some((s) => s.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch (e) {
      if (!silent) setError(errMsg(e, '서버 목록을 불러오지 못했습니다.'));
    } finally {
      if (!silent) setLoadingServers(false);
    }
  }, []);

  const loadDetail = useCallback(async (sid: string, silent = false) => {
    const reqId = ++detailReqRef.current;
    if (!silent) setLoadingDetail(true);
    try {
      const data = await api<ServerDetail>(`/servers/${sid}`);
      detailCacheRef.current.set(sid, data);
      if (reqId !== detailReqRef.current) return;
      setDetail(data);
      api<ServerAgent[]>(`/servers/${sid}/agents`)
        .then((list) => {
          agentsCacheRef.current.set(sid, list);
          if (reqId === detailReqRef.current) setServerAgents(list);
        })
        .catch(() => {
          if (reqId === detailReqRef.current) setServerAgents([]);
        });
      api<HandoffItem[]>(`/servers/${sid}/handoffs`)
        .then((list) => {
          handoffsCacheRef.current.set(sid, list);
          if (reqId === detailReqRef.current) setHandoffs(list);
        })
        .catch(() => {
          if (reqId === detailReqRef.current) setHandoffs([]);
        });
      const preferred = preferredChannel(me.id, sid, data);
      const requestedChan = decodeURIComponent(location.hash.slice(1)).split('/')[2];
      setSelectedChannelId((prev) => {
        if (requestedChan && data.channels.some((c) => c.id === requestedChan)) return requestedChan;
        if (prev && data.channels.some((c) => c.id === prev)) return prev;
        return preferred ?? data.channels[0]?.id ?? null;
      });
      return data;
    } catch (e) {
      if (reqId !== detailReqRef.current) return;
      if (!silent) setError(errMsg(e, '서버 정보를 불러오지 못했습니다.'));
    } finally {
      if (reqId === detailReqRef.current && !silent) setLoadingDetail(false);
    }
  }, [me.id]);

  const loadMessages = useCallback(
    async (sid: string, cid: string, q: string, silent = false) => {
      const reqId = ++msgReqRef.current;
      if (!silent) setLoadingMessages(true);
      try {
        const trimmed = q.trim();
        const suffix = trimmed ? `?q=${encodeURIComponent(trimmed)}` : '';
        const list = await api<Message[]>(`/servers/${sid}/channels/${cid}/messages${suffix}`);
        if (!trimmed) {
          msgCacheRef.current.set(`${sid}:${cid}`, list);
        }
        if (reqId !== msgReqRef.current) return;
        setMessages(list);
      } catch (e) {
        if (reqId !== msgReqRef.current) return;
        if (!silent) setError(errMsg(e, '메시지를 불러오지 못했습니다.'));
      } finally {
        if (reqId === msgReqRef.current && !silent) setLoadingMessages(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  useEffect(() => {
    const onHash = () => {
      const parts = decodeURIComponent(location.hash.slice(1)).split('/');
      if (parts[0] !== '서버') return;
      const sid = parts[1];
      const cid = parts[2] || null;
      if (sid === 'new' || !sid) { setShowServerForms(true); return; }
      setShowServerForms(false);
      setActiveTab('chat');
      if (sid === selectedServerId) {
        if (!detail) return;
        const fallback = preferredChannel(me.id, sid, detail) ?? detail.channels[0]?.id ?? null;
        // A newly created channel can be selected before this listener sees the updated list.
        setSelectedChannelId(current => cid && current === cid ? current :
          detail.channels.find(c => c.id === cid)?.id ?? fallback);
      } else {
        setSelectedServerId(sid);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [selectedServerId, detail, me.id]);

  function chooseChannel(id: string) {
    location.hash = `서버/${selectedServerId}/${id}`;
    setSelectedChannelId(id);
    setActiveTab('chat');
    closeMobileDrawer();
  }

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('synalogue:server-selected', { detail: selectedServerId ?? '' })
    );
  }, [selectedServerId]);

  useEffect(() => {
    setSettingsId(null);
    setInviteCode(null);
    setEditingProjectId(null);
    setCreation(null);
    setNewChannelName('');
    setNewProjectName('');
    setNewProjectQuota('');
    setNewProjectVis('');
    setTaskDraft(null);
    setReplyTo(null);
    setSearchInput('');
    setAppliedQuery('');
    pendingClientIdRef.current = null;
    if (!selectedServerId) {
      setDetail(null);
      setSelectedChannelId(null);
      setMessages([]);
      setLoadingDetail(false);
      return;
    }
    const cached = detailCacheRef.current.get(selectedServerId) ?? null;
    if (cached) {
      setDetail(cached);
      setServerAgents(agentsCacheRef.current.get(selectedServerId) ?? []);
      setHandoffs(handoffsCacheRef.current.get(selectedServerId) ?? []);
      const requestedChan = decodeURIComponent(location.hash.slice(1)).split('/')[2];
      const nextChan =
        (requestedChan && cached.channels.some((c) => c.id === requestedChan) ? requestedChan : null) ??
        preferredChannel(me.id, selectedServerId, cached) ??
        cached.channels[0]?.id ??
        null;
      setSelectedChannelId(nextChan);
      if (nextChan) {
        setMessages(msgCacheRef.current.get(`${selectedServerId}:${nextChan}`) ?? []);
      } else {
        setMessages([]);
      }
      setLoadingDetail(false);
      void loadDetail(selectedServerId, true);
      return;
    }
    setDetail(null);
    setSelectedChannelId(null);
    setMessages([]);
    setLoadingDetail(true);
    void loadDetail(selectedServerId, false);
  }, [selectedServerId, loadDetail, me.id]);

  useEffect(() => {
    ++msgReqRef.current;
    setReplyTo(null);
    setTaskDraft(null);
    pendingClientIdRef.current = null;
    if (!selectedServerId || !selectedChannelId) {
      setMessages([]);
      return;
    }
    const cacheKey = `${selectedServerId}:${selectedChannelId}`;
    const cachedMsgs = !appliedQuery ? msgCacheRef.current.get(cacheKey) : undefined;
    if (cachedMsgs) {
      setMessages(cachedMsgs);
      void loadMessages(selectedServerId, selectedChannelId, appliedQuery, true);
      return;
    }
    setMessages([]);
    void loadMessages(selectedServerId, selectedChannelId, appliedQuery, false);
  }, [selectedServerId, selectedChannelId, appliedQuery, loadMessages]);

  useEffect(() => {
    if (!selectedServerId || !selectedChannelId || appliedQuery || maxSeq <= 0) return;
    const key = `${selectedServerId}:${selectedChannelId}`;
    if ((lastReadSentRef.current[key] ?? 0) >= maxSeq) return;
    lastReadSentRef.current[key] = maxSeq;
    void api(`/servers/${selectedServerId}/channels/${selectedChannelId}/read`, 'POST', {
      seq: maxSeq,
    }).catch(() => {});
  }, [selectedServerId, selectedChannelId, maxSeq, appliedQuery]);

  const refreshActive = useCallback(
    async (silent = true) => {
      lastSyncAtRef.current = Date.now();
      await loadServers(silent);
      if (selectedServerId) {
        await loadDetail(selectedServerId, silent);
        if (selectedChannelId) {
          await loadMessages(selectedServerId, selectedChannelId, appliedQuery, silent);
        }
      }
    },
    [loadServers, loadDetail, loadMessages, selectedServerId, selectedChannelId, appliedQuery]
  );

  useEffect(() => {
    let timer: number | undefined;
    const onSync = () => {
      lastSyncAtRef.current = Date.now();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void refreshActive(true);
      }, 250);
    };
    const events = ['sync', 'synalogue:sync', 'ws:sync'];
    for (const ev of events) window.addEventListener(ev, onSync);

    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastSyncAtRef.current < 9000) return;
      void refreshActive(true);
    }, 10000);

    return () => {
      window.clearTimeout(timer);
      window.clearInterval(poll);
      for (const ev of events) window.removeEventListener(ev, onSync);
    };
  }, [refreshActive]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(t);
  }, [notice]);

  async function handleCreateServer(e: FormEvent) {
    e.preventDefault();
    const name = newServerName.trim();
    if (!name) return;
    setBusyKey('create-server');
    setError(null);
    try {
      const created = await api<Server>('/servers', 'POST', { name });
      setServers((prev) => [...prev, created]);
      location.hash = `서버/${created.id}`;
      setSelectedServerId(created.id);
      setNewServerName('');
      setShowServerForms(false);
      window.dispatchEvent(new Event('sync'));
      setNotice(`서버 "${created.name}"을(를) 만들었습니다.`);
    } catch (err) {
      setError(errMsg(err, '서버를 만들지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleJoinServer(e: FormEvent) {
    e.preventDefault();
    const code = joinCode.trim();
    if (!code) return;
    setBusyKey('join-server');
    setError(null);
    try {
      const joined = await api<Server>('/servers/join', 'POST', { code });
      setServers((prev) => (prev.some((s) => s.id === joined.id) ? prev : [...prev, joined]));
      location.hash = `서버/${joined.id}`;
      setSelectedServerId(joined.id);
      setJoinCode('');
      setShowServerForms(false);
      window.dispatchEvent(new Event('sync'));
      setNotice(`서버 "${joined.name}"에 참여했습니다.`);
      await loadDetail(joined.id);
    } catch (err) {
      setError(errMsg(err, '초대 코드로 서버에 참여하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateInvite() {
    if (!selectedServerId) return;
    setBusyKey('create-invite');
    setError(null);
    try {
      const res = await api<{ code: string }>(`/servers/${selectedServerId}/invites`, 'POST', {});
      setInviteCode(res.code);
      setCopiedCode(false);
      setNotice('1회용 초대 코드를 생성했습니다.');
    } catch (err) {
      setError(errMsg(err, '초대 코드를 생성하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCopyInvite() {
    if (!inviteCode) return;
    try {
      await navigator.clipboard.writeText(inviteCode);
      setCopiedCode(true);
      setNotice('초대 코드를 클립보드에 복사했습니다.');
    } catch {
      setError('클립보드 복사에 실패했습니다. 직접 선택해 복사해 주세요.');
    }
  }

  async function handleCreateChannel(e: FormEvent) {
    e.preventDefault();
    if (!selectedServerId) return;
    const name = newChannelName.trim();
    if (!name) return;
    setBusyKey('create-channel');
    setError(null);
    try {
      const ch = await api<Channel>(`/servers/${selectedServerId}/channels`, 'POST', {
        name,
        project_id: newChannelProjectId || null,
      });
      if (!await loadDetail(selectedServerId, true)) return;
      setCreation(null);
      chooseChannel(ch.id);
      setNewChannelName('');
      setNotice(`채널 "#${ch.name}"을(를) 만들었습니다.`);
    } catch (err) {
      setError(errMsg(err, '채널을 만들지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateProject(e: FormEvent) {
    e.preventDefault();
    if (!selectedServerId) return;
    const name = newProjectName.trim();
    const quota = Number(newProjectQuota);
    if (!name) return;
    if (!newProjectVis || !Number.isSafeInteger(quota) || quota <= 0) {
      setError('공개 범위와 양수인 저장 한도(MB)를 지정하세요.');
      return;
    }
    setBusyKey('create-project');
    setError(null);
    try {
      const proj = await api<Project>(`/servers/${selectedServerId}/projects`, 'POST', {
        name,
        visibility: newProjectVis,
        quota: quota * 1000000,
      });
      setNewProjectName('');
      setNewProjectQuota(''); setNewProjectVis('');
      const updated = await loadDetail(selectedServerId, true);
      if (!updated) return;
      setCreation(null);
      setSettingsId(null);
      setNotice(`${proj.name} 프로젝트와 기본 채널을 만들었습니다.`);
      const first = updated.channels.find(c => c.project_id === proj.id);
      if (first) chooseChannel(first.id);
    } catch (err) {
      setError(errMsg(err, '프로젝트를 만들지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleArchive(project: Project) {
    if (!selectedServerId) return;
    setBusyKey(`archive-${project.id}`);
    setError(null);
    try {
      const updated = await api<Project>(
        `/servers/${selectedServerId}/projects/${project.id}`,
        'PATCH',
        { archived: !project.archived }
      );
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              projects: prev.projects.map((p) => (p.id === updated.id ? updated : p)),
            }
          : prev
      );
      setNotice(
        updated.archived
          ? `프로젝트 "${updated.name}"을(를) 보관했습니다.`
          : `프로젝트 "${updated.name}"을(를) 복원했습니다.`
      );
    } catch (err) {
      setError(errMsg(err, '프로젝트 상태를 변경하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  function startManageMembers(project: Project) {
    setEditingProjectId(project.id);
    setDraftMemberIds([...project.member_ids]);
  }

  function toggleDraftMember(uid: string) {
    setDraftMemberIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  }

  async function handleSaveProjectMembers(project: Project) {
    if (!selectedServerId) return;
    setBusyKey(`members-${project.id}`);
    setError(null);
    try {
      const updated = await api<Project>(
        `/servers/${selectedServerId}/projects/${project.id}`,
        'PATCH',
        { member_ids: draftMemberIds }
      );
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              projects: prev.projects.map((p) => (p.id === updated.id ? updated : p)),
            }
          : prev
      );
      setEditingProjectId(null);
      setNotice(`프로젝트 "${updated.name}"의 멤버 권한을 저장했습니다.`);
    } catch (err) {
      setError(errMsg(err, '프로젝트 멤버를 저장하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  function insertMention(member: Member) {
    if (!mentionToken) return;
    const before = draft.slice(0, mentionToken.start);
    const after = draft.slice(caretPos);
    const inserted = `@${member.username} `;
    const next = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    setDraft(next);
    setCaretPos(nextPos);
    pendingClientIdRef.current = null;
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
      composerRef.current?.setSelectionRange(nextPos, nextPos);
    });
  }

  async function handleSendMessage(e?: FormEvent) {
    e?.preventDefault();
    if (!selectedServerId || !selectedChannelId || isSelectedArchived) return;
    const body = draft.trim();
    if (!body) return;
    if (!pendingClientIdRef.current) {
      pendingClientIdRef.current = makeUuid();
    }
    const clientId = pendingClientIdRef.current;
    setBusyKey('send-message');
    setError(null);
    try {
      const created = await api<Message>(
        `/servers/${selectedServerId}/channels/${selectedChannelId}/messages`,
        'POST',
        {
          body,
          reply_to: replyTo ? replyTo.id : null,
          client_id: clientId,
        }
      );
      setDrafts(prev => prev[draftKey] === draft ? { ...prev, [draftKey]: '' } : prev);
      // A delayed send must not change another channel's conversation.
      if (pendingClientIdRef.current !== clientId) return;
      pendingClientIdRef.current = null;
      setCaretPos(0);
      setReplyTo(null);
      setMessages((prev) => {
        if (prev.some((m) => m.id === created.id)) return prev;
        return [...prev, created].sort((a, b) => a.seq - b.seq);
      });
      window.requestAnimationFrame(() => {
        messageEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      });
    } catch (err) {
      setError(errMsg(err, '메시지를 전송하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const picked = mentionCandidates[mentionIdx];
        if (picked) insertMention(picked);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCaretPos(0);
        return;
      }
    }
    if (e.key === 'Escape' && replyTo) {
      e.preventDefault();
      setReplyTo(null);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendMessage();
    }
  }

  function openTaskDraft(msg: Message, decision: boolean) {
    if (!selectedChannelId || isSelectedArchived) return;
    closeInspector();
    setTaskDraft({
      messageId: msg.id,
      channelId: selectedChannelId,
      title: msg.body.replace(/\s+/g, ' ').trim().slice(0, 80),
      assigneeId: '',
      due: '',
      decision,
    });
  }

  async function handleCreateTask(e: FormEvent) {
    e.preventDefault();
    if (!selectedServerId || !taskDraft) return;
    const title = taskDraft.title.trim();
    if (!title) return;
    setBusyKey('create-task');
    setError(null);
    try {
      const created = await api<Task>(`/servers/${selectedServerId}/tasks`, 'POST', {
        title,
        channel_id: taskDraft.channelId,
        message_id: taskDraft.messageId,
        assignee_id: taskDraft.assigneeId || null,
        due: taskDraft.due.trim() || null,
        decision: taskDraft.decision,
      });
      setDetail((prev) => (prev ? { ...prev, tasks: [created, ...prev.tasks] } : prev));
      setTaskDraft(null);
      setNotice(created.decision ? '결정 사항을 기록했습니다.' : '작업을 등록했습니다.');
    } catch (err) {
      setError(errMsg(err, '작업/결정을 등록하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUpdateTaskStatus(task: Task, status: TaskStatus) {
    if (!selectedServerId) return;
    setBusyKey(`task-${task.id}`);
    setError(null);
    try {
      const updated = await api<Task>(`/servers/${selectedServerId}/tasks/${task.id}`, 'PATCH', {
        status,
      });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              tasks: prev.tasks.map((t) => (t.id === updated.id ? updated : t)),
            }
          : prev
      );
    } catch (err) {
      setError(errMsg(err, '작업 상태를 변경하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  function jumpToMessage(channelId: string, messageId: string) {
    setActiveTab('chat');
    if (selectedChannelId !== channelId) {
      chooseChannel(channelId);
      setSearchInput('');
      setAppliedQuery('');
    }
    setHighlightMsgId(messageId);
    window.setTimeout(() => {
      const el = document.getElementById(`msg-${messageId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el?.focus();
    }, 150);
  }

  const publicChannels = useMemo(
    () => (detail?.channels ?? []).filter((c) => c.project_id === null),
    [detail]
  );

  const channelsByProject = useMemo(() => {
    const map = new Map<string, Channel[]>();
    for (const c of detail?.channels ?? []) {
      if (!c.project_id) continue;
      const list = map.get(c.project_id) ?? [];
      list.push(c);
      map.set(c.project_id, list);
    }
    return map;
  }, [detail]);

  const filteredTasks = useMemo(() => {
    return (detail?.tasks ?? []).filter((t) => {
      if (taskFilterChannelOnly && selectedChannelId && t.channel_id !== selectedChannelId) {
        return false;
      }
      if (taskFilterType === 'task' && t.decision) return false;
      if (taskFilterType === 'decision' && !t.decision) return false;
      if (taskFilterStatus !== 'all' && t.status !== taskFilterStatus) return false;
      return true;
    });
  }, [detail, taskFilterChannelOnly, selectedChannelId, taskFilterType, taskFilterStatus]);

  function memberLabel(id: string | null): string {
    if (!id) return '미지정';
    const m = memberMap.get(id);
    return m ? `${m.display_name} (@${m.username})` : '알 수 없는 사용자';
  }

  function isTaskArchived(task: Task): boolean {
    const ch = channelMap.get(task.channel_id);
    if (!ch?.project_id) return false;
    return Boolean(projectMap.get(ch.project_id)?.archived);
  }

  const serverFormsNode = (
    <div className="stack" style={{ gap: 8 }}>
      <form className="row" onSubmit={(e) => void handleCreateServer(e)}>
        <input
          type="text"
          value={newServerName}
          onChange={(e) => setNewServerName(e.target.value)}
          placeholder="새 서버 이름"
          aria-label="새 서버 이름"
          required
        />
        <button type="submit" className="primary" disabled={busyKey === 'create-server'}>
          <Plus size={14} aria-hidden="true" /> 생성
        </button>
      </form>
      <form className="row" onSubmit={(e) => void handleJoinServer(e)}>
        <input
          type="text"
          value={joinCode}
          onChange={(e) => setJoinCode(e.target.value)}
          placeholder="초대 코드 입력"
          aria-label="초대 코드 입력"
          required
        />
        <button type="submit" disabled={busyKey === 'join-server'}>
          <UserPlus size={14} aria-hidden="true" /> 참여
        </button>
      </form>
    </div>
  );

  function channelButton(ch: Channel) {
    return (
      <button key={ch.id} type="button" className="tray-channel-btn" title={ch.name}
        aria-current={ch.id === selectedChannelId && activeTab === 'chat' ? 'page' : undefined}
        onClick={() => chooseChannel(ch.id)}>
        <Hash size={14} aria-hidden="true" />
        <span className="tray-channel-name">{ch.name}</span>
      </button>
    );
  }

  const feedback = (error || notice) && (
    <div className="workspace-toast-stack">
      {error && (
        <div className="workspace-toast is-error" role="alert">
          <span className="danger">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="오류 닫기">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {notice && (
        <div className="workspace-toast" role="status" aria-live="polite">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="알림 닫기">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );

  const trayContent = (
    <div className="stack" style={{ gap: 10 }}>
      <div className="tray-server-head">
        {selectedServer ? (
          <button type="button" className="ghost server-settings-trigger" aria-haspopup="dialog"
            aria-label="서버 설정" title={`${selectedServer.name} 서버 설정`} disabled={!detail}
            onClick={() => setSettingsId(selectedServer.id)}>
            <span className="tray-server-title">{selectedServer.name}</span>
            <Settings size={16} aria-hidden="true" />
          </button>
        ) : <span className="tray-server-title">팀 서버</span>}
        <div className="row" style={{ gap: 2, flexWrap: 'nowrap' }}>
          <button
            type="button"
            className="ghost icon-btn"
            onClick={() => void refreshActive(false)}
            disabled={loadingServers || loadingDetail}
            aria-label="새로고침"
            title="새로고침"
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ghost icon-btn"
            onClick={() => setShowServerForms((v) => !v)}
            aria-expanded={showServerForms}
            aria-label="서버 만들기 또는 참여"
            title="서버 만들기 또는 참여"
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      {selectedServer && showServerForms && serverFormsNode}

      {selectedServer && detail && (
        <div className="stack" style={{ gap: 10 }}>
          <nav className="channel-tree" aria-label="서버 채널">
            <div className="tree-heading">
              공통 채널
              {isOwner && <button type="button" className="ghost icon-btn" aria-label="공통 채널 추가"
                title="공통 채널 추가" onClick={() => startCreation('channel')}><Plus size={16} /></button>}
            </div>
            {publicChannels.map(channelButton)}
            {!publicChannels.length && <small className="muted">공통 채널 없음</small>}
            <div className="tree-heading">프로젝트</div>
            {detail.projects.map(proj => {
              const channels = channelsByProject.get(proj.id) ?? [];
              const open = !!expanded[proj.id];
              const Icon = proj.archived ? Archive : open ? FolderOpen : Folder;
              return (
                <div key={proj.id} className="project-branch">
                  <div className="project-row">
                    <button type="button" className="project-toggle" aria-expanded={open}
                      aria-controls={`channels-${proj.id}`} title={proj.name}
                      aria-label={`${proj.name}${proj.archived ? ' (보관됨)' : ''}${proj.visibility === 'restricted' ? ' (제한됨)' : ''}`}
                      data-active={selectedProject?.id === proj.id && activeTab === 'chat'}
                      onClick={() => setExpanded(prev => ({ ...prev, [proj.id]: !open }))}>
                      <ChevronRight size={14} aria-hidden="true" />
                      <Icon size={16} aria-hidden="true" />
                      <span className="tray-channel-name">{proj.name}</span>
                      {proj.visibility === 'restricted' && <Lock size={12} aria-hidden="true" />}
                      <small>{proj.archived ? '보관됨' : channels.length}</small>
                    </button>
                    {isOwner && !proj.archived && <button type="button" className="ghost icon-btn"
                      aria-label={`${proj.name}에 채널 추가`} title={`${proj.name}에 채널 추가`}
                      onClick={() => startCreation('channel', proj.id)}><Plus size={15} /></button>}
                  </div>
                  <div id={`channels-${proj.id}`} className="project-children" hidden={!open}>
                    {channels.map(channelButton)}
                    {!channels.length && <small className="muted">채널 없음</small>}
                  </div>
                </div>
              );
            })}
            {isOwner && <button type="button" className="tray-channel-btn create-project"
              onClick={() => startCreation('project')}><Plus size={15} /> 프로젝트 만들기</button>}
            {!isOwner && !detail.projects.length && <small className="muted">참여 중인 프로젝트 없음</small>}
          </nav>
        </div>
      )}
    </div>
  );

  return (
    <div className="team-layout">
      {traySlot ? createPortal(trayContent, traySlot) : null}
      {selectedServer && detail && settingsId === selectedServer.id && createPortal(
        <ServerSettings server={selectedServer} uid={me.id} detail={detail}
          members={membersPanel()} projects={projectsPanel()} feedback={feedback}
          onClose={() => setSettingsId(null)}
          onRename={updated => {
            setServers(prev => prev.map(s => s.id === updated.id ? updated : s));
            window.dispatchEvent(new Event('sync'));
          }} />,
        document.body
      )}
      {creation && isOwner && detail && createPortal(
        <dialog className="creation-dialog" ref={creationDialog} aria-labelledby="creation-title"
          onCancel={e => { if (busyKey) e.preventDefault(); else setCreation(null); }}>
          <form className="stack" onSubmit={creation === 'project' ? handleCreateProject : handleCreateChannel}>
            <h2 id="creation-title">{creation === 'project' ? '새 프로젝트 만들기' : '새 채널 만들기'}</h2>
            {creation === 'project' ? <>
              <label>프로젝트 이름<input autoFocus required value={newProjectName}
                onChange={e => setNewProjectName(e.target.value)} /></label>
              <label>공개 범위<select required value={newProjectVis}
                onChange={e => setNewProjectVis(e.target.value as Visibility)}>
                <option value="" disabled>공개 범위 선택</option>
                <option value="server_all">서버 전체 공개</option>
                <option value="restricted">선택한 멤버만</option>
              </select></label>
              <label>프로젝트 저장 한도 (MB)<input type="number" min={1} max={9007199254} required
                value={newProjectQuota} onChange={e => setNewProjectQuota(e.target.value)} /></label>
              <small className="muted">프로젝트 안에 기본 채널이 함께 만들어집니다.</small>
            </> : <>
              <label>새 채널 이름<input autoFocus required value={newChannelName}
                onChange={e => setNewChannelName(e.target.value)} /></label>
              <label>채널 소속 프로젝트<select value={newChannelProjectId}
                onChange={e => setNewChannelProjectId(e.target.value)}>
                <option value="">서버 공통</option>
                {detail.projects.filter(p => !p.archived).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></label>
            </>}
            {error && <span role="alert" className="danger">{error}</span>}
            <div className="row">
              <button type="button" disabled={!!busyKey} onClick={() => setCreation(null)}>취소</button>
              <button type="submit" className="primary" disabled={!!busyKey || !(creation === 'project' ? newProjectName : newChannelName).trim()}>만들기</button>
            </div>
          </form>
        </dialog>,
        document.body
      )}

      <section className="stack" aria-label="팀 작업 영역">
        {!settingsId && feedback}

        {(!selectedServer && loadingServers) || (selectedServer && loadingDetail && !detail) ? (
          <TeamSkeleton serverName={selectedServer?.name} />
        ) : !selectedServer ? (
          <div className="panel stack" style={{ maxWidth: 520, gap: 14 }}>
            <h2>팀 협업 공간</h2>
            <p className="muted">
              새 서버를 만들거나 초대 코드를 입력해 팀에 참여하세요.
            </p>
            {serverFormsNode}
          </div>
        ) : (
          <>
            <header className="panel stack">
              <div className="row" role="tablist" aria-label="보기 전환">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'chat'}
                  className={activeTab === 'chat' ? 'selected' : undefined}
                  onClick={() => setActiveTab('chat')}
                >
                  <Hash size={14} /> 채팅
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'tasks'}
                  className={activeTab === 'tasks' ? 'selected' : undefined}
                  onClick={() => setActiveTab('tasks')}
                >
                  <CheckSquare size={14} /> 작업 · 결정 ({detail?.tasks.length ?? 0})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'agents'}
                  className={activeTab === 'agents' ? 'selected' : undefined}
                  onClick={() => setActiveTab('agents')}
                >
                  <Bot size={14} /> 에이전트 ({serverAgents.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'projects'}
                  className={activeTab === 'projects' ? 'selected' : undefined}
                  onClick={() => setActiveTab('projects')}
                >
                  <Folder size={14} /> {isOwner ? '프로젝트 관리' : '프로젝트 목록'}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'members'}
                  className={activeTab === 'members' ? 'selected' : undefined}
                  onClick={() => setActiveTab('members')}
                >
                  <Users size={14} /> 멤버 · 초대 ({detail?.members.length ?? 0})
                </button>
              </div>

              <div className="row">
                <h2>{selectedServer.name}</h2>
                {selectedChannel && activeTab === 'chat' && (
                  <span className="muted channel-path">
                    <ChevronRight size={14} aria-hidden="true" />
                    {selectedProject?.name ?? '공통'}
                    <ChevronRight size={14} aria-hidden="true" />
                    <strong><Hash size={14} aria-hidden="true" /> {selectedChannel.name}</strong>
                  </span>
                )}
                {isSelectedArchived && activeTab === 'chat' && (
                  <span className="danger">보관됨 (읽기 전용)</span>
                )}
                {isSelectedArchived && isOwner && selectedProject && activeTab === 'chat' && (
                  <button
                    type="button"
                    onClick={() => void handleToggleArchive(selectedProject)}
                    disabled={busyKey === `archive-${selectedProject.id}`}
                  >
                    <RotateCcw size={14} /> 프로젝트 복원
                  </button>
                )}
              </div>
            </header>

            {activeTab === 'chat' && (
              <div className="channel-conversation">
                {!selectedChannel ? (
                  <div className="panel">
                    <p className="muted">접근 가능한 채널을 선택하세요.</p>
                  </div>
                ) : (
                  <>
                    <div className="channel-tools">
                    <details className="channel-search" onToggle={e => {
                      if (e.currentTarget.open) e.currentTarget.querySelector('input')?.focus();
                      else { setSearchInput(''); setAppliedQuery(''); }
                    }}>
                    <summary><Search size={15} /> 메시지 검색</summary>
                    <form
                      className="panel row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        setAppliedQuery(searchInput.trim());
                      }}
                      role="search"
                    >
                      <input
                        type="search"
                        value={searchInput}
                        onChange={(e) => setSearchInput(e.target.value)}
                        placeholder="이 채널에서 메시지 검색..."
                        aria-label="채널 메시지 검색"
                      />
                      <button type="submit">
                        검색
                      </button>
                      {appliedQuery && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setSearchInput('');
                              setAppliedQuery('');
                            }}
                          >
                            <X size={14} /> 초기화
                          </button>
                          <small className="muted">
                            "{appliedQuery}" 검색 결과 {messages.length}건
                          </small>
                        </>
                      )}
                    </form>
                    </details>
                    <Teamfiles key={selectedChannel.id} sid={selectedServer.id} cid={selectedChannel.id}/>
                    </div>
                    <div className="message-log stack" aria-label="메시지 목록" aria-live="polite">
                      {loadingMessages && messages.length === 0 ? (
                        <p className="muted">메시지를 불러오는 중...</p>
                      ) : messages.length === 0 ? (
                        <p className="muted">
                          {appliedQuery
                            ? '검색 조건에 맞는 메시지가 없습니다.'
                            : '아직 메시지가 없습니다. 첫 대화를 시작해 보세요.'}
                        </p>
                      ) : (
                        messages.map((msg) => {
                          const author = memberMap.get(msg.author_id);
                          const parent = msg.reply_to ? messageMap.get(msg.reply_to) : null;
                          const linkedTasks = tasksByMessage.get(msg.id) ?? [];
                          const isHighlighted = highlightMsgId === msg.id;
                          return (
                            <article
                              key={msg.id}
                              id={`msg-${msg.id}`}
                              tabIndex={-1}
                              className={isHighlighted ? 'panel selected stack' : 'panel stack'}
                            >
                              <span className="message-avatar" aria-hidden="true">
                                {msg.agent ? <Bot size={15} /> : Array.from(author?.display_name || '멤버')[0]}
                              </span>
                              <div className="row">
                                <strong>
                                  {msg.agent ? msg.agent.name : (author ? author.display_name : '멤버')}
                                </strong>
                                {msg.agent ? (
                                  <>
                                    <Badge
                                      variant="info"
                                      icon={<Bot size={11} aria-hidden="true" />}
                                      label={`에이전트 · @${msg.agent.slug} · ${msg.agent.role}`}
                                    />
                                    {msg.agent.origin_label && (
                                      <small className="muted">{msg.agent.origin_label}</small>
                                    )}
                                  </>
                                ) : (
                                  author && <small className="muted">@{author.username}</small>
                                )}
                                <small className="muted">
                                  <time dateTime={msg.created_at}>{formatTime(msg.created_at)}</time>
                                </small>
                              </div>

                              {msg.reply_to && (
                                <button
                                  type="button"
                                  className="muted"
                                  onClick={() => jumpToMessage(selectedChannel.id, msg.reply_to!)}
                                >
                                  <Reply size={12} />{' '}
                                  {parent
                                    ? `${memberMap.get(parent.author_id)?.display_name ?? '멤버'}: ${parent.body.slice(0, 60)}`
                                    : '이전 메시지에 대한 답장'}
                                </button>
                              )}

                              <div>{renderMessageBody(msg.body, me.username, appliedQuery)}</div>
                              <Teamfiles sid={selectedServer.id} cid={selectedChannel.id} mid={msg.id}/>

                              {linkedTasks.length > 0 && (
                                <div className="row">
                                  {linkedTasks.map((t) => (
                                    <button
                                      key={t.id}
                                      type="button"
                                      onClick={() => setActiveTab('tasks')}
                                    >
                                      {t.decision ? <Flag size={12} /> : <CheckSquare size={12} />}{' '}
                                      {t.decision ? '결정' : '작업'}: {t.title} (
                                      {STATUS_LABELS[t.status]})
                                    </button>
                                  ))}
                                </div>
                              )}

                              <div className="row message-actions">
                                <button type="button" aria-label="스레드 및 메시지 작업"
                                  onClick={() => openInspector('스레드 및 메시지 작업',
                                    <div className="stack">
                                      {!isSelectedArchived && <div className="row">
                                        <button type="button" onClick={() => openTaskDraft(msg, false)}>작업 등록</button>
                                        <button type="button" onClick={() => openTaskDraft(msg, true)}>결정 기록</button>
                                      </div>}
                                      <Threads key={msg.id} me={me} sid={selectedServer.id}
                                        cid={selectedChannel.id} message={msg}
                                        refresh={() => window.dispatchEvent(new Event('sync'))} />
                                    </div>
                                  )}>스레드 및 작업</button>
                                {!isSelectedArchived && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setReplyTo(msg);
                                      composerRef.current?.focus();
                                    }}
                                  >
                                    <Reply size={12} /> 답장
                                  </button>
                                )}
                              </div>
                            </article>
                          );
                        })
                      )}
                      <div ref={messageEndRef} />
                    </div>

                    {taskDraft && (
                      <form className="panel stack" onSubmit={(e) => void handleCreateTask(e)}>
                        <div className="row">
                          <strong>{taskDraft.decision ? '결정 사항 기록' : '새 작업 등록'}</strong>
                          <button
                            type="button"
                            onClick={() => setTaskDraft(null)}
                            aria-label="닫기"
                          >
                            <X size={14} />
                          </button>
                        </div>
                        <input
                          type="text"
                          value={taskDraft.title}
                          onChange={(e) =>
                            setTaskDraft({ ...taskDraft, title: e.target.value })
                          }
                          placeholder="제목"
                          aria-label="작업 또는 결정 제목"
                          required
                        />
                        <div className="row">
                          <select
                            value={taskDraft.assigneeId}
                            onChange={(e) =>
                              setTaskDraft({ ...taskDraft, assigneeId: e.target.value })
                            }
                            aria-label="담당자"
                          >
                            <option value="">담당자 미지정</option>
                            {eligibleMembersForChannel(taskDraft.channelId).map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.display_name} (@{m.username})
                              </option>
                            ))}
                          </select>
                          <input
                            type="date"
                            value={taskDraft.due}
                            onChange={(e) =>
                              setTaskDraft({ ...taskDraft, due: e.target.value })
                            }
                            aria-label="마감일"
                          />
                          <label className="row">
                            <input
                              type="checkbox"
                              checked={taskDraft.decision}
                              onChange={(e) =>
                                setTaskDraft({ ...taskDraft, decision: e.target.checked })
                              }
                            />
                            결정 사항으로 표시
                          </label>
                          <button
                            type="submit"
                            className="primary"
                            disabled={busyKey === 'create-task'}
                          >
                            저장
                          </button>
                        </div>
                      </form>
                    )}

                    <form className="message-composer stack" onSubmit={(e) => void handleSendMessage(e)}>
                      {isSelectedArchived && (
                        <p className="muted">
                          보관된 프로젝트의 채널은 읽기 전용입니다. 메시지를 보낼 수 없습니다.
                        </p>
                      )}
                      {replyTo && (
                        <div className="row">
                          <small className="muted">
                            <Reply size={12} />{' '}
                            {memberMap.get(replyTo.author_id)?.display_name ?? '멤버'}님에게 답장:{' '}
                            {replyTo.body.slice(0, 60)}
                          </small>
                          <button
                            type="button"
                            onClick={() => setReplyTo(null)}
                            aria-label="답장 취소"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      )}

                      {mentionCandidates.length > 0 && !isSelectedArchived && (
                        <div className="row" role="listbox" aria-label="멘션 추천">
                          {mentionCandidates.map((m, idx) => (
                            <button
                              key={m.id}
                              type="button"
                              role="option"
                              aria-selected={idx === mentionIdx}
                              className={idx === mentionIdx ? 'selected' : undefined}
                              onMouseDown={(e) => {
                                e.preventDefault();
                                insertMention(m);
                              }}
                            >
                              @{m.username} ({m.display_name})
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="row">
                        <textarea
                          ref={composerRef}
                          rows={2}
                          value={draft}
                          disabled={isSelectedArchived}
                          placeholder={
                            isSelectedArchived
                              ? '읽기 전용 채널입니다.'
                              : `#${selectedChannel.name}에 메시지 보내기`
                          }
                          aria-label="메시지 입력"
                          onChange={(e) => {
                            setDraft(e.target.value);
                            setCaretPos(e.target.selectionStart ?? e.target.value.length);
                            pendingClientIdRef.current = null;
                          }}
                          onClick={(e) =>
                            setCaretPos(e.currentTarget.selectionStart ?? draft.length)
                          }
                          onKeyUp={(e) =>
                            setCaretPos(e.currentTarget.selectionStart ?? draft.length)
                          }
                          onKeyDown={handleComposerKeyDown}
                        />
                        <button
                          type="submit"
                          className="primary"
                          disabled={
                            isSelectedArchived || busyKey === 'send-message' || !draft.trim()
                          }
                        >
                          <Send size={14} /> 전송
                        </button>
                      </div>
                    </form>
                  </>
                )}
              </div>
            )}

            {activeTab === 'tasks' && (
              <div className="stack">
                <div className="panel row">
                  <select
                    value={taskFilterType}
                    onChange={(e) =>
                      setTaskFilterType(e.target.value as 'all' | 'task' | 'decision')
                    }
                    aria-label="유형 필터"
                  >
                    <option value="all">전체 유형</option>
                    <option value="task">작업만</option>
                    <option value="decision">결정만</option>
                  </select>
                  <select
                    value={taskFilterStatus}
                    onChange={(e) =>
                      setTaskFilterStatus(e.target.value as 'all' | TaskStatus)
                    }
                    aria-label="상태 필터"
                  >
                    <option value="all">전체 상태</option>
                    <option value="todo">할 일</option>
                    <option value="doing">진행 중</option>
                    <option value="done">완료</option>
                  </select>
                  <label className="row">
                    <input
                      type="checkbox"
                      checked={taskFilterChannelOnly}
                      onChange={(e) => setTaskFilterChannelOnly(e.target.checked)}
                    />
                    현재 채널만 보기
                  </label>
                </div>

                <div className="panel scroll stack" aria-label="작업 및 결정 목록">
                  {filteredTasks.length === 0 ? (
                    <p className="muted">
                      표시할 작업이나 결정이 없습니다. 채팅 메시지에서 등록할 수 있습니다.
                    </p>
                  ) : (
                    filteredTasks.map((t) => {
                      const ch = channelMap.get(t.channel_id);
                      const archived = isTaskArchived(t);
                      return (
                        <article key={t.id} className="panel stack">
                          <div className="row">
                            {t.decision ? <Flag size={14} /> : <CheckSquare size={14} />}
                            <strong>{t.title}</strong>
                            <small className="muted">{t.decision ? '결정' : '작업'}</small>
                            {archived && <small className="danger">보관됨</small>}
                          </div>
                          <div className="row">
                            <small className="muted">
                              채널: #{ch?.name ?? '알 수 없음'} · 담당: {memberLabel(t.assignee_id)}
                              {t.due ? ` · 마감: ${t.due}` : ''}
                            </small>
                            <select
                              value={t.status}
                              disabled={archived || busyKey === `task-${t.id}`}
                              aria-label={`${t.title} 상태`}
                              onChange={(e) =>
                                void handleUpdateTaskStatus(t, e.target.value as TaskStatus)
                              }
                            >
                              <option value="todo">할 일</option>
                              <option value="doing">진행 중</option>
                              <option value="done">완료</option>
                            </select>
                            <button
                              type="button"
                              onClick={() => jumpToMessage(t.channel_id, t.message_id)}
                            >
                              원본 메시지
                            </button>
                          </div>
                          {selectedServer && (
                            <TaskHandoffBox
                              serverId={selectedServer.id}
                              taskId={t.id}
                              channelId={t.channel_id}
                              disabled={archived}
                              agents={serverAgents}
                              handoffs={handoffs.filter((h) => h.task_id === t.id)}
                              onChanged={() => {
                                api<HandoffItem[]>(`/servers/${selectedServer.id}/handoffs`)
                                  .then(setHandoffs)
                                  .catch(() => {});
                                window.dispatchEvent(new Event('sync'));
                              }}
                            />
                          )}
                        </article>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {activeTab === 'agents' && selectedServer && detail && (
              <div className="panel scroll">
                <ServerAgentsPanel
                  serverId={selectedServer.id}
                  uid={me.id}
                  isOwner={isOwner}
                  projects={detail.projects}
                  mode="member"
                />
              </div>
            )}
            {activeTab === 'projects' && projectsPanel()}
            {activeTab === 'members' && membersPanel()}
          </>
        )}
      </section>
    </div>
  );

  function projectsPanel() {
    return selectedServer && detail && (
      <div className="stack">
        {isOwner && (
          <button type="button" className="primary" onClick={() => startCreation('project')}>
            <Plus size={16} /> 프로젝트 만들기
          </button>
        )}

        <div className="panel scroll stack" aria-label="프로젝트 목록">
          {detail.projects.length === 0 ? (
            <p className="muted">등록된 프로젝트가 없습니다.</p>
          ) : (
            detail.projects.map((p) => {
              const isEditing = editingProjectId === p.id;
              return (
                <article key={p.id} className="panel stack">
                  <div className="row">
                    {p.visibility === 'restricted' ? (
                      <Lock size={14} />
                    ) : (
                      <Globe size={14} />
                    )}
                    <strong>{p.name}</strong>
                    <small className="muted">
                      {p.visibility === 'restricted' ? '제한됨' : '서버 전체'} · 할당량{' '}
                      {p.quota / 1000000} MB · 멤버 {p.member_ids.length}명
                    </small>
                    {p.archived && <small className="danger">보관됨</small>}
                  </div>

                  {isOwner && (
                    <div className="row">
                      <button
                        type="button"
                        onClick={() =>
                          isEditing
                            ? setEditingProjectId(null)
                            : startManageMembers(p)
                        }
                      >
                        <Users size={14} /> 멤버 관리
                      </button>
                      <button
                        type="button"
                        className={p.archived ? undefined : 'danger'}
                        disabled={busyKey === `archive-${p.id}`}
                        onClick={() => void handleToggleArchive(p)}
                      >
                        {p.archived ? (
                          <>
                            <RotateCcw size={14} /> 복원
                          </>
                        ) : (
                          <>
                            <Archive size={14} /> 보관
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {isOwner && isEditing && (
                    <div className="panel stack">
                      <strong>접근 가능 멤버 선택</strong>
                      <div className="stack">
                        {detail.members.map((m) => (
                          <label key={m.id} className="row">
                            <input
                              type="checkbox"
                              checked={draftMemberIds.includes(m.id)}
                              onChange={() => toggleDraftMember(m.id)}
                            />
                            <span>
                              {m.display_name} (@{m.username})
                              {m.id === selectedServer.owner_id ? ' · 소유자' : ''}
                            </span>
                          </label>
                        ))}
                      </div>
                      <div className="row">
                        <button
                          type="button"
                          className="primary"
                          disabled={busyKey === `members-${p.id}`}
                          onClick={() => void handleSaveProjectMembers(p)}
                        >
                          저장
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingProjectId(null)}
                        >
                          취소
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </div>
    );
  }

  function membersPanel() {
    return selectedServer && detail && (
      <div className="stack">
        {isOwner && (
          <div className="panel stack">
            <strong>1회용 초대 코드</strong>
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={busyKey === 'create-invite'}
                onClick={() => void handleCreateInvite()}
              >
                <UserPlus size={14} /> 초대 코드 생성
              </button>
              {inviteCode && (
                <>
                  <code>{inviteCode}</code>
                  <button type="button" onClick={() => void handleCopyInvite()}>
                    {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                    {copiedCode ? '복사됨' : '복사'}
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        <div className="panel scroll stack" aria-label="서버 멤버 목록">
          <strong>서버 멤버 ({detail.members.length}명)</strong>
          {detail.members.map((m) => (
            <div key={m.id} className="row">
              <strong>{m.display_name}</strong>
              <span className="muted">@{m.username}</span>
              {m.id === selectedServer.owner_id && <small>소유자</small>}
              {m.id === me.id && <small className="muted">(나)</small>}
            </div>
          ))}
        </div>
      </div>
    );
  }
}
