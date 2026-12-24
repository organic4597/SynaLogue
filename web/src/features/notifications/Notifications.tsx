import { ContextTray } from '../../app/InspectorContext';
import { SkeletonList } from '../../app/Skeleton';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AtSign,
  Bell,
  Check,
  CheckCheck,
  CheckSquare,
  ExternalLink,
  RefreshCw,
  Reply,
  RotateCcw,
  UserPlus,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { markRoomRead } from '../../lib/roomRead';

export type NotificationKind =
  | 'mention'
  | 'reply'
  | 'task'
  | 'friend_request'
  | 'message'
  | 'group_invite'
  | 'friend_accept';
type FilterKind = 'all' | NotificationKind;

export interface NotificationCounts {
  all: number;
  mention: number;
  reply: number;
  task: number;
  friend_request: number;
  message: number;
  group_invite: number;
  friend_accept: number;
}

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  source_id: string;
  server_id: string | null;
  channel_id: string | null;
  conversation_id: string | null;
  channel_name: string | null;
  actor_id: string | null;
  actor_username: string | null;
  actor_display_name: string | null;
  title: string | null;
  body: string | null;
  status: string | null;
  link: string;
  is_read: boolean;
  muted: boolean;
  occurred_at: string;
}

export interface MutedChannel {
  channel_id: string;
  channel_name: string;
  server_id: string;
  muted_at: string;
}

interface NotificationsResponse {
  items: NotificationItem[];
  unread_count: number;
  muted_unread_count: number;
  counts: NotificationCounts;
  muted_channels: MutedChannel[];
  synced_at: string;
}

interface SummaryResponse {
  unread_count: number;
  muted_unread_count: number;
  counts: NotificationCounts;
  synced_at: string;
}

interface MutationSummaryResponse extends SummaryResponse {
  ok: boolean;
}

export interface NotificationSyncDetail {
  unreadCount: number;
  mutedUnreadCount: number;
  counts: NotificationCounts;
  syncedAt: string;
  sourceId: string;
}

export const NOTIFICATIONS_SYNC_EVENT = 'synalogue:notifications-sync';
export const NOTIFICATIONS_REFRESH_EVENT = 'synalogue:notifications-refresh';
const STORAGE_PULSE_KEY = 'synalogue:notifications-pulse';
const POLL_INTERVAL_MS = 15_000;

const EMPTY_COUNTS: NotificationCounts = {
  all: 0,
  mention: 0,
  reply: 0,
  task: 0,
  friend_request: 0,
  message: 0,
  group_invite: 0,
  friend_accept: 0,
};

const FILTER_OPTIONS: ReadonlyArray<{
  key: FilterKind;
  label: string;
}> = [
  { key: 'all', label: '전체' },
  { key: 'mention', label: '멘션' },
  { key: 'reply', label: '답장' },
  { key: 'task', label: '할당된 작업' },
  { key: 'friend_request', label: '친구 요청' },
  { key: 'message', label: '메시지' },
  { key: 'group_invite', label: '그룹 초대' },
  { key: 'friend_accept', label: '친구 수락' },
];

const TASK_STATUS_LABELS: Record<string, string> = {
  todo: '할 일',
  open: '열림',
  pending: '대기 중',
  in_progress: '진행 중',
  doing: '진행 중',
  review: '검토 중',
  done: '완료',
  completed: '완료',
  closed: '종료',
  cancelled: '취소됨',
  canceled: '취소됨',
};

function kindLabel(kind: NotificationKind): string {
  switch (kind) {
    case 'mention':
      return '멘션';
    case 'reply':
      return '답장';
    case 'task':
      return '작업';
    case 'friend_request':
      return '친구 요청';
    case 'message':
      return '메시지';
    case 'group_invite':
      return '그룹 초대';
    case 'friend_accept':
      return '친구 수락';
  }
}

function KindIcon({ kind }: { kind: FilterKind }) {
  switch (kind) {
    case 'mention':
      return <AtSign size={15} aria-hidden="true" />;
    case 'reply':
      return <Reply size={15} aria-hidden="true" />;
    case 'task':
      return <CheckSquare size={15} aria-hidden="true" />;
    case 'friend_request':
      return <UserPlus size={15} aria-hidden="true" />;
    case 'group_invite':
      return <UserPlus size={15} aria-hidden="true" />;
    case 'friend_accept':
      return <Check size={15} aria-hidden="true" />;
    case 'message':
      return <Bell size={15} aria-hidden="true" />;
    default:
      return <Bell size={15} aria-hidden="true" />;
  }
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts) || ts <= 0) return '시간 정보 없음';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return '방금 전';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}시간 전`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}일 전`;
  return new Date(ts).toLocaleString('ko-KR', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatSyncTime(iso: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  return new Date(ts).toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatActor(item: NotificationItem): string {
  if (item.actor_display_name && item.actor_username) {
    return `${item.actor_display_name} (@${item.actor_username})`;
  }
  if (item.actor_display_name) return item.actor_display_name;
  if (item.actor_username) return `@${item.actor_username}`;
  return '팀원';
}

function taskStatusLabel(status: string | null): string | null {
  if (!status) return null;
  const key = status.trim().toLowerCase();
  return TASK_STATUS_LABELS[key] ?? status;
}

function countsChanged(a: NotificationCounts, b: NotificationCounts): boolean {
  return (
    a.all !== b.all ||
    a.mention !== b.mention ||
    a.reply !== b.reply ||
    a.task !== b.task ||
    a.friend_request !== b.friend_request ||
    a.message !== b.message ||
    a.group_invite !== b.group_invite ||
    a.friend_accept !== b.friend_accept
  );
}

function notificationErrorMessage(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : '';
  if (!message || /failed to fetch|networkerror|load failed/i.test(message)) {
    return fallback;
  }
  return message;
}

export default function Notifications({ me }: { me: Me }) {
  const [kindFilter, setKindFilter] = useState<FilterKind>(() => {
    try {
      const stored = sessionStorage.getItem(`syna:notifications:filter:${me.id}`);
      if (stored && FILTER_OPTIONS.some((opt) => opt.key === stored)) {
        return stored as FilterKind;
      }
    } catch {
      // ignore storage failures
    }
    return 'all';
  });
  const [unreadOnly, setUnreadOnly] = useState<boolean>(false);
  const [includeMuted, setIncludeMuted] = useState<boolean>(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [mutedUnreadCount, setMutedUnreadCount] = useState<number>(0);
  const [counts, setCounts] = useState<NotificationCounts>(EMPTY_COUNTS);
  const [mutedChannels, setMutedChannels] = useState<MutedChannel[]>([]);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);

  const [visibleLimit, setVisibleLimit] = useState<number>(60);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(`syna:notifications:filter:${me.id}`, kindFilter);
    } catch {
      // ignore storage failures
    }
  }, [kindFilter, me.id]);

  useEffect(() => {
    if (!actionNotice) return;
    const timer = window.setTimeout(() => setActionNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);

  const instanceIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `notif-${Math.random().toString(36).slice(2)}`,
  );
  const requestSeqRef = useRef<number>(0);
  const summarySnapshotRef = useRef<{
    unread: number;
    mutedUnread: number;
    counts: NotificationCounts;
  }>({
    unread: 0,
    mutedUnread: 0,
    counts: EMPTY_COUNTS,
  });
  const pollTickRef = useRef<number>(0);

  const broadcastSync = useCallback(
    (
      nextUnread: number,
      nextMutedUnread: number,
      nextCounts: NotificationCounts,
      nextSyncedAt: string,
      notifyTabs: boolean,
    ) => {
      summarySnapshotRef.current = {
        unread: nextUnread,
        mutedUnread: nextMutedUnread,
        counts: nextCounts,
      };
      const detail: NotificationSyncDetail = {
        unreadCount: nextUnread,
        mutedUnreadCount: nextMutedUnread,
        counts: nextCounts,
        syncedAt: nextSyncedAt,
        sourceId: instanceIdRef.current,
      };
      window.dispatchEvent(
        new CustomEvent<NotificationSyncDetail>(NOTIFICATIONS_SYNC_EVENT, { detail }),
      );
      if (notifyTabs) {
        try {
          window.localStorage.setItem(
            STORAGE_PULSE_KEY,
            `${instanceIdRef.current}:${Date.now()}`,
          );
        } catch {
          // 저장소 접근이 제한된 환경에서는 무시합니다.
        }
      }
    },
    [],
  );

  const loadNotifications = useCallback(
    async (opts?: { silent?: boolean; notifyTabs?: boolean }) => {
      const seq = ++requestSeqRef.current;
      const silent = opts?.silent ?? false;
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      try {
        const params = new URLSearchParams();
        if (kindFilter !== 'all') params.set('kind', kindFilter);
        if (unreadOnly) params.set('unread_only', 'true');
        if (includeMuted) params.set('include_muted', 'true');
        params.set('limit', String(visibleLimit));

        const data = await api<NotificationsResponse>(
          `/notifications?${params.toString()}`,
        );
        if (seq !== requestSeqRef.current) return;

        setItems(data.items);
        setUnreadCount(data.unread_count);
        setMutedUnreadCount(data.muted_unread_count);
        setCounts(data.counts);
        setMutedChannels(data.muted_channels);
        setSyncedAt(data.synced_at);
        setError(null);

        broadcastSync(
          data.unread_count,
          data.muted_unread_count,
          data.counts,
          data.synced_at,
          opts?.notifyTabs ?? false,
        );
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(
          notificationErrorMessage(
            err,
            '알림 목록을 불러오지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
          ),
        );
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [kindFilter, unreadOnly, includeMuted, visibleLimit, broadcastSync],
  );

  useEffect(() => {
    void loadNotifications();
  }, [loadNotifications, me.id]);

  // 전역 창 이벤트 동기화 + 탭 복귀 + 폴링 폴백
  useEffect(() => {
    const handleRefreshEvent = () => {
      void loadNotifications({ silent: true });
    };

    const handleSyncEvent = (event: Event) => {
      const detail = (event as CustomEvent<NotificationSyncDetail>).detail;
      if (!detail || detail.sourceId === instanceIdRef.current) return;
      void loadNotifications({ silent: true });
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadNotifications({ silent: true });
      }
    };

    const handleFocus = () => {
      void loadNotifications({ silent: true });
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_PULSE_KEY || !event.newValue) return;
      if (event.newValue.startsWith(`${instanceIdRef.current}:`)) return;
      void loadNotifications({ silent: true });
    };

    window.addEventListener(NOTIFICATIONS_REFRESH_EVENT, handleRefreshEvent);
    window.addEventListener(NOTIFICATIONS_SYNC_EVENT, handleSyncEvent);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('storage', handleStorage);
    document.addEventListener('visibilitychange', handleVisibility);

    const timer = window.setInterval(async () => {
      if (document.visibilityState !== 'visible') return;
      pollTickRef.current += 1;
      try {
        const summary = await api<SummaryResponse>('/notifications/summary');
        const prev = summarySnapshotRef.current;
        const changed =
          summary.unread_count !== prev.unread ||
          summary.muted_unread_count !== prev.mutedUnread ||
          countsChanged(summary.counts, prev.counts);

        if (changed || pollTickRef.current % 4 === 0) {
          void loadNotifications({ silent: true });
        } else {
          setSyncedAt(summary.synced_at);
        }
      } catch {
        // 백그라운드 폴링 실패 시 기존 상태를 유지합니다.
      }
    }, POLL_INTERVAL_MS);

    return () => {
      window.removeEventListener(NOTIFICATIONS_REFRESH_EVENT, handleRefreshEvent);
      window.removeEventListener(NOTIFICATIONS_SYNC_EVENT, handleSyncEvent);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('storage', handleStorage);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(timer);
    };
  }, [loadNotifications]);

  const handleToggleRead = useCallback(
    async (item: NotificationItem, nextRead: boolean) => {
      const key = `read:${item.id}`;
      setBusyKey(key);
      setError(null);
      try {
        const res = await api<MutationSummaryResponse>(
          '/notifications/read',
          'POST',
          {
            kind: item.kind,
            source_id: item.source_id,
            is_read: nextRead,
          },
        );
        setItems((prev) => {
          const updated = prev.map((it) =>
            it.id === item.id ? { ...it, is_read: nextRead } : it,
          );
          return unreadOnly && nextRead
            ? updated.filter((it) => !it.is_read)
            : updated;
        });
        setUnreadCount(res.unread_count);
        setMutedUnreadCount(res.muted_unread_count);
        setCounts(res.counts);
        setSyncedAt(res.synced_at);
        broadcastSync(
          res.unread_count,
          res.muted_unread_count,
          res.counts,
          res.synced_at,
          true,
        );
      } catch (err) {
        setError(
          notificationErrorMessage(
            err,
            '알림 상태를 변경하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
          ),
        );
      } finally {
        setBusyKey(null);
        window.requestAnimationFrame(() => {
          const same = document.querySelector<HTMLElement>(
            `[data-notification-toggle="${CSS.escape(item.id)}"]`,
          );
          if (same && !(same as HTMLButtonElement).disabled) {
            same.focus();
            return;
          }
          const feed = document.querySelector<HTMLElement>('[role="feed"]');
          feed?.focus();
        });
      }
    },
    [unreadOnly, broadcastSync],
  );

  const handleMarkAllRead = useCallback(async () => {
    setBusyKey('read-all');
    setError(null);
    try {
      const payload: { kind?: NotificationKind; include_muted: boolean } = {
        include_muted: includeMuted,
      };
      if (kindFilter !== 'all') payload.kind = kindFilter;

      const res = await api<MutationSummaryResponse>(
        '/notifications/read-all',
        'POST',
        payload,
      );
      setItems((prev) =>
        unreadOnly
          ? prev.filter((it) => !includeMuted && it.muted)
          : prev.map((it) =>
              includeMuted || !it.muted ? { ...it, is_read: true } : it,
            ),
      );
      setUnreadCount(res.unread_count);
      setMutedUnreadCount(res.muted_unread_count);
      setCounts(res.counts);
      setSyncedAt(res.synced_at);
      setActionNotice('모두 읽음 처리했습니다.');
      broadcastSync(
        res.unread_count,
        res.muted_unread_count,
        res.counts,
        res.synced_at,
        true,
      );
    } catch (err) {
      setError(
        notificationErrorMessage(
          err,
          '모든 알림을 읽음 처리하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
        ),
      );
    } finally {
      setBusyKey(null);
      window.requestAnimationFrame(() => {
        const active = document.activeElement as HTMLElement | null;
        if (!active || active === document.body || (active as HTMLButtonElement).disabled) {
          document.querySelector<HTMLElement>('[role="feed"]')?.focus();
        }
      });
    }
  }, [kindFilter, includeMuted, unreadOnly, broadcastSync]);

  const handleToggleMuteChannel = useCallback(
    async (channelId: string, nextMuted: boolean) => {
      const key = `mute:${channelId}`;
      setBusyKey(key);
      setError(null);
      try {
        await api<MutationSummaryResponse>(
          `/notifications/mutes/${encodeURIComponent(channelId)}`,
          nextMuted ? 'PUT' : 'DELETE',
        );
        await loadNotifications({ silent: true, notifyTabs: true });
      } catch (err) {
        setError(
          notificationErrorMessage(
            err,
            nextMuted
              ? '채널 음소거에 실패했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.'
              : '채널 음소거 해제에 실패했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.',
          ),
        );
      } finally {
        setBusyKey(null);
      }
    },
    [loadNotifications],
  );

  const activeFilterLabel = useMemo(() => {
    return FILTER_OPTIONS.find((f) => f.key === kindFilter)?.label ?? '전체';
  }, [kindFilter]);

  const canMarkAllRead = useMemo(() => {
    const scopeUnread =
      kindFilter === 'all' ? unreadCount : counts[kindFilter];
    return scopeUnread > 0 || (includeMuted && mutedUnreadCount > 0);
  }, [kindFilter, unreadCount, counts, includeMuted, mutedUnreadCount]);

  return (
    <div className="notifications-workspace" aria-label="통합 알림함">
      <ContextTray>
      <aside className="panel stack" aria-label="알림 필터 및 채널 음소거">
        <div className="stack">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <strong className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              <Bell size={16} aria-hidden="true" />
              알림함
            </strong>
            <span className="muted" aria-live="polite">
              미확인 {unreadCount}건
            </span>
          </div>
          <div className="muted" style={{ fontSize: '0.85rem' }}>
            @{me.username} 통합 수신함
          </div>
        </div>

        <nav className="stack" aria-label="알림 유형 필터">
          {FILTER_OPTIONS.map((opt) => {
            const badge = counts[opt.key];
            const isSelected = kindFilter === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                className={`row${isSelected ? ' selected' : ''}`}
                style={{ justifyContent: 'space-between', alignItems: 'center', width: '100%' }}
                aria-pressed={isSelected}
                onClick={() => setKindFilter(opt.key)}
              >
                <span className="row" style={{ alignItems: 'center', gap: '0.45rem' }}>
                  <KindIcon kind={opt.key} />
                  <span>{opt.label}</span>
                </span>
                {badge > 0 && (
                  <span aria-label={`${opt.label} 미확인 ${badge}건`}>
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="stack" style={{ paddingTop: '0.5rem', borderTop: '1px solid currentColor', opacity: 0.9 }}>
          <label className="row" style={{ alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(e) => setUnreadOnly(e.target.checked)}
            />
            <span>읽지 않은 알림만 보기</span>
          </label>
          <label className="row" style={{ alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeMuted}
              onChange={(e) => setIncludeMuted(e.target.checked)}
            />
            <span>
              음소거된 채널 포함
              {mutedUnreadCount > 0 ? ` (${mutedUnreadCount})` : ''}
            </span>
          </label>
        </div>

        <div className="stack" style={{ paddingTop: '0.5rem', borderTop: '1px solid currentColor', opacity: 0.9 }}>
          <strong style={{ fontSize: '0.9rem' }}>음소거된 채널</strong>
          {mutedChannels.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
              음소거된 채널이 없습니다.
            </p>
          ) : (
            <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {mutedChannels.map((ch) => (
                <li
                  key={ch.channel_id}
                  className="row"
                  style={{ justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}
                >
                  <a
                    href={`#서버/${ch.server_id}`}
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={`#${ch.channel_name} 서버로 이동`}
                  >
                    #{ch.channel_name}
                  </a>
                  <button
                    type="button"
                    disabled={busyKey === `mute:${ch.channel_id}`}
                    onClick={() => void handleToggleMuteChannel(ch.channel_id, false)}
                    aria-label={`${ch.channel_name} 채널 음소거 해제`}
                    title="음소거 해제"
                  >
                    <Volume2 size={14} aria-hidden="true" />
                    해제
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
      </ContextTray>

      <section className="panel stack" aria-busy={loading || refreshing}>
        <header
          className="row"
          style={{ justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}
        >
          <div className="stack" style={{ gap: '0.2rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.1rem' }}>
              {activeFilterLabel} 알림
              {unreadOnly ? ' (미확인)' : ''}
            </h2>
            <span className="muted" style={{ fontSize: '0.82rem' }}>
              {refreshing
                ? '동기화 중...'
                : syncedAt
                  ? `마지막 동기화 ${formatSyncTime(syncedAt)}`
                  : '실시간 동기화 대기 중'}
              <span className="notifications-unread-inline"> · 미확인 {unreadCount}건</span>
            </span>
            <label className="notifications-mobile-filter">
              <span className="sr-only">알림 유형 필터</span>
              <select
                aria-label="알림 유형 필터"
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value as FilterKind)}
              >
                {FILTER_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                    {counts[opt.key] > 0 ? ` (${counts[opt.key]})` : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
            <button
              type="button"
              disabled={loading || refreshing}
              aria-busy={refreshing}
              onClick={() => void loadNotifications({ silent: true })}
              aria-label="알림 새로고침"
            >
              <RefreshCw size={14} aria-hidden="true" className={refreshing ? 'is-spinning' : undefined} />
              {refreshing ? '동기화 중…' : '새로고침'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!canMarkAllRead || busyKey === 'read-all'}
              onClick={() => void handleMarkAllRead()}
            >
              <CheckCheck size={14} aria-hidden="true" />
              모두 읽음
            </button>
          </div>
        </header>

        {error && (
          <div
            role="alert"
            className="panel row"
            style={{ justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}
          >
            <span className="danger row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              <AlertCircle size={16} aria-hidden="true" />
              {error}
            </span>
            <button
              type="button"
              onClick={() => void loadNotifications()}
            >
              다시 시도
            </button>
          </div>
        )}

        {actionNotice && (
          <div className="panel" role="status" aria-live="polite">
            {actionNotice}
          </div>
        )}

        {loading ? (
          <div className="panel">
            <SkeletonList rows={5} label="알림을 불러오는 중…" />
          </div>
        ) : items.length === 0 ? (
          <div className="panel stack muted notifications-empty" role="status">
            <strong>
              {unreadOnly ? '읽지 않은 알림이 없습니다.' : '표시할 알림이 없습니다.'}
            </strong>
            <span style={{ fontSize: '0.88rem' }}>
              팀 @멘션, 내 메시지에 대한 답장, 할당된 작업, 받은 친구 요청이 여기에 모입니다.
            </span>
            {(kindFilter !== 'all' || unreadOnly || includeMuted) && (
              <button
                type="button"
                onClick={() => {
                  setKindFilter('all');
                  setUnreadOnly(false);
                  setIncludeMuted(false);
                }}
              >
                전체 알림 보기
              </button>
            )}
          </div>
        ) : (
          <div className="scroll stack syna-enter" role="feed" aria-label="알림 목록" tabIndex={-1}>
            <div className="notifications-feed-summary muted" aria-live="polite">
              최근 {items.length}건 표시 중
            </div>
            {items.map((item) => {
              const isBusyRead = busyKey === `read:${item.id}`;
              const isBusyMute =
                item.channel_id !== null && busyKey === `mute:${item.channel_id}`;
              const actorLabel = formatActor(item);
              const statusText =
                item.kind === 'task' ? taskStatusLabel(item.status) : null;

              return (
                <article
                  key={item.id}
                  className={`panel stack${item.is_read ? '' : ' selected'}`}
                  aria-label={`${kindLabel(item.kind)} 알림${item.is_read ? ' (읽음)' : ' (미확인)'}`}
                >
                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}
                  >
                    <div className="row" style={{ alignItems: 'center', gap: '0.45rem' }}>
                      <span className="row" style={{ alignItems: 'center', gap: '0.3rem', fontWeight: 600 }}>
                        <KindIcon kind={item.kind} />
                        {kindLabel(item.kind)}
                      </span>
                      {!item.is_read && <strong>· 새 알림</strong>}
                      {item.channel_name && (
                        <span className="muted">#{item.channel_name}</span>
                      )}
                      {statusText && (
                        <span className="muted">[{statusText}]</span>
                      )}
                      {item.muted && <span className="muted">(음소거됨)</span>}
                    </div>
                    <time
                      className="muted"
                      dateTime={item.occurred_at}
                      title={new Date(item.occurred_at).toLocaleString('ko-KR')}
                      style={{ fontSize: '0.82rem' }}
                    >
                      {formatRelativeTime(item.occurred_at)}
                    </time>
                  </div>

                  <div className="stack" style={{ gap: '0.25rem' }}>
                    {item.kind === 'mention' && (
                      <>
                        <div>
                          <strong>{actorLabel}</strong>님이 회원님을 멘션했습니다.
                        </div>
                        {item.body && <p style={{ margin: 0 }}>{item.body}</p>}
                      </>
                    )}

                    {item.kind === 'reply' && (
                      <>
                        <div>
                          <strong>{actorLabel}</strong>님이 회원님의 메시지에 답장했습니다.
                        </div>
                        {item.title && (
                          <div className="muted" style={{ fontSize: '0.85rem' }}>
                            원본: {item.title}
                          </div>
                        )}
                        {item.body && <p style={{ margin: 0 }}>{item.body}</p>}
                      </>
                    )}

                    {item.kind === 'task' && (
                      <>
                        <div>
                          <strong>{item.title ?? '할당된 작업'}</strong>
                        </div>
                        {item.body && item.body !== item.title && (
                          <p className="muted" style={{ margin: 0 }}>
                            {item.body}
                          </p>
                        )}
                      </>
                    )}

                    {item.kind === 'friend_request' && (
                      <div>
                        <strong>{actorLabel}</strong>님이 친구 요청을 보냈습니다.
                      </div>
                    )}

                    {item.kind === 'message' && (
                      <>
                        <div>
                          <strong>{actorLabel}</strong>님이{' '}
                          {item.title ?? '대화'}에 메시지를 보냈습니다.
                        </div>
                        {item.body && <p style={{ margin: 0 }}>{item.body}</p>}
                      </>
                    )}

                    {item.kind === 'group_invite' && (
                      <div>
                        <strong>{actorLabel}</strong>님이{' '}
                        <strong>{item.title || '그룹 대화'}</strong>에 초대했습니다.
                      </div>
                    )}

                    {item.kind === 'friend_accept' && (
                      <div>
                        <strong>{actorLabel}</strong>님이 친구 요청을 수락했습니다.
                      </div>
                    )}
                  </div>

                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}
                  >
                    <a
                      href={item.link}
                      className="row"
                      style={{ alignItems: 'center', gap: '0.3rem' }}
                      onClick={() => {
                        if (item.conversation_id) {
                          void markRoomRead({ conversation_id: item.conversation_id });
                        } else if (item.channel_id) {
                          void markRoomRead({ channel_id: item.channel_id });
                        } else if (!item.is_read) {
                          void handleToggleRead(item, true);
                        }
                      }}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      {item.kind === 'friend_request' ||
                      item.kind === 'message' ||
                      item.kind === 'group_invite' ||
                      item.kind === 'friend_accept'
                        ? '대화로 이동'
                        : '서버로 이동'}
                    </a>

                    <div className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
                      <button
                        type="button"
                        disabled={isBusyRead}
                        data-notification-toggle={item.id}
                        onClick={() => void handleToggleRead(item, !item.is_read)}
                      >
                        {item.is_read ? (
                          <>
                            <RotateCcw size={14} aria-hidden="true" />
                            읽지 않음
                          </>
                        ) : (
                          <>
                            <Check size={14} aria-hidden="true" />
                            읽음 표시
                          </>
                        )}
                      </button>

                      {item.channel_id && (
                        <button
                          type="button"
                          disabled={isBusyMute}
                          onClick={() =>
                            void handleToggleMuteChannel(item.channel_id!, !item.muted)
                          }
                        >
                          {item.muted ? (
                            <>
                              <Volume2 size={14} aria-hidden="true" />
                              음소거 해제
                            </>
                          ) : (
                            <>
                              <VolumeX size={14} aria-hidden="true" />
                              채널 음소거
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
            <div className="notifications-feed-footer muted">
              {items.length >= visibleLimit && visibleLimit < 200 ? (
                <button
                  type="button"
                  disabled={loading || refreshing}
                  onClick={() => setVisibleLimit((n) => Math.min(200, n + 60))}
                >
                  이전 알림 더 보기
                </button>
              ) : (
                <span>
                  {visibleLimit >= 200 && items.length >= 200
                    ? '최근 200건까지 표시합니다.'
                    : '모든 알림을 표시했습니다.'}
                </span>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
