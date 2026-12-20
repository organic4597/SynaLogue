import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  History,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';

interface ThreadMessage {
  id: string;
  server_id: string;
  channel_id: string;
  author_id: string;
  author_username: string;
  author_display_name: string;
  body: string;
  reply_to: string | null;
  seq: number;
  created_at: string;
  edited_at: string | null;
  edit_count: number;
  deleted: boolean;
  deleted_at: string | null;
  deleted_by: string | null;
}

interface ThreadPermissions {
  archived: boolean;
  is_owner: boolean;
  can_edit: boolean;
  can_delete: boolean;
  can_react: boolean;
  can_pin: boolean;
  can_manage_topic: boolean;
}

interface ThreadEdit {
  id: string;
  editor_id: string;
  editor_display_name: string;
  previous_body: string;
  edited_at: string;
}

interface ThreadReactionUser {
  user_id: string;
  username: string;
  display_name: string;
}

interface ThreadReaction {
  emoji: string;
  count: number;
  reacted: boolean;
  users: ThreadReactionUser[];
}

interface ThreadPin {
  message_id: string;
  pinned_by: string;
  pinned_by_name: string;
  pinned_at: string;
}

interface ThreadTopic {
  status: 'open' | 'resolved';
  resolution_note: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolved_at: string | null;
  reopened_by: string | null;
  reopened_by_name: string | null;
  reopened_at: string | null;
  updated_at: string | null;
}

interface ThreadReply {
  id: string;
  author_id: string;
  author_username: string;
  author_display_name: string;
  body: string;
  seq: number;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
}

interface ThreadData {
  message: ThreadMessage;
  permissions: ThreadPermissions;
  edits: ThreadEdit[];
  reactions: ThreadReaction[];
  pin: ThreadPin | null;
  topic: ThreadTopic;
  replies: ThreadReply[];
  task_count: number;
}

interface ThreadsProps {
  me: Me;
  sid: string;
  cid: string;
  message: {
    id: string;
    body: string;
    author_id: string;
  };
  refresh: () => void;
}

const QUICK_EMOJIS = ['👍', '❤️', '🎉', '👀', '🚀', '✅'] as const;

function formatTime(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ko-KR', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '요청을 처리하지 못했습니다.';
}

export default function Threads({ me, sid, cid, message, refresh }: ThreadsProps) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [thread, setThread] = useState<ThreadData | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [customEmoji, setCustomEmoji] = useState('');
  const [resolving, setResolving] = useState(false);
  const [resolutionNote, setResolutionNote] = useState('');
  const [showHistory, setShowHistory] = useState(false);

  const reqSeqRef = useRef(0);
  const basePath = `/servers/${sid}/channels/${cid}/messages/${message.id}`;

  useEffect(() => {
    reqSeqRef.current += 1;
    setExpanded(false);
    setThread(null);
    setLoading(false);
    setBusy(false);
    setError(null);
    setEditing(false);
    setConfirmDelete(false);
    setShowEmojiPicker(false);
    setResolving(false);
    setShowHistory(false);
  }, [sid, cid, message.id]);

  const fetchThread = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api<ThreadData>(`${basePath}/thread`, 'GET');
      if (reqSeqRef.current !== seq) return;
      setThread(data);
    } catch (err: unknown) {
      if (reqSeqRef.current !== seq) return;
      setError(getErrorMessage(err));
    } finally {
      if (reqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [basePath]);

  const handleToggleExpand = () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    void fetchThread();
  };

  const runAction = async (
    task: () => Promise<ThreadData>,
    shouldRefreshParent = false,
  ): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const updated = await task();
      setThread(updated);
      if (shouldRefreshParent) {
        refresh();
      }
      return true;
    } catch (err: unknown) {
      setError(getErrorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleStartEdit = () => {
    setDraftBody(thread?.message.body ?? message.body);
    setEditing(true);
    setConfirmDelete(false);
    setError(null);
  };

  const handleSaveEdit = async () => {
    const ok = await runAction(
      () => api<ThreadData>(basePath, 'PATCH', { body: draftBody }),
      true,
    );
    if (ok) {
      setEditing(false);
    }
  };

  const handleConfirmDelete = async () => {
    const ok = await runAction(() => api<ThreadData>(basePath, 'DELETE'), true);
    if (ok) {
      setConfirmDelete(false);
      setEditing(false);
      setResolving(false);
      setShowEmojiPicker(false);
    }
  };

  const handleToggleReaction = async (emoji: string, alreadyReacted: boolean) => {
    await runAction(() =>
      alreadyReacted
        ? api<ThreadData>(`${basePath}/reactions?emoji=${encodeURIComponent(emoji)}`, 'DELETE')
        : api<ThreadData>(`${basePath}/reactions`, 'POST', { emoji }),
    );
  };

  const handleAddCustomEmoji = async () => {
    const trimmed = customEmoji.trim();
    if (!trimmed) return;
    const ok = await runAction(() =>
      api<ThreadData>(`${basePath}/reactions`, 'POST', { emoji: trimmed }),
    );
    if (ok) {
      setCustomEmoji('');
      setShowEmojiPicker(false);
    }
  };

  const handleTogglePin = async () => {
    const isPinned = Boolean(thread?.pin);
    await runAction(() => api<ThreadData>(`${basePath}/pin`, isPinned ? 'DELETE' : 'PUT'));
  };

  const handleResolveTopic = async () => {
    const ok = await runAction(() =>
      api<ThreadData>(`${basePath}/topic/resolve`, 'POST', {
        note: resolutionNote.trim() || null,
      }),
    );
    if (ok) {
      setResolutionNote('');
      setResolving(false);
    }
  };

  const handleReopenTopic = async () => {
    await runAction(() => api<ThreadData>(`${basePath}/topic/reopen`, 'POST'));
  };

  const perms = thread?.permissions;
  const msg = thread?.message;
  const isAuthor = me.id === message.author_id;

  return (
    <div className="stack" style={{ marginTop: 6 }}>
      <div className="row" style={{ alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          onClick={handleToggleExpand}
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={expanded ? '스레드 및 메시지 작업 접기' : '스레드 및 메시지 작업 열기'}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <MessageSquare size={14} />
          <span>{expanded ? '스레드 접기' : '스레드·작업'}</span>
        </button>
        {thread?.pin && (
          <span className="muted" style={{ fontSize: 12 }}>
            <Pin size={12} /> 고정됨
          </span>
        )}
        {thread?.topic.status === 'resolved' && (
          <span className="muted" style={{ fontSize: 12 }}>
            <CheckCircle2 size={12} /> 해결됨
          </span>
        )}
        {thread && thread.replies.length > 0 && (
          <span className="muted" style={{ fontSize: 12 }}>
            답글 {thread.replies.length}개
          </span>
        )}
      </div>

      {expanded && (
        <div id={panelId} className="panel stack" aria-live="polite">
          {loading && !thread && (
            <div className="muted" role="status">
              스레드 정보를 불러오는 중...
            </div>
          )}

          {error && (
            <div className="row danger" role="alert" style={{ alignItems: 'center', gap: 8 }}>
              <span>{error}</span>
              <button type="button" onClick={() => void fetchThread()} disabled={loading || busy}>
                다시 시도
              </button>
            </div>
          )}

          {thread && msg && perms && (
            <>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                  <span
                    className={thread.topic.status === 'resolved' ? 'selected' : 'muted'}
                    style={{ fontSize: 12, padding: '2px 8px', borderRadius: 999 }}
                  >
                    {thread.topic.status === 'resolved' ? (
                      <>
                        <CheckCircle2 size={12} /> 토픽 해결됨
                      </>
                    ) : (
                      <>
                        <CircleDot size={12} /> 토픽 진행 중
                      </>
                    )}
                  </span>
                  {thread.pin && (
                    <span className="muted" style={{ fontSize: 12 }}>
                      고정: {thread.pin.pinned_by_name} ({formatTime(thread.pin.pinned_at)})
                    </span>
                  )}
                  {!msg.deleted && msg.edit_count > 0 && (
                    <span className="muted" style={{ fontSize: 12 }}>
                      수정됨 ({msg.edit_count}회 · {formatTime(msg.edited_at)})
                    </span>
                  )}
                  {msg.deleted && (
                    <span className="danger" style={{ fontSize: 12 }}>
                      삭제된 메시지 ({formatTime(msg.deleted_at)})
                    </span>
                  )}
                  {thread.task_count > 0 && (
                    <span className="muted" style={{ fontSize: 12 }}>
                      연결된 작업 {thread.task_count}건
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void fetchThread()}
                  disabled={loading || busy}
                  aria-label="스레드 새로고침"
                >
                  <RefreshCw size={13} />
                  <span>새로고침</span>
                </button>
              </div>

              {perms.archived && (
                <div className="muted" role="status" style={{ fontSize: 12 }}>
                  보관된 프로젝트입니다. 수정, 삭제, 반응, 고정 및 토픽 상태 변경이 제한됩니다.
                </div>
              )}

              {thread.topic.status === 'resolved' && (
                <div className="panel stack" style={{ padding: 8 }}>
                  <div className="muted" style={{ fontSize: 12 }}>
                    해결자: {thread.topic.resolved_by_name ?? '알 수 없음'} ·{' '}
                    {formatTime(thread.topic.resolved_at)}
                  </div>
                  {thread.topic.resolution_note && (
                    <div style={{ fontSize: 13 }}>메모: {thread.topic.resolution_note}</div>
                  )}
                </div>
              )}

              <div className="row" style={{ alignItems: 'center', gap: 6 }}>
                {thread.reactions.map((r) => (
                  <button
                    key={r.emoji}
                    type="button"
                    className={r.reacted ? 'selected' : undefined}
                    disabled={busy || perms.archived || (!r.reacted && !perms.can_react)}
                    onClick={() => void handleToggleReaction(r.emoji, r.reacted)}
                    title={r.users.map((u) => u.display_name).join(', ')}
                    aria-pressed={r.reacted}
                    aria-label={`${r.emoji} 반응 ${r.count}명`}
                  >
                    <span>{r.emoji}</span>
                    <span>{r.count}</span>
                  </button>
                ))}
                {perms.can_react && (
                  <button
                    type="button"
                    onClick={() => setShowEmojiPicker((v) => !v)}
                    disabled={busy}
                    aria-expanded={showEmojiPicker}
                    aria-label="이모지 반응 추가"
                  >
                    <SmilePlus size={14} />
                    <span>반응</span>
                  </button>
                )}
              </div>

              {showEmojiPicker && perms.can_react && (
                <div className="row" style={{ alignItems: 'center', gap: 6 }}>
                  {QUICK_EMOJIS.map((emoji) => {
                    const existing = thread.reactions.find((r) => r.emoji === emoji);
                    return (
                      <button
                        key={emoji}
                        type="button"
                        className={existing?.reacted ? 'selected' : undefined}
                        disabled={busy}
                        onClick={() => void handleToggleReaction(emoji, Boolean(existing?.reacted))}
                        aria-label={`${emoji} 반응 토글`}
                      >
                        {emoji}
                      </button>
                    );
                  })}
                  <input
                    type="text"
                    value={customEmoji}
                    onChange={(e) => setCustomEmoji(e.target.value)}
                    placeholder="직접 입력"
                    maxLength={32}
                    aria-label="직접 이모지 입력"
                    style={{ width: 96 }}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="primary"
                    onClick={() => void handleAddCustomEmoji()}
                    disabled={busy || !customEmoji.trim()}
                  >
                    추가
                  </button>
                </div>
              )}

              <div className="row" style={{ gap: 6 }}>
                {perms.can_edit && !editing && (
                  <button type="button" onClick={handleStartEdit} disabled={busy}>
                    <Pencil size={13} />
                    <span>수정</span>
                  </button>
                )}
                {perms.can_pin && (
                  <button
                    type="button"
                    onClick={() => void handleTogglePin()}
                    disabled={busy}
                    className={thread.pin ? 'selected' : undefined}
                  >
                    {thread.pin ? <PinOff size={13} /> : <Pin size={13} />}
                    <span>{thread.pin ? '고정 해제' : '고정'}</span>
                  </button>
                )}
                {perms.can_manage_topic && thread.topic.status === 'open' && !resolving && (
                  <button type="button" onClick={() => setResolving(true)} disabled={busy}>
                    <CheckCircle2 size={13} />
                    <span>토픽 해결</span>
                  </button>
                )}
                {perms.can_manage_topic && thread.topic.status === 'resolved' && (
                  <button type="button" onClick={() => void handleReopenTopic()} disabled={busy}>
                    <RotateCcw size={13} />
                    <span>토픽 다시 열기</span>
                  </button>
                )}
                {!msg.deleted && thread.edits.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowHistory((v) => !v)}
                    aria-expanded={showHistory}
                  >
                    <History size={13} />
                    <span>수정 이력 ({thread.edits.length})</span>
                  </button>
                )}
                {perms.can_delete && !confirmDelete && (
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      setConfirmDelete(true);
                      setEditing(false);
                    }}
                    disabled={busy}
                  >
                    <Trash2 size={13} />
                    <span>{isAuthor ? '삭제' : '관리자 삭제'}</span>
                  </button>
                )}
              </div>

              {editing && perms.can_edit && (
                <div className="stack">
                  <textarea
                    value={draftBody}
                    onChange={(e) => setDraftBody(e.target.value)}
                    rows={3}
                    maxLength={10000}
                    aria-label="수정할 메시지 내용"
                    disabled={busy}
                  />
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void handleSaveEdit()}
                      disabled={busy || !draftBody.trim() || draftBody === msg.body}
                    >
                      저장
                    </button>
                    <button type="button" onClick={() => setEditing(false)} disabled={busy}>
                      취소
                    </button>
                  </div>
                </div>
              )}

              {confirmDelete && perms.can_delete && (
                <div className="panel stack" role="alert">
                  <div style={{ fontSize: 13 }}>
                    이 메시지를 삭제할까요? 연결된 답글과 작업 참조는 유지되며 본문만 삭제 표시됩니다.
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="danger"
                      onClick={() => void handleConfirmDelete()}
                      disabled={busy}
                    >
                      삭제 확인
                    </button>
                    <button type="button" onClick={() => setConfirmDelete(false)} disabled={busy}>
                      취소
                    </button>
                  </div>
                </div>
              )}

              {resolving && perms.can_manage_topic && (
                <div className="stack">
                  <input
                    type="text"
                    value={resolutionNote}
                    onChange={(e) => setResolutionNote(e.target.value)}
                    placeholder="해결 메모 (선택, 최대 500자)"
                    maxLength={500}
                    aria-label="토픽 해결 메모"
                    disabled={busy}
                  />
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void handleResolveTopic()}
                      disabled={busy}
                    >
                      해결 완료
                    </button>
                    <button type="button" onClick={() => setResolving(false)} disabled={busy}>
                      취소
                    </button>
                  </div>
                </div>
              )}

              {showHistory && !msg.deleted && thread.edits.length > 0 && (
                <div className="stack">
                  <div className="muted" style={{ fontSize: 12 }}>
                    이전 수정 이력
                  </div>
                  {thread.edits.map((item) => (
                    <div key={item.id} className="panel stack" style={{ padding: 8 }}>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {item.editor_display_name} · {formatTime(item.edited_at)}
                      </div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{item.previous_body}</div>
                    </div>
                  ))}
                </div>
              )}

              {thread.replies.length > 0 && (
                <div className="stack">
                  <div className="muted" style={{ fontSize: 12 }}>
                    연결된 답글 ({thread.replies.length})
                  </div>
                  <div className="stack scroll" style={{ maxHeight: 220 }}>
                    {thread.replies.map((reply) => (
                      <div key={reply.id} className="panel stack" style={{ padding: 8 }}>
                        <div className="row" style={{ justifyContent: 'space-between', fontSize: 11 }}>
                          <strong>{reply.author_display_name}</strong>
                          <span className="muted">
                            {formatTime(reply.created_at)}
                            {reply.edited_at && !reply.deleted ? ' · 수정됨' : ''}
                          </span>
                        </div>
                        <div
                          className={reply.deleted ? 'muted' : undefined}
                          style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}
                        >
                          {reply.body}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
