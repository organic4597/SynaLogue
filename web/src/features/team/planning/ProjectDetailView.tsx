import { useMemo, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Flag,
  MessageSquare,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import {
  addDaysIso,
  dailyHoursForTaskOnDate,
  daysBetween,
  formatMonthDay,
  formatRelativeTime,
  initialsOf,
  isTaskLate,
  mondayOfWeek,
  nextWorkdays,
  pastelForId,
  projectColor,
  taskSpan,
  todayIso,
  type ActivityItem,
  type ChecklistItem,
  type PlanningMember,
  type PlanningProject,
  type PlanningTask,
  type TaskStatus,
} from './types';

export function ProjectDetailView({
  project,
  projectIndex,
  members,
  tasks,
  activity,
  isOwner,
  onBack,
  onEditProject,
  onOpenNewTask,
  onToggleTaskStatus,
  onToggleChecklistItem,
  onShiftTask,
  onToggleArchive,
  onDeleteProject,
}: {
  project: PlanningProject;
  projectIndex: number;
  members: PlanningMember[];
  tasks: PlanningTask[];
  activity: ActivityItem[];
  isOwner: boolean;
  onBack: () => void;
  onEditProject: () => void;
  onOpenNewTask: () => void;
  onToggleTaskStatus: (task: PlanningTask, nextStatus: TaskStatus) => void;
  onToggleChecklistItem: (task: PlanningTask, itemId: string) => void;
  onShiftTask: (task: PlanningTask, deltaDays: number) => void;
  onToggleArchive?: () => void;
  onDeleteProject?: () => void;
}) {
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const today = todayIso();
  const weekMon = mondayOfWeek(today);
  const workdays = useMemo(() => nextWorkdays(5, weekMon), [weekMon]);
  const color = projectColor(project, projectIndex);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);

  const projectTasks = useMemo(
    () => tasks.filter((t) => t.project_id === project.id),
    [tasks, project.id],
  );
  const doneCnt = projectTasks.filter((t) => t.status === 'done').length;
  const doingCnt = projectTasks.filter((t) => t.status === 'doing').length;
  const todoCnt = projectTasks.filter((t) => t.status === 'todo').length;
  const progressPct = projectTasks.length > 0 ? Math.round((doneCnt / projectTasks.length) * 100) : 0;
  const hasLate = projectTasks.some((t) => isTaskLate(t, today));

  const projectBookedWeek = useMemo(() => {
    const hrs = workdays.reduce(
      (sum, dayIso) =>
        sum + projectTasks.reduce((s, t) => s + dailyHoursForTaskOnDate(t, dayIso), 0),
      0,
    );
    return Math.round(hrs);
  }, [workdays, projectTasks]);

  const involvedMembers = useMemo(() => {
    const ids = new Set<string>();
    if (project.lead_id) ids.add(project.lead_id);
    project.member_ids.forEach((id) => ids.add(id));
    projectTasks.forEach((t) => {
      if (t.assignee_id) ids.add(t.assignee_id);
    });
    const list = members.filter((m) => ids.has(m.id));
    return list.length > 0 ? list : members.slice(0, 4);
  }, [members, project, projectTasks]);

  const leadMember = project.lead_id ? memberMap.get(project.lead_id) : involvedMembers[0] ?? null;

  // Mini Gantt range
  const { winStart, totalDays, spanDays } = useMemo(() => {
    const dates: string[] = [];
    if (project.start_date) dates.push(project.start_date);
    if (project.target_ship_date) dates.push(project.target_ship_date);
    projectTasks.forEach((t) => {
      const sp = taskSpan(t, today);
      dates.push(sp.start, sp.end);
    });
    dates.sort();
    const s = dates[0] ?? addDaysIso(today, -3);
    const e = dates[dates.length - 1] ?? addDaysIso(s, 28);
    const days = Math.max(14, daysBetween(s, e) + 4);
    return { winStart: s, totalDays: days, spanDays: Math.max(1, daysBetween(s, e)) };
  }, [project, projectTasks, today]);

  const todayPct = Math.max(0, Math.min(100, (daysBetween(winStart, today) / totalDays) * 100));
  const shipPct = project.target_ship_date
    ? Math.max(0, Math.min(98, (daysBetween(winStart, project.target_ship_date) / totalDays) * 100))
    : null;
  const daysLeft = project.target_ship_date ? daysBetween(today, project.target_ship_date) : null;

  const projectActivity = useMemo(
    () => activity.filter((a) => a.project_id === project.id).slice(0, 10),
    [activity, project.id],
  );

  return (
    <div className="ls-stack" data-planning-view="project-detail">
      {/* Header */}
      <div className="ls-proj-detail-head">
        <div className="stack" style={{ gap: 6 }}>
          <button type="button" className="ls-back-link" onClick={onBack}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>전체 프로젝트</span>
          </button>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            {project.client && (
              <span
                className="ls-client-pill"
                style={{ background: color, color: '#111318' }}
              >
                {project.client}
              </span>
            )}
            {project.archived && <span className="ls-pill-badge">보관됨</span>}
          </div>
          <h2 className="ls-hero-greeting">{project.name}</h2>
          <p className="ls-hero-sub tabular">
            {leadMember ? `리드: ${leadMember.display_name}` : '리드 미지정'}
            {(project.start_date || project.target_ship_date) &&
              ` · ${formatMonthDay(project.start_date)} – ${formatMonthDay(project.target_ship_date)}`}
          </p>
        </div>

        <div className="ls-head-controls">
          <div className="ls-avatar-stack-pill">
            <div className="ls-avatar-stack">
              {involvedMembers.slice(0, 5).map((m) => {
                const pal = pastelForId(m.id);
                return (
                  <span
                    key={m.id}
                    className="ls-avatar sm"
                    style={{ background: pal.bg, color: pal.ink }}
                    title={m.display_name}
                  >
                    {initialsOf(m.display_name)}
                  </span>
                );
              })}
            </div>
            <span className="ls-stack-count tabular">{involvedMembers.length}명 참여</span>
          </div>

          {isOwner && !project.archived && (
            <button type="button" className="ls-btn-ghost" onClick={onEditProject}>
              <Pencil size={14} aria-hidden="true" /> 편집
            </button>
          )}
          {isOwner && onToggleArchive && (
            <button type="button" className="ls-btn-ghost" onClick={onToggleArchive}>
              {project.archived ? (
                <>
                  <RotateCcw size={14} aria-hidden="true" /> 복원
                </>
              ) : (
                <>
                  <Archive size={14} aria-hidden="true" /> 보관
                </>
              )}
            </button>
          )}
          {isOwner && project.archived && onDeleteProject && (
            <button type="button" className="ls-btn-ghost is-danger" onClick={onDeleteProject}>
              <Trash2 size={14} aria-hidden="true" /> 영구 삭제
            </button>
          )}
          {!project.archived && (
            <button type="button" className="ls-btn-primary" onClick={onOpenNewTask}>
              <Plus size={14} aria-hidden="true" /> 작업 추가
            </button>
          )}
        </div>
      </div>

      {/* Top 3 KPI Cards */}
      <div className="ls-kpi-grid">
        {/* Progress (Project Theme Color Tinted Card) */}
        <section
          className="ls-card ls-card-tinted"
          style={{ '--tint-color': color } as React.CSSProperties}
          aria-label="프로젝트 진행률"
        >
          <div className="ls-card-head">
            <span className="ls-card-label">진행률</span>
            <span className={`ls-pill-badge${hasLate ? ' is-danger' : ' is-track'}`}>
              {hasLate ? '지연 주의' : '정상 진행'}
            </span>
          </div>
          <div className="ls-big-num tabular">
            {progressPct}
            <span style={{ fontSize: '0.5em', marginLeft: 2 }}>%</span>
          </div>
          <div className="ls-seg-bar" aria-hidden="true">
            <span
              className="ls-bar-done"
              style={{ width: `${projectTasks.length ? (doneCnt / projectTasks.length) * 100 : 0}%` }}
            />
            <span
              className="ls-bar-doing"
              style={{ width: `${projectTasks.length ? (doingCnt / projectTasks.length) * 100 : 0}%` }}
            />
            <span
              className="ls-bar-todo"
              style={{ width: `${projectTasks.length ? (todoCnt / projectTasks.length) * 100 : 0}%` }}
            />
          </div>
          <div className="ls-seg-legend tabular">
            <span>완료 {doneCnt}</span>
            <span>진행 중 {doingCnt}</span>
            <span>예정 {todoCnt}</span>
          </div>
        </section>

        {/* Booked This Week */}
        <section className="ls-card" aria-label="이번 주 프로젝트 투입 시간">
          <div className="ls-card-head">
            <span className="ls-card-label">이번 주 투입</span>
          </div>
          <div className="ls-kpi-metric tabular">
            <strong>{projectBookedWeek}</strong>
            <span className="muted"> h</span>
          </div>
          <div className="ls-card-foot muted">
            향후 평일 5일 기준 · 참여 {involvedMembers.length}명
          </div>
        </section>

        {/* Ships */}
        <section className="ls-card" aria-label="목표 출시일">
          <div className="ls-card-head">
            <span className="ls-card-label">출시 목표</span>
            <Flag size={14} className="muted" aria-hidden="true" />
          </div>
          <div className="ls-kpi-metric tabular">
            <strong>{project.target_ship_date ? formatMonthDay(project.target_ship_date) : '미정'}</strong>
          </div>
          <div className="ls-card-foot tabular muted">
            {daysLeft === null
              ? '출시일을 설정하면 D-day가 표시됩니다'
              : daysLeft > 0
                ? `${daysLeft}일 남음 (D-${daysLeft})`
                : daysLeft === 0
                  ? '오늘 출시 예정 (D-Day)'
                  : `목표일 ${Math.abs(daysLeft)}일 경과`}
          </div>
        </section>
      </div>

      {/* Plan Mini Gantt */}
      <section className="ls-card ls-gantt-card" aria-label="프로젝트 계획 미니 간트">
        <div className="ls-card-head">
          <div>
            <h3>프로젝트 계획 (Plan)</h3>
            <span className="muted tabular" style={{ fontSize: '0.8rem' }}>
              {formatMonthDay(winStart)} – {formatMonthDay(addDaysIso(winStart, totalDays - 1))} ·{' '}
              {spanDays}일
            </span>
          </div>
          {project.target_ship_date && (
            <span className="ls-pill-badge tabular">
              출시 {formatMonthDay(project.target_ship_date)} ◆
            </span>
          )}
        </div>

        <div className="ls-mini-gantt">
          <span className="ls-today-line" style={{ left: `${todayPct}%` }} />
          {shipPct !== null && (
            <span
              className="ls-milestone-diamond is-plan"
              style={{ left: `${shipPct}%`, borderColor: color }}
              title={`출시 목표: ${formatMonthDay(project.target_ship_date)}`}
            />
          )}
          {projectTasks.length === 0 ? (
            <p className="muted" style={{ fontSize: '0.86rem', padding: '10px 0' }}>
              이 프로젝트에 등록된 작업이 없습니다.
            </p>
          ) : (
            projectTasks.map((t) => {
              const sp = taskSpan(t, today);
              const left = Math.max(0, Math.min(92, (daysBetween(winStart, sp.start) / totalDays) * 100));
              const width = Math.max(
                8,
                Math.min(100 - left, ((daysBetween(winStart, sp.end) + 1) / totalDays) * 100 - left),
              );
              const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
              const pal = assignee ? pastelForId(assignee.id) : null;
              return (
                <div key={t.id} className="ls-plan-bar-row">
                  <div
                    className={`ls-gantt-bar is-${t.status}`}
                    style={
                      {
                        left: `${left}%`,
                        width: `${width}%`,
                        '--bar-color': color,
                      } as React.CSSProperties
                    }
                  >
                    {assignee && pal && (
                      <span className="ls-avatar xxs" style={{ background: pal.bg, color: pal.ink }}>
                        {initialsOf(assignee.display_name)}
                      </span>
                    )}
                    <span className="ls-gantt-bar-label">{t.title}</span>
                    <span className="ls-gantt-shift-controls">
                      <button
                        type="button"
                        aria-label={`${t.title} 하루 앞당기기`}
                        onClick={() => onShiftTask(t, -1)}
                      >
                        <ChevronLeft size={12} />
                      </button>
                      <button
                        type="button"
                        aria-label={`${t.title} 하루 미루기`}
                        onClick={() => onShiftTask(t, 1)}
                      >
                        <ChevronRight size={12} />
                      </button>
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Middle 2-Column: Tasks + People */}
      <div className="ls-project-mid-grid">
        {/* Tasks */}
        <section className="ls-card" aria-label="프로젝트 작업 목록">
          <div className="ls-card-head">
            <h3>작업 ({projectTasks.length})</h3>
            {!project.archived && (
              <button type="button" className="ls-inline-link" onClick={onOpenNewTask}>
                + 추가
              </button>
            )}
          </div>
          {projectTasks.length === 0 ? (
            <p className="muted" style={{ fontSize: '0.88rem' }}>
              아직 등록된 작업이 없습니다.
            </p>
          ) : (
            <div className="ls-proj-task-list">
              {projectTasks.map((t) => {
                const cl: ChecklistItem[] = Array.isArray(t.checklist) ? t.checklist : [];
                const clDone = cl.filter((c) => c.done).length;
                const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
                const pal = assignee ? pastelForId(assignee.id) : null;
                const sp = taskSpan(t, today);
                const isExpanded = expandedTaskId === t.id;

                return (
                  <div key={t.id} className="ls-proj-task-item">
                    <div className="ls-proj-task-main">
                      <button
                        type="button"
                        className={`ls-check-circle${t.status === 'done' ? ' is-done' : ''}`}
                        aria-label={t.status === 'done' ? `${t.title} 완료 해제` : `${t.title} 완료 처리`}
                        onClick={() =>
                          onToggleTaskStatus(t, t.status === 'done' ? 'todo' : 'done')
                        }
                      >
                        {t.status === 'done' && <Check size={12} aria-hidden="true" />}
                      </button>

                      <div className="ls-proj-task-body">
                        <strong className={t.status === 'done' ? 'is-strike' : ''}>{t.title}</strong>
                        <div className="ls-proj-task-meta tabular muted">
                          <span>
                            {t.status === 'done'
                              ? '완료'
                              : t.status === 'doing'
                                ? '진행 중'
                                : '예정'}
                          </span>
                          <span>·</span>
                          <span>
                            {formatMonthDay(sp.start)} – {formatMonthDay(sp.end)}
                          </span>
                          {cl.length > 0 && (
                            <button
                              type="button"
                              className="ls-meta-btn"
                              onClick={() => setExpandedTaskId(isExpanded ? null : t.id)}
                            >
                              <CheckSquare size={12} aria-hidden="true" />
                              {clDone}/{cl.length}
                            </button>
                          )}
                          {(t.comment_count ?? 0) > 0 && (
                            <span className="row" style={{ gap: 3 }}>
                              <MessageSquare size={12} aria-hidden="true" />
                              {t.comment_count}
                            </span>
                          )}
                        </div>
                      </div>

                      {assignee && pal && (
                        <span
                          className="ls-avatar sm"
                          style={{ background: pal.bg, color: pal.ink }}
                          title={assignee.display_name}
                        >
                          {initialsOf(assignee.display_name)}
                        </span>
                      )}
                    </div>

                    {isExpanded && cl.length > 0 && (
                      <div className="ls-checklist-box">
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
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* People */}
        <section className="ls-card" aria-label="프로젝트 참여 인원">
          <div className="ls-card-head">
            <h3>참여 인원</h3>
            <span className="muted" style={{ fontSize: '0.78rem' }}>
              이번 주 투입
            </span>
          </div>
          <div className="ls-people-list">
            {involvedMembers.map((m) => {
              const pal = pastelForId(m.id);
              const mTasks = projectTasks.filter((t) => t.assignee_id === m.id);
              const mHours = Math.round(
                workdays.reduce(
                  (sum, d) =>
                    sum + mTasks.reduce((s, t) => s + dailyHoursForTaskOnDate(t, d), 0),
                  0,
                ),
              );
              const isLead = project.lead_id === m.id;
              return (
                <div key={m.id} className="ls-person-row">
                  <span className="ls-avatar sm" style={{ background: pal.bg, color: pal.ink }}>
                    {initialsOf(m.display_name)}
                  </span>
                  <div className="ls-person-info">
                    <div className="row" style={{ gap: 6 }}>
                      <strong>{m.display_name}</strong>
                      {isLead && <span className="ls-lead-badge">리드</span>}
                    </div>
                    <small className="muted tabular">
                      작업 {mTasks.length}건 · {m.role_title || '멤버'}
                    </small>
                  </div>
                  <strong className="tabular">{mHours} h</strong>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Bottom Activity Feed */}
      <section className="ls-card" aria-label="프로젝트 활동 로그">
        <div className="ls-card-head">
          <h3>활동 로그</h3>
        </div>
        {projectActivity.length === 0 ? (
          <p className="muted" style={{ fontSize: '0.86rem', margin: '4px 0' }}>
            아직 기록된 활동이 없습니다. 작업을 추가하거나 일정을 조정하면 여기에 표시됩니다.
          </p>
        ) : (
          <div className="ls-activity-grid">
            {projectActivity.map((act) => {
              const pal = pastelForId(act.actor_id);
              return (
                <div key={act.id} className="ls-activity-item">
                  <span className="ls-avatar sm" style={{ background: pal.bg, color: pal.ink }}>
                    {initialsOf(act.actor_name)}
                  </span>
                  <div className="ls-activity-text">
                    <span>
                      <strong>{act.actor_name}</strong> {act.summary}
                    </span>
                    <small className="muted">{formatRelativeTime(act.created_at)}</small>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
