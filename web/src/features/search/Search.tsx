import { ContextTray } from '../../app/InspectorContext';
import { SkeletonList } from '../../app/Skeleton';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import {
  Bookmark,
  BookmarkCheck,
  CheckSquare,
  ExternalLink,
  FileText,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Scale,
  Search as SearchIcon,
  X,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';

type ViewTab = 'search' | 'bookmarks';
type KindFilter = 'all' | 'message' | 'task' | 'decision' | 'note';
type TaskStatus = '' | 'todo' | 'doing' | 'done';

interface ScopeChannel {
  id: string;
  name: string;
  project_id: string | null;
  project_name: string | null;
  archived: boolean;
}

interface ScopeServer {
  id: string;
  name: string;
  channels: ScopeChannel[];
}

interface ScopesResponse {
  servers: ScopeServer[];
}

interface SearchHit {
  kind: 'message' | 'task' | 'note';
  target_id: string;
  server_id: string | null;
  server_name: string | null;
  channel_id: string | null;
  channel_name: string | null;
  project_id: string | null;
  project_name: string | null;
  message_id: string | null;
  task_id: string | null;
  title: string | null;
  snippet: string;
  message_seq: number | null;
  status: 'todo' | 'doing' | 'done' | null;
  decision: boolean | null;
  due: string | null;
  actor_id: string | null;
  actor_username: string | null;
  actor_display_name: string | null;
  assignee_id: string | null;
  assignee_username: string | null;
  assignee_display_name: string | null;
  bookmarked: boolean;
  bookmark_id: string | null;
  bookmarked_at?: string;
  created_at: string;
  href: string;
}

interface ListResponse {
  items: SearchHit[];
  has_more: boolean;
}

interface CreateBookmarkResponse {
  id: string;
  kind: 'message' | 'task';
  target_id: string;
  server_id: string;
  channel_id: string;
  created: boolean;
}

const PAGE_SIZE = 20;

const STATUS_LABELS: Record<'todo' | 'doing' | 'done', string> = {
  todo: '할 일',
  doing: '진행 중',
  done: '완료',
};

const KIND_OPTIONS: Array<{ value: KindFilter; label: string }> = [
  { value: 'all', label: '전체' },
  { value: 'message', label: '메시지' },
  { value: 'task', label: '작업' },
  { value: 'decision', label: '결정' },
  { value: 'note', label: '문서' },
];

const STATUS_OPTIONS: Array<{ value: TaskStatus; label: string }> = [
  { value: '', label: '모든 상태' },
  { value: 'todo', label: '할 일' },
  { value: 'doing', label: '진행 중' },
  { value: 'done', label: '완료' },
];

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function itemKey(item: Pick<SearchHit, 'kind' | 'target_id'>): string {
  return `${item.kind}:${item.target_id}`;
}

export default function Search({ me }: { me: Me }) {
  const [tab, setTab] = useState<ViewTab>('search');
  const [scopes, setScopes] = useState<ScopeServer[]>([]);
  const [scopesLoading, setScopesLoading] = useState<boolean>(true);

  const [queryInput, setQueryInput] = useState<string>('');
  const [appliedQuery, setAppliedQuery] = useState<string>('');
  const [serverId, setServerId] = useState<string>('');
  const [channelId, setChannelId] = useState<string>('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [status, setStatus] = useState<TaskStatus>('');

  const [items, setItems] = useState<SearchHit[]>([]);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [offset, setOffset] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const reqSeqRef = useRef<number>(0);

  const availableChannels = useMemo(() => {
    if (!serverId) {
      return scopes.flatMap((srv) =>
        srv.channels.map((ch) => ({
          ...ch,
          label: `${srv.name} / #${ch.name}`,
        })),
      );
    }
    const found = scopes.find((s) => s.id === serverId);
    if (!found) return [];
    return found.channels.map((ch) => ({
      ...ch,
      label: ch.project_name ? `#${ch.name} (${ch.project_name})` : `#${ch.name}`,
    }));
  }, [scopes, serverId]);

  const loadScopes = useCallback(async () => {
    setScopesLoading(true);
    try {
      const data = await api<ScopesResponse>('/search/scopes');
      setScopes(data.servers ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '서버 목록을 불러오지 못했습니다.');
    } finally {
      setScopesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadScopes();
  }, [loadScopes]);

  useEffect(() => {
    if (!channelId) return;
    const exists = availableChannels.some((ch) => ch.id === channelId);
    if (!exists) {
      setChannelId('');
    }
  }, [availableChannels, channelId]);

  const fetchList = useCallback(
    async (nextOffset: number, append: boolean) => {
      const seq = ++reqSeqRef.current;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError('');

      try {
        const params = new URLSearchParams();
        if (appliedQuery.trim()) params.set('q', appliedQuery.trim());
        if (serverId) params.set('server_id', serverId);
        if (kind !== 'all') params.set('kind', kind);
        params.set('limit', String(PAGE_SIZE));
        params.set('offset', String(nextOffset));

        let path = '/bookmarks';
        if (tab === 'search') {
          path = '/search';
          if (channelId) params.set('channel_id', channelId);
          if (kind !== 'message' && status) params.set('status', status);
        }

        const res = await api<ListResponse>(`${path}?${params.toString()}`);
        if (seq !== reqSeqRef.current) return;

        const nextItems = res.items ?? [];
        setItems((prev) => (append ? [...prev, ...nextItems] : nextItems));
        setHasMore(Boolean(res.has_more));
        setOffset(nextOffset + nextItems.length);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : '목록을 불러오는 중 오류가 발생했습니다.');
        if (!append) {
          setItems([]);
          setHasMore(false);
          setOffset(0);
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [appliedQuery, channelId, kind, serverId, status, tab],
  );

  useEffect(() => {
    void fetchList(0, false);
  }, [fetchList]);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const next = queryInput.trim();
    if (next === appliedQuery) {
      void fetchList(0, false);
    } else {
      setAppliedQuery(next);
    }
  };

  const handleReset = () => {
    setQueryInput('');
    setAppliedQuery('');
    setServerId('');
    setChannelId('');
    setKind('all');
    setStatus('');
    setError('');
  };

  const handleTabChange = (nextTab: ViewTab) => {
    if (nextTab === tab) return;
    setTab(nextTab);
    setChannelId('');
    setStatus('');
    setError('');
    if (nextTab === 'bookmarks' && kind === 'note') {
      setKind('all');
    }
  };

  const handleViewTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys: ViewTab[] = ['search', 'bookmarks'];
    const current = keys.indexOf(tab);
    let next = current;
    if (e.key === 'ArrowRight') next = (current + 1) % keys.length;
    else if (e.key === 'ArrowLeft') next = (current - 1 + keys.length) % keys.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = keys.length - 1;
    else return;
    e.preventDefault();
    handleTabChange(keys[next]);
    document.getElementById(`search-view-tab-${keys[next]}`)?.focus();
  };

  const handleKindChange = (nextKind: KindFilter) => {
    setKind(nextKind);
    if (nextKind === 'message') {
      setStatus('');
    }
    if (nextKind === 'note') {
      setServerId('');
      setChannelId('');
      setStatus('');
    }
  };

  const handleToggleBookmark = async (item: SearchHit) => {
    const key = itemKey(item);
    if (busyKey === key) return;
    const focusTarget = document.activeElement as HTMLElement | null;
    setBusyKey(key);
    setError('');

    try {
      if (item.bookmarked && item.bookmark_id) {
        await api(`/bookmarks/${item.bookmark_id}`, 'DELETE');
        if (tab === 'bookmarks') {
          setItems((prev) => prev.filter((row) => row.bookmark_id !== item.bookmark_id));
        } else {
          setItems((prev) =>
            prev.map((row) =>
              itemKey(row) === key ? { ...row, bookmarked: false, bookmark_id: null } : row,
            ),
          );
        }
      } else {
        const res = await api<CreateBookmarkResponse>('/bookmarks', 'POST', {
          kind: item.kind,
          target_id: item.target_id,
        });
        setItems((prev) =>
          prev.map((row) =>
            itemKey(row) === key ? { ...row, bookmarked: true, bookmark_id: res.id } : row,
          ),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '북마크를 변경하지 못했습니다.');
    } finally {
      // disabled 버튼은 포커스를 받지 못하므로 재렌더를 끝낸 뒤 되돌린다.
      flushSync(() => setBusyKey(null));
      if (focusTarget?.isConnected) focusTarget.focus();
    }
  };

  return (
    <div className="stack" aria-label="통합 검색 및 북마크">
      <a className="skip-content" href="#search-results">
        검색 결과로 건너뛰기
      </a>
      <ContextTray inlineWhenNoTray>
      <aside className="stack scroll" aria-label="검색 필터">
        <div className="panel stack">
          <div className="stack">
            <h2 style={{ margin: 0 }}>통합 검색</h2>
            <p className="muted" style={{ margin: 0 }}>
              {me.display_name} (@{me.username})
            </p>
          </div>

          <div className="row" role="tablist" aria-label="보기 전환" onKeyDown={handleViewTabKeyDown}>
            <button
              id="search-view-tab-search"
              type="button"
              role="tab"
              aria-selected={tab === 'search'}
              tabIndex={tab === 'search' ? 0 : -1}
              className={tab === 'search' ? 'primary selected' : ''}
              onClick={() => handleTabChange('search')}
            >
              <SearchIcon size={15} aria-hidden="true" /> 검색
            </button>
            <button
              id="search-view-tab-bookmarks"
              type="button"
              role="tab"
              aria-selected={tab === 'bookmarks'}
              tabIndex={tab === 'bookmarks' ? 0 : -1}
              className={tab === 'bookmarks' ? 'primary selected' : ''}
              onClick={() => handleTabChange('bookmarks')}
            >
              <Bookmark size={15} aria-hidden="true" /> 북마크
            </button>
          </div>
        </div>

        <div className="panel stack">
          <div className="stack">
            <label htmlFor="search-server-select">서버 범위</label>
            <select
              id="search-server-select"
              name="server_id"
              value={serverId}
              disabled={scopesLoading}
              onChange={(e) => {
                setServerId(e.target.value);
                setChannelId('');
              }}
            >
              <option value="">전체 서버</option>
              {scopes.map((srv) => (
                <option key={srv.id} value={srv.id}>
                  {srv.name}
                </option>
              ))}
            </select>
          </div>

          {tab === 'search' && (
            <div className="stack">
              <label htmlFor="search-channel-select">채널 범위</label>
              <select
                id="search-channel-select"
                name="channel_id"
                value={channelId}
                disabled={scopesLoading || availableChannels.length === 0}
                onChange={(e) => setChannelId(e.target.value)}
              >
                <option value="">전체 채널</option>
                {availableChannels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="stack">
            <span>유형</span>
            <div className="row" role="group" aria-label="유형 필터">
              {KIND_OPTIONS.filter((opt) => tab === 'search' || opt.value !== 'note').map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={kind === opt.value}
                  className={kind === opt.value ? 'selected' : ''}
                  onClick={() => handleKindChange(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {tab === 'search' && kind !== 'message' && kind !== 'note' && (
            <div className="stack">
              <label htmlFor="search-status-select">작업 상태</label>
              <select
                id="search-status-select"
                name="status"
                value={status}
                onChange={(e) => setStatus(e.target.value as TaskStatus)}
              >
                {STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value || 'all'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="row">
            <button type="button" onClick={handleReset}>
              <RotateCcw size={14} aria-hidden="true" /> 필터 초기화
            </button>
            <button
              type="button"
              onClick={() => {
                void loadScopes();
                void fetchList(0, false);
              }}
              disabled={scopesLoading || loading}
            >
              <RefreshCw size={14} aria-hidden="true" /> 새로고침
            </button>
          </div>
        </div>
      </aside>
      </ContextTray>

      <section id="search-results" tabIndex={-1} className="stack scroll" aria-label="검색 결과 영역">
        <form className="panel row" role="search" onSubmit={handleSubmit}>
          <input
            type="search"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            placeholder={
              tab === 'search'
                ? '메시지 내용이나 작업·결정 제목을 입력하세요'
                : '저장한 북마크에서 검색하세요'
            }
            aria-label="검색어 입력"
            id="search-query-input"
            name="q"
            maxLength={200}
            style={{ flex: '1 1 240px' }}
          />
          {queryInput && (
            <button
              type="button"
              aria-label="검색어 지우기"
              onClick={() => {
                setQueryInput('');
                setAppliedQuery('');
              }}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
          <button type="submit" className="primary" disabled={loading}>
            <SearchIcon size={15} aria-hidden="true" /> 검색
          </button>
        </form>

        {error && (
          <div className="panel row" role="alert" style={{ justifyContent: 'space-between' }}>
            <span className="danger">{error}</span>
            <button type="button" onClick={() => setError('')} aria-label="오류 닫기">
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {loading ? (
          <div className="panel">
            <SkeletonList
              rows={4}
              label={tab === 'search' ? '검색 결과를 불러오는 중…' : '북마크를 불러오는 중…'}
            />
          </div>
        ) : items.length === 0 ? (
          <div className="panel stack" role="status" aria-live="polite">
            <p className="muted" style={{ margin: 0 }}>
              {tab === 'search'
                ? '조건에 맞는 메시지·작업·결정·문서가 없습니다.'
                : '표시할 북마크가 없습니다. 검색 결과에서 항목을 북마크해 보세요.'}
            </p>
          </div>
        ) : (
          <div key={tab} className="stack syna-enter" aria-live="polite">
            <div className="row" role="status" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="muted">
                {tab === 'search'
                  ? `검색 결과 ${items.length}건${appliedQuery ? ` · “${appliedQuery}”` : ''}`
                  : `저장한 북마크 ${items.length}건`}
              </span>
              {tab === 'search' && (
                <span className="muted">
                  {kind === 'all' ? '모든 유형' : `유형: ${KIND_OPTIONS.find((opt) => opt.value === kind)?.label ?? kind}`}
                  {serverId ? ` · ${scopes.find((srv) => srv.id === serverId)?.name ?? '선택 서버'}` : ' · 전체 서버'}
                </span>
              )}
            </div>
            {items.map((item) => {
              const key = itemKey(item);
              const isDecision = item.kind === 'task' && item.decision === true;
              const isNote = item.kind === 'note';
              const isBusy = busyKey === key;
              const actorName = item.actor_display_name || item.actor_username || '알 수 없음';
              const assigneeName = item.assignee_display_name || item.assignee_username;
              const itemHref = isNote
                ? `#문서/${item.target_id}`
                : `#서버/${item.server_id}/${item.channel_id}`;

              return (
                <article key={key} className="panel stack">
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div className="row" style={{ alignItems: 'center' }}>
                      <span className="selected" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 8px', borderRadius: '6px' }}>
                        {item.kind === 'message' ? (
                          <>
                            <MessageSquare size={13} aria-hidden="true" /> 메시지
                          </>
                        ) : isNote ? (
                          <>
                            <FileText size={13} aria-hidden="true" /> 문서
                          </>
                        ) : isDecision ? (
                          <>
                            <Scale size={13} aria-hidden="true" /> 결정
                          </>
                        ) : (
                          <>
                            <CheckSquare size={13} aria-hidden="true" /> 작업
                          </>
                        )}
                      </span>
                      {item.kind === 'task' && item.status && (
                        <span className="muted">[{STATUS_LABELS[item.status]}]</span>
                      )}
                      <span className="muted">
                        {isNote
                          ? '개인 문서'
                          : `${item.server_name ?? ''} / #${item.channel_name ?? ''}`}
                        {item.project_name ? ` · ${item.project_name}` : ''}
                      </span>
                    </div>

                    {!isNote && (
                      <button
                        type="button"
                        aria-pressed={item.bookmarked}
                        aria-label={item.bookmarked ? '북마크 해제' : '북마크 추가'}
                        className={item.bookmarked ? 'selected' : ''}
                        disabled={isBusy}
                        onClick={() => void handleToggleBookmark(item)}
                      >
                        {item.bookmarked ? (
                          <>
                            <BookmarkCheck size={14} aria-hidden="true" /> 북마크됨
                          </>
                        ) : (
                          <>
                            <Bookmark size={14} aria-hidden="true" /> 북마크
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  {isNote ? (
                    <div className="stack">
                      <h3 style={{ margin: 0 }}>{item.title}</h3>
                      {item.snippet && (
                        <p className="muted" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                          {item.snippet}
                        </p>
                      )}
                    </div>
                  ) : item.kind === 'task' ? (
                    <div className="stack">
                      <h3 style={{ margin: 0 }}>{item.title}</h3>
                      {item.snippet && (
                        <p className="muted" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                          {item.snippet}
                        </p>
                      )}
                      <div className="row muted">
                        {assigneeName && <span>담당: {assigneeName}</span>}
                        {item.due && <span>마감일: {item.due}</span>}
                      </div>
                    </div>
                  ) : (
                    <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{item.snippet}</p>
                  )}

                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="muted">
                      작성자: {actorName} · {formatDateTime(item.created_at)}
                      {item.message_seq !== null ? ` · #${item.message_seq}` : ''}
                    </span>
                    <a href={itemHref} className="row" style={{ alignItems: 'center', gap: '4px' }}>
                      {isNote ? '문서 열기' : '채널로 이동'}{' '}
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  </div>
                </article>
              );
            })}

            {hasMore && (
              <div className="row" style={{ justifyContent: 'center' }}>
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void fetchList(offset, true)}
                >
                  {loadingMore ? '불러오는 중...' : '더 보기'}
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
