import ServerSettings, { preferredChannel } from './ServerSettings';
import { Badge } from '@astryxdesign/core/Badge';
import { Bot, CalendarRange, Trash2, Undo2 } from 'lucide-react';
import { ServerAgentsPanel, type ServerAgent } from '../agents/ServerAgentsPanel';
import { TeamSkeleton } from './TeamSkeleton';
import { SkeletonList } from '../../app/Skeleton';
import { TaskHandoffBox, type HandoffItem } from '../agents/TaskHandoffBox';
import Teamfiles from "./Teamfiles";
import Threads from "./Threads";
import './planning/planning.css';
import { TimelineDashboard } from './planning/TimelineDashboard';
import { ProjectDetailView } from './planning/ProjectDetailView';
import { TasksWorkspace } from './planning/TasksWorkspace';
import { TeamWorkloadView } from './planning/TeamWorkloadView';
import {
  PROJECT_COLORS,
  addDaysIso,
  daysBetween,
  formatMonthDay,
  isTaskLate,
  projectColor,
  taskSpan,
  todayIso,
  type ActivityItem,
  type ChecklistItem,
  type PlanningMember,
  type PlanningProject,
  type PlanningTask,
  type TaskPriority,
} from './planning/types';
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
import { enterSends } from '../../lib/composerKeys';
import { markRoomRead } from '../../lib/roomRead';
import { useWorkspaceShell } from '../../app/InspectorContext';
import { safeDecode } from '../../lib/safeDecode';

type Visibility = 'restricted' | 'server_all';
type TaskStatus = 'todo' | 'doing' | 'done';
type ViewTab = 'timeline' | 'chat' | 'tasks' | 'agents' | 'projects' | 'members';

export interface Server {
  id: string;
  name: string;
  owner_id: string;
}

type Member = PlanningMember;
type Project = PlanningProject;

interface Channel {
  id: string;
  name: string;
  project_id: string | null;
}

type Task = PlanningTask;

export interface ServerDetail {
  members: Member[];
  projects: Project[];
  channels: Channel[];
  tasks: Task[];
  activity?: ActivityItem[];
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
  const [detailServerId, setDetailServerId] = useState<string | null>(null);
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
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);

  const [newChannelName, setNewChannelName] = useState('');
  const [newChannelProjectId, setNewChannelProjectId] = useState('');

  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectVis, setNewProjectVis] = useState<Visibility | ''>('');
  const [newProjectQuota, setNewProjectQuota] = useState('');
  const [newProjectColor, setNewProjectColor] = useState<string>(PROJECT_COLORS[0].hex);
  const [newProjectClient, setNewProjectClient] = useState('');
  const [newProjectShipDate, setNewProjectShipDate] = useState('');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [draftMemberIds, setDraftMemberIds] = useState<string[]>([]);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState<Project | null>(null);

  // Loadstar Planning Studio states
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [timelineMemberId, setTimelineMemberId] = useState<string | null>(null);
  const [editingProjectMeta, setEditingProjectMeta] = useState<{
    id: string;
    name: string;
    client: string;
    color: string;
    lead_id: string;
    start_date: string;
    target_ship_date: string;
  } | null>(null);
  const [quickTaskModal, setQuickTaskModal] = useState<{
    title: string;
    project_id: string;
    assignee_id: string;
    start_date: string;
    due: string;
    priority: TaskPriority;
    weekly_hours: string;
    checklistText: string;
  } | null>(null);
  const [undoToast, setUndoToast] = useState<{
    label: string;
    onUndo: () => Promise<void>;
  } | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  const openQuickTaskModal = useCallback(
    (projectId?: string) => {
      if (!selectedServerId) return;
      const today = todayIso();
      setQuickTaskModal({
        title: '',
        project_id: projectId ?? selectedProjectId ?? '',
        assignee_id: me.id,
        start_date: today,
        due: addDaysIso(today, 5),
        priority: 'medium',
        weekly_hours: '8',
        checklistText: '',
      });
    },
    [selectedServerId, selectedProjectId, me.id],
  );

  useEffect(() => {
    const onGlobalNewTask = () => openQuickTaskModal();
    const onOpenServerForms = () => setShowServerForms(true);
    window.addEventListener('synalogue:new-task', onGlobalNewTask);
    window.addEventListener('synalogue:open-server-forms', onOpenServerForms);
    return () => {
      window.removeEventListener('synalogue:new-task', onGlobalNewTask);
      window.removeEventListener('synalogue:open-server-forms', onOpenServerForms);
    };
  }, [openQuickTaskModal]);

  useEffect(() => {
    setSelectedProjectId(null);
    setTimelineMemberId(null);
  }, [selectedServerId]);

  const showUndoToast = useCallback((label: string, onUndo: () => Promise<void>) => {
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
    setUndoToast({ label, onUndo });
    undoTimerRef.current = window.setTimeout(() => {
      setUndoToast(null);
      undoTimerRef.current = null;
    }, 8000);
  }, []);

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
    () =>
      selectedChannelId && detailServerId === selectedServerId
        ? channelMap.get(selectedChannelId) ?? null
        : null,
    [channelMap, selectedChannelId, detailServerId, selectedServerId]
  );
  const activeChannelId = selectedChannel?.id ?? null;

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
      if (!t.message_id) continue;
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
      const hashParts = safeDecode(location.hash.slice(1)).split('/');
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
      setDetailServerId(sid);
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
      const requestedChan = safeDecode(location.hash.slice(1)).split('/')[2];
      setSelectedChannelId((prev) => {
        if (requestedChan && data.channels.some((c) => c.id === requestedChan)) return requestedChan;
        if (prev && data.channels.some((c) => c.id === prev)) return prev;
        return preferred ?? data.channels[0]?.id ?? null;
      });
      return data;
    } catch (e) {
      if (reqId !== detailReqRef.current) return;
      if (!silent) setError(errMsg(e, '서버 정보를 불러오지 못했습니다.'));
      // Removed from the server while it was open: drop it from the list.
      void loadServers(true);
    } finally {
      if (reqId === detailReqRef.current && !silent) setLoadingDetail(false);
    }
  }, [me.id, loadServers]);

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
      const parts = safeDecode(location.hash.slice(1)).split('/');
      if (parts[0] !== '서버') return;
      const sid = parts[1];
      const cid = parts[2] || null;
      if (sid === 'new') { setShowServerForms(true); return; }
      if (!sid) { setShowServerForms(false); return; }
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
      setDetailServerId(null);
      setSelectedChannelId(null);
      setMessages([]);
      setLoadingDetail(false);
      return;
    }
    const cached = detailCacheRef.current.get(selectedServerId) ?? null;
    if (cached) {
      setDetail(cached);
      setDetailServerId(selectedServerId);
      setServerAgents(agentsCacheRef.current.get(selectedServerId) ?? []);
      setHandoffs(handoffsCacheRef.current.get(selectedServerId) ?? []);
      const requestedChan = safeDecode(location.hash.slice(1)).split('/')[2];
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
    setDetailServerId(null);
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
    if (!selectedServerId || !activeChannelId) {
      setMessages([]);
      return;
    }
    const cacheKey = `${selectedServerId}:${activeChannelId}`;
    const cachedMsgs = !appliedQuery ? msgCacheRef.current.get(cacheKey) : undefined;
    if (cachedMsgs) {
      setMessages(cachedMsgs);
      void loadMessages(selectedServerId, activeChannelId, appliedQuery, true);
      return;
    }
    setMessages([]);
    void loadMessages(selectedServerId, activeChannelId, appliedQuery, false);
  }, [selectedServerId, activeChannelId, appliedQuery, loadMessages]);

  useEffect(() => {
    if (!selectedServerId || !activeChannelId || appliedQuery || maxSeq <= 0) return;
    const key = `${selectedServerId}:${activeChannelId}`;
    if ((lastReadSentRef.current[key] ?? 0) >= maxSeq) return;
    lastReadSentRef.current[key] = maxSeq;
    void api(`/servers/${selectedServerId}/channels/${activeChannelId}/read`, 'POST', {
      seq: maxSeq,
    }).catch(() => {});
  }, [selectedServerId, activeChannelId, maxSeq, appliedQuery]);

  useEffect(() => {
    if (!activeChannelId || activeTab !== 'chat' || appliedQuery) return;
    const read = () => {
      if (!document.hidden) void markRoomRead({ channel_id: activeChannelId });
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [activeChannelId, activeTab, maxSeq, appliedQuery]);

  const refreshActive = useCallback(
    async (silent = true) => {
      lastSyncAtRef.current = Date.now();
      await loadServers(silent);
      if (selectedServerId) {
        await loadDetail(selectedServerId, silent);
        if (activeChannelId) {
          await loadMessages(selectedServerId, activeChannelId, appliedQuery, silent);
        }
      }
    },
    [loadServers, loadDetail, loadMessages, selectedServerId, activeChannelId, appliedQuery]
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
        color: newProjectColor,
        client: newProjectClient.trim(),
        lead_id: me.id,
        start_date: todayIso(),
        target_ship_date: newProjectShipDate.trim() || null,
      });
      setNewProjectName('');
      setNewProjectQuota(''); setNewProjectVis('');
      setNewProjectClient('');
      setNewProjectShipDate('');
      setNewProjectColor(PROJECT_COLORS[(detail?.projects.length ?? 0) % PROJECT_COLORS.length].hex);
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

  async function handleSaveProjectMeta(e: FormEvent) {
    e.preventDefault();
    if (!selectedServerId || !editingProjectMeta) return;
    const name = editingProjectMeta.name.trim();
    if (!name) return;
    setBusyKey('edit-project-meta');
    setError(null);
    try {
      await api<Project>(
        `/servers/${selectedServerId}/projects/${editingProjectMeta.id}`,
        'PATCH',
        {
          name,
          client: editingProjectMeta.client.trim(),
          color: editingProjectMeta.color,
          lead_id: editingProjectMeta.lead_id || null,
          start_date: editingProjectMeta.start_date.trim() || null,
          target_ship_date: editingProjectMeta.target_ship_date.trim() || null,
        },
      );
      await loadDetail(selectedServerId, true);
      setEditingProjectMeta(null);
      setNotice(`프로젝트 "${name}" 정보를 업데이트했습니다.`);
    } catch (err) {
      setError(errMsg(err, '프로젝트 정보를 수정하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateQuickTask(e: FormEvent) {
    e.preventDefault();
    if (!selectedServerId || !quickTaskModal) return;
    const title = quickTaskModal.title.trim();
    if (!title) return;
    setBusyKey('create-quick-task');
    setError(null);
    try {
      const checklist: ChecklistItem[] = quickTaskModal.checklistText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((text) => ({ id: makeUuid(), text, done: false }));
      const weeklyHours = Number(quickTaskModal.weekly_hours);
      await api<Task>(`/servers/${selectedServerId}/tasks`, 'POST', {
        title,
        project_id: quickTaskModal.project_id || null,
        assignee_id: quickTaskModal.assignee_id || null,
        start_date: quickTaskModal.start_date.trim() || null,
        due: quickTaskModal.due.trim() || null,
        priority: quickTaskModal.priority,
        weekly_hours: Number.isFinite(weeklyHours) && weeklyHours >= 0 ? weeklyHours : 8,
        checklist,
        decision: false,
      });
      await loadDetail(selectedServerId, true);
      setQuickTaskModal(null);
      setNotice(`새 작업 "${title}"을(를) 추가했습니다.`);
    } catch (err) {
      setError(errMsg(err, '작업을 추가하지 못했습니다.'));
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

  async function handleDeleteArchivedProject(project: Project) {
    if (!selectedServerId || !project.archived) return;
    setBusyKey(`delete-${project.id}`);
    setError(null);
    try {
      await api(`/servers/${selectedServerId}/projects/${project.id}`, 'DELETE');
      setConfirmDeleteProject(null);
      if (selectedProjectId === project.id) setSelectedProjectId(null);
      const updated = await loadDetail(selectedServerId, true);
      if (updated) {
        if (selectedChannelId && !updated.channels.some((c) => c.id === selectedChannelId)) {
          const fallback = updated.channels[0]?.id ?? null;
          setSelectedChannelId(fallback);
        }
      }
      setNotice(`보관된 프로젝트 "${project.name}"을(를) 영구 삭제했습니다.`);
    } catch (err) {
      setError(errMsg(err, '보관된 프로젝트를 영구 삭제하지 못했습니다.'));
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
      const plainEnter = e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey;
      if (plainEnter || e.key === 'Tab') {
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
    if (enterSends(e)) {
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
      void loadDetail(selectedServerId, true);
    } catch (err) {
      setError(errMsg(err, '작업 상태를 변경하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleChecklistItem(task: Task, itemId: string) {
    if (!selectedServerId) return;
    const nextChecklist = (task.checklist ?? []).map((item) =>
      item.id === itemId ? { ...item, done: !item.done } : item,
    );
    setBusyKey(`task-${task.id}`);
    setError(null);
    try {
      const updated = await api<Task>(`/servers/${selectedServerId}/tasks/${task.id}`, 'PATCH', {
        checklist: nextChecklist,
      });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              tasks: prev.tasks.map((t) => (t.id === updated.id ? updated : t)),
            }
          : prev,
      );
    } catch (err) {
      setError(errMsg(err, '체크리스트를 업데이트하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleShiftTask(task: Task, deltaDays: number) {
    if (!selectedServerId || deltaDays === 0) return;
    const prevSpan = taskSpan(task);
    const prevStart = task.start_date ?? prevSpan.start;
    const prevDue = task.due ?? prevSpan.end;
    const nextStart = addDaysIso(prevStart, deltaDays);
    const nextDue = addDaysIso(prevDue, deltaDays);
    setBusyKey(`task-${task.id}`);
    setError(null);
    try {
      const updated = await api<Task>(`/servers/${selectedServerId}/tasks/${task.id}`, 'PATCH', {
        start_date: nextStart,
        due: nextDue,
      });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              tasks: prev.tasks.map((t) => (t.id === updated.id ? updated : t)),
            }
          : prev,
      );
      const dirLabel = deltaDays > 0 ? `+${deltaDays}일` : `${deltaDays}일`;
      showUndoToast(`"${task.title}" 일정을 ${dirLabel} 이동했습니다`, async () => {
        const reverted = await api<Task>(
          `/servers/${selectedServerId}/tasks/${task.id}`,
          'PATCH',
          {
            start_date: prevStart,
            due: prevDue,
          },
        );
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                tasks: prev.tasks.map((t) => (t.id === reverted.id ? reverted : t)),
              }
            : prev,
        );
        void loadDetail(selectedServerId, true);
      });
      void loadDetail(selectedServerId, true);
    } catch (err) {
      setError(errMsg(err, '일정을 이동하지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUpdateMemberProfile(userId: string, roleTitle: string, dailyHours: number) {
    if (!selectedServerId) return;
    setBusyKey(`member-${userId}`);
    setError(null);
    try {
      const updated = await api<Member>(
        `/servers/${selectedServerId}/members/${userId}`,
        'PATCH',
        {
          role_title: roleTitle,
          daily_capacity_hours: dailyHours,
        },
      );
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              members: prev.members.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)),
            }
          : prev,
      );
      setNotice(`${updated.display_name}님의 기준 근무시간을 저장했습니다.`);
    } catch (err) {
      setError(errMsg(err, '팀원 정보를 저장하지 못했습니다.'));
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
    if (task.project_id && projectMap.get(task.project_id)?.archived) return true;
    const ch = task.channel_id ? channelMap.get(task.channel_id) : undefined;
    if (!ch?.project_id) return false;
    return Boolean(projectMap.get(ch.project_id)?.archived);
  }

  // Next-to-ship project summary for sidebar tray mini card
  const nextToShip = useMemo(() => {
    if (!detail) return null;
    const today = todayIso();
    const candidates = detail.projects
      .map((p, idx) => ({ p, idx }))
      .filter(({ p }) => !p.archived)
      .sort((a, b) => {
        const ad = a.p.target_ship_date ?? '9999-12-31';
        const bd = b.p.target_ship_date ?? '9999-12-31';
        return ad.localeCompare(bd);
      });
    if (candidates.length === 0) return null;
    const chosen = candidates.find(({ p }) => Boolean(p.target_ship_date)) ?? candidates[0];
    const pTasks = detail.tasks.filter((t) => t.project_id === chosen.p.id);
    const doneCount = pTasks.filter((t) => t.status === 'done').length;
    const pct = pTasks.length > 0 ? Math.round((doneCount / pTasks.length) * 100) : 0;
    const dLeft = chosen.p.target_ship_date ? daysBetween(today, chosen.p.target_ship_date) : null;
    return {
      project: chosen.p,
      color: projectColor(chosen.p, chosen.idx),
      pct,
      dLeft,
    };
  }, [detail]);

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
        </div>
      </div>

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
            <div className="tree-heading">
              프로젝트
              {isOwner && (
                <button
                  type="button"
                  className="ghost icon-btn"
                  aria-label="프로젝트 추가"
                  title="프로젝트 추가"
                  onClick={() => startCreation('project')}
                >
                  <Plus size={16} />
                </button>
              )}
            </div>
            {detail.projects.map((proj, pIdx) => {
              const channels = channelsByProject.get(proj.id) ?? [];
              const open = !!expanded[proj.id];
              const Icon = proj.archived ? Archive : open ? FolderOpen : Folder;
              const pColor = projectColor(proj, pIdx);
              const lateCnt = detail.tasks.filter(
                (t) => t.project_id === proj.id && isTaskLate(t),
              ).length;
              return (
                <div key={proj.id} className="project-branch">
                  <div className="project-row">
                    <button type="button" className="project-toggle" aria-expanded={open}
                      aria-controls={`channels-${proj.id}`} title={proj.name}
                      aria-label={`${proj.name}${proj.archived ? ' (보관됨)' : ''}${proj.visibility === 'restricted' ? ' (제한됨)' : ''}`}
                      data-active={
                        (selectedProject?.id === proj.id && activeTab === 'chat') ||
                        (activeTab === 'projects' && selectedProjectId === proj.id)
                      }
                      onClick={() => setExpanded(prev => ({ ...prev, [proj.id]: !open }))}>
                      <ChevronRight size={14} aria-hidden="true" />
                      <span
                        className="ls-dot"
                        style={{ background: pColor }}
                        aria-hidden="true"
                      />
                      <Icon size={15} aria-hidden="true" />
                      <span className="tray-channel-name">{proj.name}</span>
                      {proj.visibility === 'restricted' && <Lock size={12} aria-hidden="true" />}
                      {lateCnt > 0 ? (
                        <span className="ls-tray-late-badge tabular" title={`지연 작업 ${lateCnt}건`}>
                          {lateCnt}
                        </span>
                      ) : (
                        <small>{proj.archived ? '보관됨' : channels.length}</small>
                      )}
                    </button>
                    <button
                      type="button"
                      className="ghost icon-btn"
                      aria-label={`${proj.name} 대시보드 열기`}
                      title={`${proj.name} 대시보드 열기`}
                      onClick={() => {
                        setSelectedProjectId(proj.id);
                        setActiveTab('projects');
                        closeMobileDrawer();
                      }}
                    >
                      <CalendarRange size={13} aria-hidden="true" />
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

          {nextToShip && (
            <button
              type="button"
              className="ls-next-ship-card"
              onClick={() => {
                setSelectedProjectId(nextToShip.project.id);
                setActiveTab('projects');
                closeMobileDrawer();
              }}
            >
              <div className="ls-next-ship-ring" aria-hidden="true">
                <svg viewBox="0 0 40 40" width="40" height="40">
                  <circle cx="20" cy="20" r="16" className="ls-ring-bg" />
                  <circle
                    cx="20"
                    cy="20"
                    r="16"
                    className="ls-ring-fg"
                    style={{
                      stroke: nextToShip.color,
                      strokeDasharray: `${(nextToShip.pct / 100) * 100.5} 100.5`,
                    }}
                  />
                </svg>
                <span className="ls-ring-pct tabular">{nextToShip.pct}%</span>
              </div>
              <div className="ls-next-ship-meta">
                <span className="ls-next-ship-kicker">다음 출시</span>
                <strong className="ls-next-ship-name">{nextToShip.project.name}</strong>
                <span className="ls-next-ship-sub tabular">
                  {nextToShip.project.target_ship_date
                    ? `${formatMonthDay(nextToShip.project.target_ship_date)} · ${
                        nextToShip.dLeft !== null
                          ? nextToShip.dLeft < 0
                            ? `D+${Math.abs(nextToShip.dLeft)}`
                            : nextToShip.dLeft === 0
                              ? 'D-Day'
                              : `D-${nextToShip.dLeft}`
                          : ''
                      }`
                    : '출시일 미정'}
                </span>
              </div>
            </button>
          )}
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
              <label>클라이언트 / 구분 (선택)<input type="text" placeholder="예: 내부 제품, 고객사명"
                value={newProjectClient} onChange={e => setNewProjectClient(e.target.value)} /></label>
              <label>목표 출시일 (선택)<input type="date"
                value={newProjectShipDate} onChange={e => setNewProjectShipDate(e.target.value)} /></label>
              <div className="stack" style={{ gap: 6 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>프로젝트 테마 컬러</span>
                <div className="row" style={{ gap: 8 }}>
                  {PROJECT_COLORS.map((c) => (
                    <button
                      key={c.hex}
                      type="button"
                      className={`ls-color-swatch${newProjectColor === c.hex ? ' is-selected' : ''}`}
                      style={{ background: c.hex }}
                      aria-label={`${c.label} 컬러`}
                      title={c.label}
                      onClick={() => setNewProjectColor(c.hex)}
                    />
                  ))}
                </div>
              </div>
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
                  aria-selected={activeTab === 'timeline'}
                  className={activeTab === 'timeline' ? 'selected' : undefined}
                  onClick={() => setActiveTab('timeline')}
                >
                  <CalendarRange size={14} /> 타임라인
                </button>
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
                  aria-selected={activeTab === 'projects'}
                  className={activeTab === 'projects' ? 'selected' : undefined}
                  onClick={() => {
                    setSelectedProjectId(null);
                    setActiveTab('projects');
                  }}
                >
                  <Folder size={14} /> 프로젝트 ({detail?.projects.length ?? 0})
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
                  aria-selected={activeTab === 'members'}
                  className={activeTab === 'members' ? 'selected' : undefined}
                  onClick={() => setActiveTab('members')}
                >
                  <Users size={14} /> 팀 리소스 ({detail?.members.length ?? 0})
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
              <div className="channel-conversation syna-enter">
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
                        id="channel-message-search"
                        name="q"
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
                        <SkeletonList rows={4} label="메시지를 불러오는 중…" />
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
                                  {msg.agent ? msg.agent.name : (author ? author.display_name : '나간 멤버')}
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
                                    ? `${memberMap.get(parent.author_id)?.display_name ?? '나간 멤버'}: ${parent.body.slice(0, 60)}`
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
                            {memberMap.get(replyTo.author_id)?.display_name ?? '나간 멤버'}님에게 답장:{' '}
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

            {activeTab === 'timeline' && selectedServer && detail && (
              <div className="scroll syna-enter">
                <TimelineDashboard
                  displayName={me.display_name || me.username}
                  defaultWeeks={me.preferences?.timeline_default_weeks}
                  members={detail.members}
                  projects={detail.projects}
                  tasks={detail.tasks}
                  selectedMemberId={timelineMemberId}
                  onSelectMemberId={setTimelineMemberId}
                  onOpenProject={(pid) => {
                    setSelectedProjectId(pid);
                    setActiveTab('projects');
                  }}
                  onShiftTask={(task, delta) => void handleShiftTask(task, delta)}
                  onOpenNewTask={(pid) => openQuickTaskModal(pid)}
                />
              </div>
            )}

            {activeTab === 'tasks' && selectedServer && detail && (
              <div className="scroll syna-enter">
                <TasksWorkspace
                  serverId={selectedServer.id}
                  members={detail.members}
                  projects={detail.projects}
                  tasks={detail.tasks}
                  serverAgents={serverAgents}
                  handoffs={handoffs}
                  busyKey={busyKey}
                  onOpenNewTask={(pid) => openQuickTaskModal(pid)}
                  onUpdateStatus={(task, status) => void handleUpdateTaskStatus(task, status)}
                  onToggleChecklistItem={(task, itemId) =>
                    void handleToggleChecklistItem(task, itemId)
                  }
                  onReloadHandoffs={() => {
                    api<HandoffItem[]>(`/servers/${selectedServer.id}/handoffs`)
                      .then(setHandoffs)
                      .catch(() => {});
                    window.dispatchEvent(new Event('sync'));
                  }}
                />
              </div>
            )}

            {activeTab === 'agents' && selectedServer && detail && (
              <div className="panel scroll syna-enter">
                <ServerAgentsPanel
                  serverId={selectedServer.id}
                  uid={me.id}
                  isOwner={isOwner}
                  projects={detail.projects}
                  mode="member"
                />
              </div>
            )}

            {activeTab === 'projects' && selectedServer && detail && (
              <div className="scroll syna-enter">
                {(() => {
                  const activeProjIdx = selectedProjectId
                    ? detail.projects.findIndex((p) => p.id === selectedProjectId)
                    : -1;
                  const activeProj = activeProjIdx >= 0 ? detail.projects[activeProjIdx] : null;
                  if (activeProj) {
                    return (
                      <ProjectDetailView
                        project={activeProj}
                        projectIndex={activeProjIdx}
                        members={detail.members}
                        tasks={detail.tasks.filter((t) => t.project_id === activeProj.id)}
                        activity={(detail.activity ?? []).filter(
                          (a) => a.project_id === activeProj.id,
                        )}
                        isOwner={isOwner}
                        onBack={() => setSelectedProjectId(null)}
                        onEditProject={() =>
                          setEditingProjectMeta({
                            id: activeProj.id,
                            name: activeProj.name,
                            client: activeProj.client ?? '',
                            color: projectColor(activeProj, activeProjIdx),
                            lead_id: activeProj.lead_id ?? '',
                            start_date: activeProj.start_date ?? '',
                            target_ship_date: activeProj.target_ship_date ?? '',
                          })
                        }
                        onOpenNewTask={() => openQuickTaskModal(activeProj.id)}
                        onToggleTaskStatus={(task, next) =>
                          void handleUpdateTaskStatus(task, next)
                        }
                        onToggleChecklistItem={(task, itemId) =>
                          void handleToggleChecklistItem(task, itemId)
                        }
                        onShiftTask={(task, delta) => void handleShiftTask(task, delta)}
                        onToggleArchive={
                          isOwner ? () => void handleToggleArchive(activeProj) : undefined
                        }
                        onDeleteProject={
                          isOwner && activeProj.archived
                            ? () => setConfirmDeleteProject(activeProj)
                            : undefined
                        }
                      />
                    );
                  }
                  return (
                    <div className="ls-stack">
                      <div className="ls-page-head">
                        <div>
                          <h2 className="ls-hero-greeting">프로젝트</h2>
                          <p className="ls-hero-sub tabular">
                            진행 중 {detail.projects.filter((p) => !p.archived).length}개 · 전체{' '}
                            {detail.projects.length}개 프로젝트
                          </p>
                        </div>
                        {isOwner && (
                          <div className="ls-head-controls">
                            <button
                              type="button"
                              className="ls-btn-primary"
                              onClick={() => startCreation('project')}
                            >
                              <Plus size={14} aria-hidden="true" /> 새 프로젝트
                            </button>
                          </div>
                        )}
                      </div>

                      {detail.projects.length === 0 ? (
                        <div className="ls-card ls-empty">
                          등록된 프로젝트가 없습니다. 새 프로젝트를 만들어 일정과 리소스를 관리해 보세요.
                        </div>
                      ) : (
                        <div className="ls-projects-hub-grid">
                          {detail.projects.map((p, idx) => {
                            const col = projectColor(p, idx);
                            const pTasks = detail.tasks.filter((t) => t.project_id === p.id);
                            const doneCnt = pTasks.filter((t) => t.status === 'done').length;
                            const lateCnt = pTasks.filter((t) => isTaskLate(t)).length;
                            const pct =
                              pTasks.length > 0 ? Math.round((doneCnt / pTasks.length) * 100) : 0;
                            const dLeft = p.target_ship_date
                              ? daysBetween(todayIso(), p.target_ship_date)
                              : null;
                            return (
                              <article key={p.id} className="ls-card ls-project-hub-card">
                                <div className="ls-project-hub-top">
                                  <div className="row" style={{ gap: 8 }}>
                                    <span
                                      className="ls-dot"
                                      style={{ background: col }}
                                      aria-hidden="true"
                                    />
                                    <span className="ls-client-pill" style={{ background: col }}>
                                      {p.client || (p.visibility === 'restricted' ? '제한됨' : '전체')}
                                    </span>
                                    {p.archived && <span className="ls-late-badge">보관됨</span>}
                                    {lateCnt > 0 && (
                                      <span className="ls-late-badge tabular">{lateCnt} 지연</span>
                                    )}
                                  </div>
                                  <span className="ls-hub-pct tabular">{pct}%</span>
                                </div>

                                <button
                                  type="button"
                                  className="ls-project-hub-title-btn"
                                  onClick={() => setSelectedProjectId(p.id)}
                                >
                                  <h3>{p.name}</h3>
                                </button>

                                <div className="ls-progress-track">
                                  <div
                                    className="ls-progress-fill"
                                    style={{ width: `${pct}%`, background: col }}
                                  />
                                </div>

                                <div className="ls-project-hub-foot tabular">
                                  <span>
                                    작업 {doneCnt}/{pTasks.length} · 멤버 {p.member_ids.length}명
                                  </span>
                                  <span>
                                    {p.target_ship_date
                                      ? `${formatMonthDay(p.target_ship_date)} (${
                                          dLeft !== null
                                            ? dLeft < 0
                                              ? `D+${Math.abs(dLeft)}`
                                              : dLeft === 0
                                                ? 'D-Day'
                                                : `D-${dLeft}`
                                            : ''
                                        })`
                                      : '출시일 미정'}
                                  </span>
                                </div>

                                <div className="ls-project-hub-actions">
                                  <button
                                    type="button"
                                    className="ls-quick-btn"
                                    onClick={() => setSelectedProjectId(p.id)}
                                  >
                                    상세 대시보드 →
                                  </button>
                                  {isOwner && !p.archived && (
                                    <button
                                      type="button"
                                      className="ls-quick-btn"
                                      onClick={() =>
                                        setEditingProjectMeta({
                                          id: p.id,
                                          name: p.name,
                                          client: p.client ?? '',
                                          color: col,
                                          lead_id: p.lead_id ?? '',
                                          start_date: p.start_date ?? '',
                                          target_ship_date: p.target_ship_date ?? '',
                                        })
                                      }
                                    >
                                      편집
                                    </button>
                                  )}
                                  {isOwner && (
                                    <button
                                      type="button"
                                      className="ls-quick-btn"
                                      disabled={busyKey === `archive-${p.id}`}
                                      onClick={() => void handleToggleArchive(p)}
                                    >
                                      {p.archived ? '복원' : '보관'}
                                    </button>
                                  )}
                                  {isOwner && p.archived && (
                                    <button
                                      type="button"
                                      className="ls-quick-btn is-danger"
                                      disabled={busyKey === `delete-${p.id}`}
                                      onClick={() => setConfirmDeleteProject(p)}
                                    >
                                      <Trash2 size={12} aria-hidden="true" /> 영구 삭제
                                    </button>
                                  )}
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {activeTab === 'members' && selectedServer && detail && (
              <div className="scroll syna-enter">
                <TeamWorkloadView
                  meId={me.id}
                  isOwner={isOwner}
                  members={detail.members}
                  projects={detail.projects}
                  tasks={detail.tasks}
                  inviteCode={inviteCode}
                  copiedCode={copiedCode}
                  busyKey={busyKey}
                  onCreateInvite={() => void handleCreateInvite()}
                  onCopyInvite={() => void handleCopyInvite()}
                  onUpdateMemberProfile={handleUpdateMemberProfile}
                  onShowOnTimeline={(memberId) => {
                    setTimelineMemberId(memberId);
                    setActiveTab('timeline');
                  }}
                />
              </div>
            )}
          </>
        )}
      </section>

      {quickTaskModal && selectedServer && detail && createPortal(
        <div
          className="ls-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="quick-task-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busyKey) setQuickTaskModal(null);
          }}
        >
          <form className="ls-modal-card stack" onSubmit={(e) => void handleCreateQuickTask(e)}>
            <div className="ls-modal-head">
              <h3 id="quick-task-title">새 작업 추가</h3>
              <button
                type="button"
                className="ghost icon-btn"
                aria-label="닫기"
                onClick={() => setQuickTaskModal(null)}
              >
                <X size={16} />
              </button>
            </div>
            <label>
              작업 이름
              <input
                autoFocus
                required
                placeholder="예: 결제 웹훅 재시도 로직 구현"
                value={quickTaskModal.title}
                onChange={(e) =>
                  setQuickTaskModal((prev) => (prev ? { ...prev, title: e.target.value } : prev))
                }
              />
            </label>
            <div className="ls-form-grid-2">
              <label>
                프로젝트
                <select
                  value={quickTaskModal.project_id}
                  onChange={(e) =>
                    setQuickTaskModal((prev) =>
                      prev ? { ...prev, project_id: e.target.value } : prev,
                    )
                  }
                >
                  <option value="">서버 공통</option>
                  {detail.projects
                    .filter((p) => !p.archived)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                담당자
                <select
                  value={quickTaskModal.assignee_id}
                  onChange={(e) =>
                    setQuickTaskModal((prev) =>
                      prev ? { ...prev, assignee_id: e.target.value } : prev,
                    )
                  }
                >
                  <option value="">미배정</option>
                  {detail.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.display_name} (@{m.username})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="ls-form-grid-2">
              <label>
                시작일
                <input
                  type="date"
                  value={quickTaskModal.start_date}
                  onChange={(e) =>
                    setQuickTaskModal((prev) =>
                      prev ? { ...prev, start_date: e.target.value } : prev,
                    )
                  }
                />
              </label>
              <label>
                마감일
                <input
                  type="date"
                  value={quickTaskModal.due}
                  onChange={(e) =>
                    setQuickTaskModal((prev) => (prev ? { ...prev, due: e.target.value } : prev))
                  }
                />
              </label>
            </div>
            <div className="ls-form-grid-2">
              <label>
                우선순위
                <select
                  value={quickTaskModal.priority}
                  onChange={(e) =>
                    setQuickTaskModal((prev) =>
                      prev ? { ...prev, priority: e.target.value as TaskPriority } : prev,
                    )
                  }
                >
                  <option value="high">높음 (HIGH)</option>
                  <option value="medium">보통 (MID)</option>
                  <option value="low">낮음 (LOW)</option>
                </select>
              </label>
              <label>
                주간 배정 공수 (시간/주)
                <input
                  type="number"
                  min={0}
                  max={80}
                  step={0.5}
                  value={quickTaskModal.weekly_hours}
                  onChange={(e) =>
                    setQuickTaskModal((prev) =>
                      prev ? { ...prev, weekly_hours: e.target.value } : prev,
                    )
                  }
                />
              </label>
            </div>
            <label>
              서브태스크 체크리스트 (줄바꿈으로 구분, 선택)
              <textarea
                rows={3}
                placeholder={'API 스키마 정의\n단위 테스트 작성'}
                value={quickTaskModal.checklistText}
                onChange={(e) =>
                  setQuickTaskModal((prev) =>
                    prev ? { ...prev, checklistText: e.target.value } : prev,
                  )
                }
              />
            </label>
            <div className="ls-modal-foot">
              <button
                type="button"
                disabled={busyKey === 'create-quick-task'}
                onClick={() => setQuickTaskModal(null)}
              >
                취소
              </button>
              <button
                type="submit"
                className="ls-btn-primary"
                disabled={busyKey === 'create-quick-task' || !quickTaskModal.title.trim()}
              >
                작업 추가
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {editingProjectMeta && selectedServer && detail && createPortal(
        <div
          className="ls-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-project-meta-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busyKey) setEditingProjectMeta(null);
          }}
        >
          <form className="ls-modal-card stack" onSubmit={(e) => void handleSaveProjectMeta(e)}>
            <div className="ls-modal-head">
              <h3 id="edit-project-meta-title">프로젝트 정보 편집</h3>
              <button
                type="button"
                className="ghost icon-btn"
                aria-label="닫기"
                onClick={() => setEditingProjectMeta(null)}
              >
                <X size={16} />
              </button>
            </div>
            <label>
              프로젝트 이름
              <input
                autoFocus
                required
                value={editingProjectMeta.name}
                onChange={(e) =>
                  setEditingProjectMeta((prev) =>
                    prev ? { ...prev, name: e.target.value } : prev,
                  )
                }
              />
            </label>
            <div className="ls-form-grid-2">
              <label>
                클라이언트 / 구분
                <input
                  value={editingProjectMeta.client}
                  onChange={(e) =>
                    setEditingProjectMeta((prev) =>
                      prev ? { ...prev, client: e.target.value } : prev,
                    )
                  }
                />
              </label>
              <label>
                리드 담당자
                <select
                  value={editingProjectMeta.lead_id}
                  onChange={(e) =>
                    setEditingProjectMeta((prev) =>
                      prev ? { ...prev, lead_id: e.target.value } : prev,
                    )
                  }
                >
                  <option value="">미지정</option>
                  {detail.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.display_name} (@{m.username})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="ls-form-grid-2">
              <label>
                시작일
                <input
                  type="date"
                  value={editingProjectMeta.start_date}
                  onChange={(e) =>
                    setEditingProjectMeta((prev) =>
                      prev ? { ...prev, start_date: e.target.value } : prev,
                    )
                  }
                />
              </label>
              <label>
                목표 출시일
                <input
                  type="date"
                  value={editingProjectMeta.target_ship_date}
                  onChange={(e) =>
                    setEditingProjectMeta((prev) =>
                      prev ? { ...prev, target_ship_date: e.target.value } : prev,
                    )
                  }
                />
              </label>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>테마 컬러</span>
              <div className="row" style={{ gap: 8 }}>
                {PROJECT_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    className={`ls-color-swatch${editingProjectMeta.color === c.hex ? ' is-selected' : ''}`}
                    style={{ background: c.hex }}
                    aria-label={`${c.label} 컬러`}
                    title={c.label}
                    onClick={() =>
                      setEditingProjectMeta((prev) =>
                        prev ? { ...prev, color: c.hex } : prev,
                      )
                    }
                  />
                ))}
              </div>
            </div>
            <div className="ls-modal-foot">
              <button
                type="button"
                disabled={busyKey === 'edit-project-meta'}
                onClick={() => setEditingProjectMeta(null)}
              >
                취소
              </button>
              <button
                type="submit"
                className="ls-btn-primary"
                disabled={busyKey === 'edit-project-meta' || !editingProjectMeta.name.trim()}
              >
                저장
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {selectedServer && showServerForms && createPortal(
        <div
          className="ls-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="server-forms-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busyKey) {
              setShowServerForms(false);
              if (location.hash.endsWith('/new') && selectedServerId) {
                location.hash = `서버/${selectedServerId}`;
              }
            }
          }}
        >
          <div className="ls-modal-card stack">
            <div className="ls-modal-head">
              <h3 id="server-forms-modal-title">새 서버 만들기 또는 참여</h3>
              <button
                type="button"
                className="ghost icon-btn"
                aria-label="닫기"
                onClick={() => {
                  setShowServerForms(false);
                  if (location.hash.endsWith('/new') && selectedServerId) {
                    location.hash = `서버/${selectedServerId}`;
                  }
                }}
              >
                <X size={16} />
              </button>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: '0.86rem' }}>
              새 팀 서버를 만들거나 초대 코드를 입력해 기존 서버에 참여하세요.
            </p>
            {serverFormsNode}
          </div>
        </div>,
        document.body,
      )}

      {confirmDeleteProject && createPortal(
        <div
          className="ls-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-project-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busyKey) setConfirmDeleteProject(null);
          }}
        >
          <div className="ls-modal-card stack">
            <div className="ls-modal-head">
              <h3 id="delete-project-title">보관된 프로젝트 영구 삭제</h3>
              <button
                type="button"
                className="ghost icon-btn"
                aria-label="닫기"
                onClick={() => setConfirmDeleteProject(null)}
              >
                <X size={16} />
              </button>
            </div>
            <p style={{ margin: 0, fontSize: '0.9rem' }}>
              <strong>{confirmDeleteProject.name}</strong> 프로젝트와 포함된 채널·대화·작업·활동 기록을
              영구 삭제합니다. 삭제 후에는 복구할 수 없습니다.
            </p>
            <div className="ls-modal-foot">
              <button
                type="button"
                disabled={busyKey === `delete-${confirmDeleteProject.id}`}
                onClick={() => setConfirmDeleteProject(null)}
              >
                취소
              </button>
              <button
                type="button"
                className="danger"
                disabled={busyKey === `delete-${confirmDeleteProject.id}`}
                onClick={() => void handleDeleteArchivedProject(confirmDeleteProject)}
              >
                <Trash2 size={14} aria-hidden="true" /> 영구 삭제
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {undoToast && createPortal(
        <div className="ls-undo-toast" role="status" aria-live="polite">
          <span>{undoToast.label}</span>
          <button
            type="button"
            className="ls-undo-btn"
            onClick={() => {
              const fn = undoToast.onUndo;
              setUndoToast(null);
              void fn();
            }}
          >
            <Undo2 size={13} aria-hidden="true" /> 실행 취소
          </button>
        </div>,
        document.body,
      )}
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
                      {p.archived && (
                        <button
                          type="button"
                          className="danger"
                          disabled={busyKey === `delete-${p.id}`}
                          onClick={() => setConfirmDeleteProject(p)}
                        >
                          <Trash2 size={14} /> 영구 삭제
                        </button>
                      )}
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

  async function handleRemoveMember(uid: string) {
    if (!selectedServer) return;
    const sid = selectedServer.id;
    setBusyKey(`remove-${uid}`);
    setError('');
    try {
      await api(`/servers/${sid}/members/${uid}`, 'DELETE');
      setPendingRemoval(null);
      if (uid === me.id) {
        setSettingsId(null);
        detailCacheRef.current.delete(sid);
        setDetail(null);
        location.hash = '서버';
        setNotice('서버에서 나갔습니다.');
        await loadServers(true);
      } else {
        setNotice('멤버를 내보냈습니다.');
        await loadDetail(sid, true);
      }
      window.dispatchEvent(new Event('sync'));
    } catch (err) {
      setError(errMsg(err, uid === me.id ? '서버에서 나가지 못했습니다.' : '멤버를 내보내지 못했습니다.'));
    } finally {
      setBusyKey(null);
    }
  }

  function removalControls(member: { id: string; display_name: string }) {
    if (!selectedServer || member.id === selectedServer.owner_id) return null;
    const self = member.id === me.id;
    if (!self && !isOwner) return null;
    if (pendingRemoval !== member.id) {
      return (
        <button type="button" className="ghost danger member-remove"
          aria-label={self ? undefined : `${member.display_name} 내보내기`}
          onClick={() => setPendingRemoval(member.id)}>
          {self ? '서버 나가기' : '내보내기'}
        </button>
      );
    }
    return (
      <div className="member-confirm" role="group" aria-label={self ? '서버 나가기 확인' : '내보내기 확인'}>
        <p>
          {self
            ? '서버를 나갈까요? 프로젝트 접근과 에이전트 연결이 해제되며, 다시 들어오려면 새 초대 코드가 필요합니다.'
            : `${member.display_name}님을 내보낼까요? 프로젝트 접근, 에이전트 연결, 미완료 작업 담당이 해제됩니다.`}
        </p>
        <button type="button" className="danger" disabled={busyKey === `remove-${member.id}`}
          onClick={() => void handleRemoveMember(member.id)}>
          {self ? '나가기 확인' : '내보내기 확인'}
        </button>
        <button type="button" onClick={() => setPendingRemoval(null)}>취소</button>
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
              {removalControls(m)}
            </div>
          ))}
        </div>
      </div>
    );
  }
}
