import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpDown,
  Check,
  CheckSquare,
  Columns3,
  List,
  MessageSquare,
  Plus,
  RotateCcw,
} from 'lucide-react';
import { TaskHandoffBox, type HandoffItem } from '../../agents/TaskHandoffBox';
import type { ServerAgent } from '../../agents/ServerAgentsPanel';
import {
  daysBetween,
  formatMonthDay,
  initialsOf,
  isTaskLate,
  lateDays,
  pastelForId,
  projectColor,
  taskSpan,
  todayIso,
  type ChecklistItem,
  type PlanningMember,
  type PlanningProject,
  type PlanningTask,
  type TaskStatus,
} from './types';

type GroupBy = 'status' | 'project' | 'priority';

const PRIORITY_LABEL: Record<string, string> = {
  high: 'HIGH',
  medium: 'MID',
  low: 'LOW',
};

export function TasksWorkspace({
  serverId,
  members,
  projects,
  tasks,
  serverAgents,
  handoffs,
  busyKey,
  onOpenNewTask,
  onUpdateStatus,
  onToggleChecklistItem,
  onReloadHandoffs,
}: {
  serverId: string;
  members: PlanningMember[];
  projects: PlanningProject[];
  tasks: PlanningTask[];
  serverAgents: ServerAgent[];
  handoffs: HandoffItem[];
  busyKey: string | null;
  onOpenNewTask: (projectId?: string) => void;
  onUpdateStatus: (task: PlanningTask, status: TaskStatus) => void;
  onToggleChecklistItem: (task: PlanningTask, itemId: string) => void;
  onReloadHandoffs: () => void;
}) {
  const [viewMode, setViewMode] = useState<'list' | 'board'>('list');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [lateOnly, setLateOnly] = useState(false);
  const [groupBy, setGroupBy] = useState<GroupBy>('status');
  const [dueAsc, setDueAsc] = useState(true);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const today = todayIso();
  const projectMap = useMemo(() => {
    const m = new Map<string, { project: PlanningProject; idx: number }>();
    projects.forEach((p, idx) => m.set(p.id, { project: p, idx }));
    return m;
  }, [projects]);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);

  const openCount = tasks.filter((t) => t.status !== 'done').length;
  const lateCount = tasks.filter((t) => isTaskLate(t, today)).length;

  const filtered = useMemo(() => {
    return tasks
      .filter((t) => {
        if (projectFilter !== 'all' && t.project_id !== projectFilter) return false;
        if (memberFilter !== 'all' && t.assignee_id !== memberFilter) return false;
        if (lateOnly && !isTaskLate(t, today)) return false;
        return true;
      })
      .sort((a, b) => {
        const da = a.due ?? '9999-12-31';
        const db = b.due ?? '9999-12-31';
        return dueAsc ? da.localeCompare(db) : db.localeCompare(da);
      });
  }, [tasks, projectFilter, memberFilter, lateOnly, dueAsc, today]);

  const groups = useMemo(() => {
    if (groupBy === 'status') {
      return [
        { key: 'doing', label: '진행 중', items: filtered.filter((t) => t.status === 'doing') },
        { key: 'todo', label: '할 일', items: filtered.filter((t) => t.status === 'todo') },
        { key: 'done', label: '완료', items: filtered.filter((t) => t.status === 'done') },
      ];
    }
    if (groupBy === 'priority') {
      return [
        { key: 'high', label: '높음 (HIGH)', items: filtered.filter((t) => (t.priority ?? 'medium') === 'high') },
        { key: 'medium', label: '보통 (MEDIUM)', items: filtered.filter((t) => (t.priority ?? 'medium') === 'medium') },
        { key: 'low', label: '낮음 (LOW)', items: filtered.filter((t) => (t.priority ?? 'medium') === 'low') },
      ];
    }
    const byProj: Array<{ key: string; label: string; items: PlanningTask[] }> = projects
      .filter((p) => !p.archived)
      .map((p) => ({
        key: p.id,
        label: p.name,
        items: filtered.filter((t) => t.project_id === p.id),
      }))
      .filter((g) => g.items.length > 0);
    const general = filtered.filter((t) => !t.project_id);
    if (general.length > 0) byProj.push({ key: 'general', label: '서버 공통', items: general });
    return byProj;
  }, [filtered, groupBy, projects]);

  function renderSparkline(t: PlanningTask, color: string) {
    const sp = taskSpan(t, today);
    const startOff = Math.max(-14, Math.min(28, daysBetween(today, sp.start)));
    const endOff = Math.max(startOff + 1, Math.min(28, daysBetween(today, sp.end) + 1));
    const total = 42; // -14..+28 days
    const leftPct = ((startOff + 14) / total) * 100;
    const widthPct = Math.max(8, ((endOff - startOff) / total) * 100);
    const todayPct = (14 / total) * 100;
    const late = isTaskLate(t, today);

    return (
      <div className="ls-sparkline" aria-hidden="true" title={`${formatMonthDay(sp.start)} ~ ${formatMonthDay(sp.end)}`}>
        <span className="ls-spark-today" style={{ left: `${todayPct}%` }} />
        <span
          className={`ls-spark-bar is-${t.status}${late ? ' is-late' : ''}`}
          style={{ left: `${leftPct}%`, width: `${widthPct}%`, '--bar-color': color } as React.CSSProperties}
        />
      </div>
    );
  }

  return (
    <div className="ls-stack" data-planning-view="tasks">
      {/* Header */}
      <div className="ls-page-head">
        <div>
          <h2 className="ls-hero-greeting">작업</h2>
          <p className="ls-hero-sub tabular">
            전체 {tasks.length}건 중 {openCount}건 열림
            {lateCount > 0 && <span className="ls-late-text"> · {lateCount}건 지연</span>}
          </p>
        </div>

        <div className="ls-head-controls">
          <div className="ls-seg-pill" role="group" aria-label="작업 보기 방식">
            <button
              type="button"
              className={viewMode === 'list' ? 'is-active' : ''}
              onClick={() => setViewMode('list')}
            >
              <List size={14} aria-hidden="true" /> 리스트
            </button>
            <button
              type="button"
              className={viewMode === 'board' ? 'is-active' : ''}
              onClick={() => setViewMode('board')}
            >
              <Columns3 size={14} aria-hidden="true" /> 보드
            </button>
          </div>
          <button
            type="button"
            className="ls-btn-primary"
            onClick={() => onOpenNewTask(projectFilter !== 'all' ? projectFilter : undefined)}
          >
            <Plus size={14} aria-hidden="true" /> 새 작업
          </button>
        </div>
      </div>

      {/* Filter & Group Bar */}
      <div className="ls-filter-bar">
        <div className="ls-filter-chips" role="group" aria-label="프로젝트 필터">
          <button
            type="button"
            className={`ls-chip${projectFilter === 'all' ? ' is-active' : ''}`}
            onClick={() => setProjectFilter('all')}
          >
            전체 프로젝트
          </button>
          {projects
            .filter((p) => !p.archived)
            .map((p, idx) => (
              <button
                key={p.id}
                type="button"
                className={`ls-chip${projectFilter === p.id ? ' is-active' : ''}`}
                onClick={() => setProjectFilter(projectFilter === p.id ? 'all' : p.id)}
              >
                <span className="ls-dot" style={{ background: projectColor(p, idx) }} />
                <span>{p.name}</span>
              </button>
            ))}
        </div>

        <div className="ls-filter-controls">
          <select
            aria-label="담당자 필터"
            className="ls-select-pill"
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
          >
            <option value="all">담당자: 전체</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={`ls-chip${lateOnly ? ' is-danger-active' : ''}`}
            onClick={() => setLateOnly((v) => !v)}
          >
            <AlertTriangle size={13} aria-hidden="true" />
            <span>지연만 · {lateCount}</span>
          </button>

          <select
            aria-label="그룹화 기준"
            className="ls-select-pill"
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as GroupBy)}
          >
            <option value="status">그룹: 상태별</option>
            <option value="project">그룹: 프로젝트별</option>
            <option value="priority">그룹: 우선순위별</option>
          </select>
        </div>
      </div>

      {/* List View */}
      {viewMode === 'list' ? (
        <section className="ls-card ls-tasks-table-card" aria-label="작업 목록 테이블">
          <div className="ls-task-table-head">
            <span>작업</span>
            <span>담당자</span>
            <span>일정</span>
            <button
              type="button"
              className="ls-sort-btn"
              onClick={() => setDueAsc((v) => !v)}
            >
              마감일 <ArrowUpDown size={12} aria-hidden="true" />
            </button>
            <span>공수</span>
            <span className="sr-only">빠른 상태 전환</span>
          </div>

          {filtered.length === 0 ? (
            <div className="ls-empty-box">
              <p className="muted">조건에 맞는 작업이 없습니다.</p>
            </div>
          ) : (
            groups.map((grp) =>
              grp.items.length === 0 ? null : (
                <div key={grp.key} className="ls-task-group">
                  <div className="ls-task-group-head">
                    <span className={`ls-status-dot is-${grp.key}`} />
                    <strong>{grp.label}</strong>
                    <span className="muted tabular">{grp.items.length}</span>
                  </div>

                  {grp.items.map((t) => {
                    const pm = t.project_id ? projectMap.get(t.project_id) : undefined;
                    const color = projectColor(pm?.project, pm?.idx ?? 0);
                    const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
                    const pal = assignee ? pastelForId(assignee.id) : null;
                    const ld = lateDays(t, today);
                    const cl: ChecklistItem[] = Array.isArray(t.checklist) ? t.checklist : [];
                    const clDone = cl.filter((c) => c.done).length;
                    const isExpanded = expandedTaskId === t.id;
                    const isBusy = busyKey === `task-${t.id}`;

                    return (
                      <div key={t.id} className="ls-task-row-wrap">
                        <div className="ls-task-row">
                          <div className="ls-task-col-main">
                            <button
                              type="button"
                              className={`ls-check-circle${t.status === 'done' ? ' is-done' : ''}`}
                              disabled={isBusy}
                              aria-label={t.status === 'done' ? `${t.title} 완료 해제` : `${t.title} 완료`}
                              onClick={() =>
                                onUpdateStatus(t, t.status === 'done' ? 'todo' : 'done')
                              }
                            >
                              {t.status === 'done' && <Check size={12} aria-hidden="true" />}
                            </button>

                            <div className="ls-task-title-block">
                              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                                <strong className={t.status === 'done' ? 'is-strike' : ''}>
                                  {t.title}
                                </strong>
                                {t.priority && t.priority !== 'medium' && (
                                  <span className={`ls-prio-badge is-${t.priority}`}>
                                    {PRIORITY_LABEL[t.priority]}
                                  </span>
                                )}
                                {t.decision && <span className="ls-pill-badge">결정</span>}
                              </div>
                              <div className="ls-task-sub tabular muted">
                                <span className="ls-dot xs" style={{ background: color }} />
                                <span>{pm?.project.name ?? '서버 공통'}</span>
                                {cl.length > 0 && (
                                  <button
                                    type="button"
                                    className="ls-meta-btn"
                                    onClick={() => setExpandedTaskId(isExpanded ? null : t.id)}
                                  >
                                    <CheckSquare size={11} aria-hidden="true" /> {clDone}/{cl.length}
                                  </button>
                                )}
                                {(t.comment_count ?? 0) > 0 && (
                                  <span className="row" style={{ gap: 2 }}>
                                    <MessageSquare size={11} aria-hidden="true" />
                                    {t.comment_count}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="ls-task-col-owner">
                            {assignee && pal ? (
                              <>
                                <span
                                  className="ls-avatar sm"
                                  style={{ background: pal.bg, color: pal.ink }}
                                >
                                  {initialsOf(assignee.display_name)}
                                </span>
                                <span>{assignee.display_name}</span>
                              </>
                            ) : (
                              <span className="muted">미배정</span>
                            )}
                          </div>

                          <div className="ls-task-col-plan">{renderSparkline(t, color)}</div>

                          <div className={`ls-task-col-due tabular${ld > 0 ? ' is-late' : ''}`}>
                            {ld > 0 ? (
                              <>
                                <AlertTriangle size={12} aria-hidden="true" />
                                <span>{ld}일 지연</span>
                              </>
                            ) : t.status === 'done' ? (
                              <span className="muted">
                                완료 · {formatMonthDay(t.completed_at?.slice(0, 10) ?? t.due)}
                              </span>
                            ) : t.due ? (
                              <span>{formatMonthDay(t.due)} 마감</span>
                            ) : (
                              <span className="muted">마감 미정</span>
                            )}
                          </div>

                          <div className="ls-task-col-hours tabular muted">
                            {Number(t.weekly_hours ?? 8)} h/wk
                          </div>

                          <div className="ls-task-col-act">
                            {t.status === 'todo' && (
                              <button
                                type="button"
                                className="ls-quick-btn"
                                disabled={isBusy}
                                onClick={() => onUpdateStatus(t, 'doing')}
                              >
                                <ArrowRight size={12} aria-hidden="true" /> 시작
                              </button>
                            )}
                            {t.status === 'doing' && (
                              <button
                                type="button"
                                className="ls-quick-btn is-done-act"
                                disabled={isBusy}
                                onClick={() => onUpdateStatus(t, 'done')}
                              >
                                <Check size={12} aria-hidden="true" /> 완료
                              </button>
                            )}
                            {t.status === 'done' && (
                              <button
                                type="button"
                                className="ls-quick-btn"
                                disabled={isBusy}
                                onClick={() => onUpdateStatus(t, 'todo')}
                              >
                                <RotateCcw size={12} aria-hidden="true" /> 재개
                              </button>
                            )}
                          </div>
                        </div>

                        {isExpanded && cl.length > 0 && (
                          <div className="ls-checklist-box is-indented">
                            {cl.map((item) => (
                              <label key={item.id} className="ls-checklist-row">
                                <input
                                  type="checkbox"
                                  checked={item.done}
                                  onChange={() => onToggleChecklistItem(t, item.id)}
                                />
                                <span className={item.done ? 'is-strike muted' : ''}>{item.text}</span>
                              </label>
                            ))}
                          </div>
                        )}

                        {serverAgents.length > 0 && t.channel_id && (
                          <div className="ls-task-handoff-wrap">
                            <TaskHandoffBox
                              serverId={serverId}
                              taskId={t.id}
                              channelId={t.channel_id}
                              disabled={Boolean(pm?.project.archived)}
                              agents={serverAgents}
                              handoffs={handoffs.filter((h) => h.task_id === t.id)}
                              onChanged={onReloadHandoffs}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ),
            )
          )}
        </section>
      ) : (
        /* Kanban Board View */
        <div className="ls-kanban-grid">
          {(['todo', 'doing', 'done'] as const).map((colStatus) => {
            const colLabel =
              colStatus === 'todo' ? '할 일' : colStatus === 'doing' ? '진행 중' : '완료';
            const colItems = filtered.filter((t) => t.status === colStatus);
            return (
              <section key={colStatus} className="ls-card ls-kanban-col">
                <div className="ls-card-head">
                  <div className="row" style={{ gap: 7 }}>
                    <span className={`ls-status-dot is-${colStatus}`} />
                    <h3>{colLabel}</h3>
                  </div>
                  <span className="muted tabular">{colItems.length}</span>
                </div>
                <div className="stack" style={{ gap: 10 }}>
                  {colItems.length === 0 ? (
                    <p className="muted" style={{ fontSize: '0.84rem' }}>
                      비어 있습니다
                    </p>
                  ) : (
                    colItems.map((t) => {
                      const pm = t.project_id ? projectMap.get(t.project_id) : undefined;
                      const color = projectColor(pm?.project, pm?.idx ?? 0);
                      const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
                      const pal = assignee ? pastelForId(assignee.id) : null;
                      const ld = lateDays(t, today);
                      return (
                        <div key={t.id} className="ls-kanban-card">
                          <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                            <span className="row" style={{ gap: 5, fontSize: '0.76rem' }}>
                              <span className="ls-dot xs" style={{ background: color }} />
                              <span className="muted">{pm?.project.name ?? '서버 공통'}</span>
                            </span>
                            {t.priority && t.priority !== 'medium' && (
                              <span className={`ls-prio-badge is-${t.priority}`}>
                                {PRIORITY_LABEL[t.priority]}
                              </span>
                            )}
                          </div>
                          <strong>{t.title}</strong>
                          <div className="row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
                            <span className={`tabular${ld > 0 ? ' ls-late-text' : ' muted'}`} style={{ fontSize: '0.78rem' }}>
                              {ld > 0 ? `${ld}일 지연` : t.due ? formatMonthDay(t.due) : '마감 미정'} ·{' '}
                              {Number(t.weekly_hours ?? 8)}h/wk
                            </span>
                            {assignee && pal && (
                              <span
                                className="ls-avatar xs"
                                style={{ background: pal.bg, color: pal.ink }}
                                title={assignee.display_name}
                              >
                                {initialsOf(assignee.display_name)}
                              </span>
                            )}
                          </div>
                          <div className="row" style={{ gap: 6, marginTop: 6 }}>
                            {colStatus !== 'doing' && (
                              <button
                                type="button"
                                className="ls-quick-btn"
                                onClick={() => onUpdateStatus(t, 'doing')}
                              >
                                진행 중
                              </button>
                            )}
                            {colStatus !== 'done' && (
                              <button
                                type="button"
                                className="ls-quick-btn is-done-act"
                                onClick={() => onUpdateStatus(t, 'done')}
                              >
                                완료
                              </button>
                            )}
                            {colStatus === 'done' && (
                              <button
                                type="button"
                                className="ls-quick-btn"
                                onClick={() => onUpdateStatus(t, 'todo')}
                              >
                                재개
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
