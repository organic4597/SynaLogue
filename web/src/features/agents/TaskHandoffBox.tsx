import { useState, type FormEvent } from 'react';
import { Bot, Send, X } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { api } from '../../lib/api';
import type { ServerAgent } from './ServerAgentsPanel';
import './agents.css';

export interface HandoffItem {
  id: string;
  task_id: string;
  target_agent_id: string;
  target_agent_name?: string;
  target_agent_slug?: string;
  status: 'pending' | 'accepted' | 'completed' | 'rejected' | 'cancelled' | 'expired';
  instructions: string;
  progress_note: string | null;
  result_summary: string | null;
  created_at: string;
}

const STATUS_META: Record<
  HandoffItem['status'],
  { label: string; variant: 'neutral' | 'info' | 'success' | 'warning' | 'error' }
> = {
  pending: { label: '대기 중', variant: 'warning' },
  accepted: { label: '진행 중', variant: 'info' },
  completed: { label: '완료', variant: 'success' },
  rejected: { label: '반려됨', variant: 'error' },
  cancelled: { label: '취소됨', variant: 'neutral' },
  expired: { label: '만료됨', variant: 'error' },
};

export function TaskHandoffBox({
  serverId,
  taskId,
  channelId,
  disabled,
  agents,
  handoffs,
  onChanged,
}: {
  serverId: string;
  taskId: string;
  channelId: string;
  disabled: boolean;
  agents: ServerAgent[];
  handoffs: HandoffItem[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [targetId, setTargetId] = useState(agents[0]?.id ?? '');
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    const chosen = targetId || agents[0]?.id;
    if (!chosen || !instructions.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await api(`/servers/${serverId}/tasks/${taskId}/handoffs`, 'POST', {
        target_agent_id: chosen,
        instructions: instructions.trim(),
        context_refs: [{ type: 'channel', path: `#서버/${serverId}/${channelId}` }],
      });
      setInstructions('');
      setOpen(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '인계 생성에 실패했습니다.');
    } finally {
      setBusy(false);
    }
  }

  async function cancel(hid: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api(`/servers/${serverId}/handoffs/${hid}`, 'PATCH', { action: 'cancel' });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '인계 취소에 실패했습니다.');
    } finally {
      setBusy(false);
    }
  }

  if (agents.length === 0 && handoffs.length === 0) {
    return null;
  }

  return (
    <div className="stack handoff-list">
      {handoffs.map((h) => {
        const meta = STATUS_META[h.status] ?? STATUS_META.pending;
        const canCancel = !disabled && (h.status === 'pending' || h.status === 'accepted');
        return (
          <div key={h.id} className="handoff-row">
            <div className="stack" style={{ gap: 2, minWidth: 0, flex: '1 1 200px' }}>
              <div className="row" style={{ gap: 6 }}>
                <Bot size={13} aria-hidden="true" />
                <strong>
                  {h.target_agent_name ?? '에이전트'}
                  {h.target_agent_slug ? ` (@${h.target_agent_slug})` : ''}
                </strong>
                <Badge variant={meta.variant} label={meta.label} />
              </div>
              <small className="muted">
                {h.result_summary || h.progress_note || h.instructions}
              </small>
            </div>
            {canCancel && (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => void cancel(h.id)}
              >
                취소
              </button>
            )}
          </div>
        );
      })}

      {!disabled && agents.length > 0 && (
        <div>
          {!open ? (
            <button type="button" onClick={() => setOpen(true)}>
              <Bot size={13} aria-hidden="true" /> 에이전트에게 1:1 인계
            </button>
          ) : (
            <form className="stack handoff-form" onSubmit={(e) => void submit(e)}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <strong>1:1 에이전트 인계 지시</strong>
                <button
                  type="button"
                  className="ghost icon-btn"
                  aria-label="인계 입력 닫기"
                  onClick={() => setOpen(false)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <select
                value={targetId || agents[0]?.id || ''}
                onChange={(e) => setTargetId(e.target.value)}
                aria-label="대상 에이전트"
              >
                {agents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    {ag.name} (@{ag.slug}) · {ag.role}
                  </option>
                ))}
              </select>
              <textarea
                rows={2}
                required
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="이 에이전트에게 맡길 구체적 작업 지시와 완료 기준을 입력하세요…"
                aria-label="인계 지시 내용"
              />
              {error && <small role="alert" className="danger">{error}</small>}
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="ghost" onClick={() => setOpen(false)}>
                  취소
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={busy || !instructions.trim()}
                >
                  <Send size={13} aria-hidden="true" />
                  {busy ? '전달 중…' : '인계 전달'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
