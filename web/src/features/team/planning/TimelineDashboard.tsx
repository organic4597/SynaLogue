import { useMemo, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import {
  addDaysIso,
  dailyHoursForTaskOnDate,
  daysBetween,
  formatMonthDay,
  formatWeekdayShort,
  initialsOf,
  isTaskLate,
  lateDays,
  mondayOfWeek,
  nextWorkdays,
  pastelForId,
  projectColor,
  taskSpan,
  todayIso,
  type PlanningMember,
  type PlanningProject,
  type PlanningTask,
} from './types';

export function TimelineDashboard({
  displayName,
  defaultWeeks = 6,
  members,
  projects,
  tasks,
  selectedMemberId,
  onSelectMemberId,
  onOpenProject,
  onShiftTask,
  onOpenNewTask,
}: {
  displayName: string;
  defaultWeeks?: 2 | 6;
  members: PlanningMember[];
  projects: PlanningProject[];
  tasks: PlanningTask[];
  selectedMemberId: string | null;
  onSelectMemberId: (id: string | null) => void;
  onOpenProject: (projectId: string) => void;
  onShiftTask: (task: PlanningTask, deltaDays: number) => void;
  onOpenNewTask: (projectId?: string) => void;
}) {
  const [horizonWeeks, setHorizonWeeks] = useState<2 | 6>(defaultWeeks);
  const today = todayIso();
  const weekMon = mondayOfWeek(today);
  const workdaysThisWeek = useMemo(() => nextWorkdays(5, weekMon), [weekMon]);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const projectMap = useMemo(() => {
    const m = new Map<string, { project: PlanningProject; idx: number }>();
    projects.forEach((p, idx) => m.set(p.id, { project: p, idx }));
    return m;
  }, [projects]);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);

  const openTasks = useMemo(() => tasks.filter((t) => t.status !== 'done'), [tasks]);
  const doneTasks = useMemo(() => tasks.filter((t) => t.status === 'done'), [tasks]);
  const doingTasks = useMemo(() => tasks.filter((t) => t.status === 'doing'), [tasks]);
  const todoTasks = useMemo(() => tasks.filter((t) => t.status === 'todo'), [tasks]);
  const lateTasks = useMemo(() => openTasks.filter((t) => isTaskLate(t, today)), [openTasks, today]);

  // Top 3 urgent / soonest tasks for the high-contrast Open Tasks card
  const urgentTasks = useMemo(() => {
    return [...openTasks]
      .sort((a, b) => {
        const aLate = isTaskLate(a, today) ? 0 : 1;
        const bLate = isTaskLate(b, today) ? 0 : 1;
        if (aLate !== bLate) return aLate - bLate;
        return (a.due ?? '9999-12-31').localeCompare(b.due ?? '9999-12-31');
      })
      .slice(0, 3);
  }, [openTasks, today]);

  // Booked this week KPI (Mon~Fri bar chart)
  const weeklyCapacity = useMemo(
    () => members.reduce((sum, m) => sum + Number(m.daily_capacity_hours ?? 8) * 5, 0),
    [members],
  );
  const dailyCapacityLine = useMemo(
    () => Math.round(members.reduce((sum, m) => sum + Number(m.daily_capacity_hours ?? 8), 0)),
    [members],
  );
  const dailyBooked = useMemo(() => {
    return workdaysThisWeek.map((dayIso) => {
      const hours = openTasks.reduce((sum, t) => sum + dailyHoursForTaskOnDate(t, dayIso), 0);
      return {
        iso: dayIso,
        label: formatWeekdayShort(dayIso),
        hours: Math.round(hours * 10) / 10,
      };
    });
  }, [workdaysThisWeek, openTasks]);

  const totalBookedWeek = useMemo(
    () => Math.round(dailyBooked.reduce((sum, d) => sum + d.hours, 0)),
    [dailyBooked],
  );
  const utilizationPct = weeklyCapacity > 0 ? Math.round((totalBookedWeek / weeklyCapacity) * 100) : 0;

  // Projects on track KPI
  const projectHealth = useMemo(() => {
    return activeProjects.map((p, idx) => {
      const pTasks = tasks.filter((t) => t.project_id === p.id);
      const done = pTasks.filter((t) => t.status === 'done').length;
      const hasLate = pTasks.some((t) => isTaskLate(t, today));
      const pct = pTasks.length > 0 ? Math.round((done / pTasks.length) * 100) : 0;
      return { project: p, color: projectColor(p, idx), total: pTasks.length, done, hasLate, pct };
    });
  }, [activeProjects, tasks, today]);
  const onTrackCount = projectHealth.filter((h) => !h.hasLate).length;
  const lateProjects = projectHealth.filter((h) => h.hasLate);

  // Gantt chart date window
  const totalDays = horizonWeeks * 7;
  const windowStart = addDaysIso(weekMon, -3);
  const windowEnd = addDaysIso(windowStart, totalDays - 1);
  const todayOffsetPct = Math.max(
    0,
    Math.min(100, (daysBetween(windowStart, today) / totalDays) * 100),
  );
  const axisTicks = useMemo(() => {
    const step = horizonWeeks === 2 ? 2 : 7;
    const out: Array<{ iso: string; label: string; leftPct: number }> = [];
    for (let d = 0; d < totalDays; d += step) {
      const iso = addDaysIso(windowStart, d);
      out.push({ iso, label: formatMonthDay(iso), leftPct: (d / totalDays) * 100 });
    }
    return out;
  }, [windowStart, totalDays, horizonWeeks]);

  const filteredTasks = useMemo(
    () => (selectedMemberId ? tasks.filter((t) => t.assignee_id === selectedMemberId) : tasks),
    [tasks, selectedMemberId],
  );

  // Due this week widget
  const dueThisWeek = useMemo(() => {
    const weekSun = addDaysIso(weekMon, 6);
    return openTasks
      .filter((t) => t.due && t.due <= weekSun)
      .sort((a, b) => (a.due ?? '').localeCompare(b.due ?? ''))
      .slice(0, 6);
  }, [openTasks, weekMon]);

  // Team load this week widget
  const memberLoads = useMemo(() => {
    return members.map((m) => {
      const cap = Math.round(Number(m.daily_capacity_hours ?? 8) * 5);
      const booked = Math.round(
        workdaysThisWeek.reduce(
          (sum, dayIso) =>
            sum +
            openTasks
              .filter((t) => t.assignee_id === m.id)
              .reduce((s, t) => s + dailyHoursForTaskOnDate(t, dayIso), 0),
          0,
        ),
      );
      return { member: m, cap, booked, over: booked > cap };
    });
  }, [members, workdaysThisWeek, openTasks]);

  const todayDisplay = new Intl.DateTimeFormat('ko-KR', {
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(new Date());

  const totalTasksCount = Math.max(1, tasks.length);
  const donePct = (doneTasks.length / totalTasksCount) * 100;
  const doingPct = (doingTasks.length / totalTasksCount) * 100;
  const todoPct = (todoTasks.length / totalTasksCount) * 100;

  return (
    <div className="ls-stack" data-planning-view="timeline">
      {/* Header */}
      <div className="ls-page-head">
        <div>
          <h2 className="ls-hero-greeting">안녕하세요, {displayName}님</h2>
          <p className="ls-hero-sub tabular">
            {todayDisplay} · 열린 작업 {openTasks.length}건
            {lateTasks.length > 0 && (
              <span className="ls-late-text"> · {lateTasks.length}건 지연</span>
            )}
          </p>
        </div>

        <div className="ls-head-controls">
          <div className="ls-avatar-stack-pill" title={`팀원 ${members.length}명`}>
            <div className="ls-avatar-stack">
              {members.slice(0, 6).map((m) => {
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
            <span className="ls-stack-count tabular">{members.length}명</span>
          </div>

          <div className="ls-seg-pill" role="group" aria-label="타임라인 기간">
            <button
              type="button"
              className={horizonWeeks === 2 ? 'is-active' : ''}
              onClick={() => setHorizonWeeks(2)}
            >
              2주
            </button>
            <button
              type="button"
              className={horizonWeeks === 6 ? 'is-active' : ''}
              onClick={() => setHorizonWeeks(6)}
            >
              6주
            </button>
          </div>
        </div>
      </div>

      {/* Top 3 KPI Bento Cards */}
      <div className="ls-kpi-grid">
        {/* Card 1: High-Contrast Open Tasks */}
        <section className="ls-card ls-card-contrast" aria-label="열린 작업 요약">
          <div className="ls-card-head">
            <span className="ls-card-label">열린 작업</span>
            {lateTasks.length > 0 && (
              <span className="ls-pill-badge is-danger tabular">
                <AlertTriangle size={12} aria-hidden="true" />
                {lateTasks.length} 지연
              </span>
            )}
          </div>

          <div className="ls-open-body">
            <div className="ls-big-num tabular">{openTasks.length}</div>
            <div className="ls-urgent-list">
              {urgentTasks.length === 0 ? (
                <span className="ls-urgent-empty">열린 작업이 없습니다</span>
              ) : (
                urgentTasks.map((t) => {
                  const pm = t.project_id ? projectMap.get(t.project_id) : undefined;
                  const dotColor = projectColor(pm?.project, pm?.idx ?? 0);
                  const ld = lateDays(t, today);
                  return (
                    <div key={t.id} className="ls-urgent-row">
                      <span className="ls-dot" style={{ background: dotColor }} />
                      <span className="ls-urgent-title">{t.title}</span>
                      <span className={`ls-urgent-due tabular${ld > 0 ? ' is-late' : ''}`}>
                        {ld > 0 ? `${ld}일 지연` : t.due ? formatMonthDay(t.due) : '미정'}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="ls-seg-bar" aria-hidden="true">
            <span className="ls-bar-done" style={{ width: `${donePct}%` }} />
            <span className="ls-bar-doing" style={{ width: `${doingPct}%` }} />
            <span className="ls-bar-todo" style={{ width: `${todoPct}%` }} />
          </div>
          <div className="ls-seg-legend tabular">
            <span>완료 {doneTasks.length}</span>
            <span>진행 중 {doingTasks.length}</span>
            <span>예정 {todoTasks.length}</span>
          </div>
        </section>

        {/* Card 2: Booked This Week */}
        <section className="ls-card" aria-label="이번 주 배정 공수">
          <div className="ls-card-head">
            <span className="ls-card-label">이번 주 배정 공수</span>
          </div>
          <div className="ls-kpi-metric tabular">
            <strong>{totalBookedWeek}</strong>
            <span className="muted">/{weeklyCapacity} h</span>
          </div>

          <div className="ls-week-chart">
            <div className="ls-week-cap-line" title={`일일 기준 ${dailyCapacityLine} h`}>
              <span className="tabular">{dailyCapacityLine} h/일</span>
            </div>
            <div className="ls-week-bars">
              {dailyBooked.map((d) => {
                const maxScale = Math.max(dailyCapacityLine * 1.25, 10);
                const hPct = Math.min(100, Math.round((d.hours / maxScale) * 100));
                const isToday = d.iso === today;
                const isOver = d.hours > dailyCapacityLine;
                return (
                  <div key={d.iso} className="ls-week-col">
                    <span className="ls-week-val tabular">{Math.round(d.hours)}</span>
                    <div className="ls-week-bar-track">
                      <span
                        className={`ls-week-bar-fill${isToday ? ' is-today' : ''}${isOver ? ' is-over' : ''}`}
                        style={{ height: `${Math.max(8, hPct)}%` }}
                      />
                    </div>
                    <span className="ls-week-day">{d.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
          <div className="ls-card-foot tabular muted">팀 주간 가동률 {utilizationPct}%</div>
        </section>

        {/* Card 3: Projects On Track */}
        <section className="ls-card" aria-label="정상 진행 프로젝트">
          <div className="ls-card-head">
            <span className="ls-card-label">정상 진행 프로젝트</span>
          </div>
          <div className="ls-kpi-metric tabular">
            <strong>{onTrackCount}</strong>
            <span className="muted">/{activeProjects.length}</span>
          </div>

          <div className="ls-mini-proj-list">
            {projectHealth.length === 0 ? (
              <p className="muted" style={{ fontSize: '0.84rem', margin: '8px 0' }}>
                진행 중인 프로젝트가 없습니다.
              </p>
            ) : (
              projectHealth.slice(0, 4).map((h) => (
                <button
                  key={h.project.id}
                  type="button"
                  className="ls-mini-proj-row"
                  onClick={() => onOpenProject(h.project.id)}
                >
                  <span className="ls-mini-proj-name">{h.project.name}</span>
                  <span className="ls-mini-bar-track">
                    <span
                      className="ls-mini-bar-fill"
                      style={{
                        width: `${Math.max(6, h.pct)}%`,
                        background: h.hasLate ? 'var(--status-late)' : h.color,
                      }}
                    />
                  </span>
                  <span className="ls-mini-proj-pct tabular">{h.pct}%</span>
                </button>
              ))
            )}
          </div>
          <div className="ls-card-foot muted">
            {lateProjects.length > 0
              ? `${lateProjects[0].project.name} 등 ${lateProjects.length}개 프로젝트 지연 주의`
              : activeProjects.length > 0
                ? '모든 프로젝트가 일정대로 진행 중입니다'
                : '새 프로젝트를 만들어 일정을 시작하세요'}
          </div>
        </section>
      </div>

      {/* Main Gantt Chart */}
      <section className="ls-card ls-gantt-card" aria-label="메인 타임라인 간트 차트">
        <div className="ls-gantt-head">
          <div>
            <h3>타임라인</h3>
            <span className="muted tabular" style={{ fontSize: '0.8rem' }}>
              {formatMonthDay(windowStart)} – {formatMonthDay(windowEnd)} · {horizonWeeks}주
            </span>
          </div>

          <div className="ls-filter-chips" role="group" aria-label="담당자 필터">
            <button
              type="button"
              className={`ls-chip${selectedMemberId === null ? ' is-active' : ''}`}
              onClick={() => onSelectMemberId(null)}
            >
              전체
            </button>
            {members.map((m) => {
              const pal = pastelForId(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`ls-chip${selectedMemberId === m.id ? ' is-active' : ''}`}
                  onClick={() => onSelectMemberId(selectedMemberId === m.id ? null : m.id)}
                >
                  <span className="ls-avatar xs" style={{ background: pal.bg, color: pal.ink }}>
                    {initialsOf(m.display_name)}
                  </span>
                  <span>{m.display_name}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Date Axis */}
        <div className="ls-gantt-grid">
          <div className="ls-gantt-axis-row">
            <div className="ls-gantt-label-col muted">프로젝트 / 작업</div>
            <div className="ls-gantt-track-col">
              {axisTicks.map((tk) => (
                <span
                  key={tk.iso}
                  className="ls-axis-tick tabular"
                  style={{ left: `${tk.leftPct}%` }}
                >
                  {tk.label}
                </span>
              ))}
              <span
                className="ls-today-pill tabular"
                style={{ left: `${todayOffsetPct}%` }}
                title="오늘"
              >
                오늘
              </span>
            </div>
          </div>

          {/* Project Groups */}
          {activeProjects.length === 0 && filteredTasks.length === 0 ? (
            <div className="ls-empty-box">
              <p className="muted">아직 등록된 프로젝트나 일정 작업이 없습니다.</p>
              <button type="button" className="ls-btn-primary" onClick={() => onOpenNewTask()}>
                <Plus size={14} aria-hidden="true" /> 첫 작업 만들기
              </button>
            </div>
          ) : (
            <>
              {activeProjects.map((proj, pIdx) => {
                const color = projectColor(proj, pIdx);
                const pTasks = filteredTasks.filter((t) => t.project_id === proj.id);
                const doneCnt = pTasks.filter((t) => t.status === 'done').length;
                const shipOffset = proj.target_ship_date
                  ? (daysBetween(windowStart, proj.target_ship_date) / totalDays) * 100
                  : null;
                const spanDays =
                  proj.start_date && proj.target_ship_date
                    ? Math.max(1, daysBetween(proj.start_date, proj.target_ship_date))
                    : null;

                return (
                  <div key={proj.id} className="ls-gantt-group">
                    <div className="ls-gantt-row is-project-row">
                      <div className="ls-gantt-label-col">
                        <button
                          type="button"
                          className="ls-proj-link-btn"
                          onClick={() => onOpenProject(proj.id)}
                        >
                          <span className="ls-dot" style={{ background: color }} />
                          <span className="ls-proj-link-text">
                            <strong>{proj.name}</strong>
                            {proj.client && <small className="muted">{proj.client}</small>}
                          </span>
                        </button>
                      </div>
                      <div className="ls-gantt-track-col">
                        <span className="ls-today-line" style={{ left: `${todayOffsetPct}%` }} />
                        <span className="ls-proj-meta-inline tabular muted">
                          {doneCnt}/{pTasks.length} 완료
                          {spanDays ? ` · ${spanDays}일` : ''}
                        </span>
                        {shipOffset !== null && shipOffset >= 0 && shipOffset <= 100 && (
                          <span
                            className="ls-milestone-diamond"
                            style={{ left: `${shipOffset}%`, borderColor: color }}
                            title={`목표 출시: ${formatMonthDay(proj.target_ship_date)}`}
                          />
                        )}
                      </div>
                    </div>

                    {pTasks.map((t) => {
                      const span = taskSpan(t, today);
                      const rawLeft = (daysBetween(windowStart, span.start) / totalDays) * 100;
                      const rawRight =
                        ((daysBetween(windowStart, span.end) + 1) / totalDays) * 100;
                      const left = Math.max(0, Math.min(96, rawLeft));
                      const width = Math.max(4, Math.min(100 - left, rawRight - left));
                      const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
                      const pal = assignee ? pastelForId(assignee.id) : null;
                      const ld = lateDays(t, today);

                      return (
                        <div key={t.id} className="ls-gantt-row is-task-row">
                          <div className="ls-gantt-label-col ls-gantt-task-name">{t.title}</div>
                          <div className="ls-gantt-track-col">
                            <span
                              className="ls-today-line"
                              style={{ left: `${todayOffsetPct}%` }}
                            />
                            <div
                              className={`ls-gantt-bar is-${t.status}${ld > 0 ? ' is-late' : ''}`}
                              style={
                                {
                                  left: `${left}%`,
                                  width: `${width}%`,
                                  '--bar-color': color,
                                } as React.CSSProperties
                              }
                              title={`${t.title} (${formatMonthDay(span.start)} ~ ${formatMonthDay(span.end)})`}
                            >
                              {assignee && pal && (
                                <span
                                  className="ls-avatar xxs"
                                  style={{ background: pal.bg, color: pal.ink }}
                                >
                                  {initialsOf(assignee.display_name)}
                                </span>
                              )}
                              <span className="ls-gantt-bar-label">{t.title}</span>
                              <span className="ls-gantt-shift-controls">
                                <button
                                  type="button"
                                  aria-label={`${t.title} 하루 앞당기기`}
                                  title="하루 앞당기기"
                                  onClick={() => onShiftTask(t, -1)}
                                >
                                  <ChevronLeft size={12} />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`${t.title} 하루 미루기`}
                                  title="하루 미루기"
                                  onClick={() => onShiftTask(t, 1)}
                                >
                                  <ChevronRight size={12} />
                                </button>
                              </span>
                            </div>
                            {ld > 0 && (
                              <span
                                className="ls-gantt-late-tag tabular"
                                style={{ left: `${Math.min(92, left + width + 1)}%` }}
                              >
                                {ld}일 지연
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {/* Server-level unassigned project tasks */}
              {filteredTasks.some((t) => !t.project_id) && (
                <div className="ls-gantt-group">
                  <div className="ls-gantt-row is-project-row">
                    <div className="ls-gantt-label-col">
                      <span className="ls-dot" style={{ background: '#5B8DEF' }} />
                      <strong>서버 공통 작업</strong>
                    </div>
                    <div className="ls-gantt-track-col">
                      <span className="ls-today-line" style={{ left: `${todayOffsetPct}%` }} />
                    </div>
                  </div>
                  {filteredTasks
                    .filter((t) => !t.project_id)
                    .map((t) => {
                      const span = taskSpan(t, today);
                      const left = Math.max(
                        0,
                        Math.min(96, (daysBetween(windowStart, span.start) / totalDays) * 100),
                      );
                      const width = Math.max(
                        4,
                        Math.min(
                          100 - left,
                          ((daysBetween(windowStart, span.end) + 1) / totalDays) * 100 - left,
                        ),
                      );
                      const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
                      const pal = assignee ? pastelForId(assignee.id) : null;
                      return (
                        <div key={t.id} className="ls-gantt-row is-task-row">
                          <div className="ls-gantt-label-col ls-gantt-task-name">{t.title}</div>
                          <div className="ls-gantt-track-col">
                            <span
                              className="ls-today-line"
                              style={{ left: `${todayOffsetPct}%` }}
                            />
                            <div
                              className={`ls-gantt-bar is-${t.status}`}
                              style={
                                {
                                  left: `${left}%`,
                                  width: `${width}%`,
                                  '--bar-color': '#5B8DEF',
                                } as React.CSSProperties
                              }
                            >
                              {assignee && pal && (
                                <span
                                  className="ls-avatar xxs"
                                  style={{ background: pal.bg, color: pal.ink }}
                                >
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
                        </div>
                      );
                    })}
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* Bottom 2-Column Bento Widgets */}
      <div className="ls-bottom-grid">
        {/* Due This Week */}
        <section className="ls-card" aria-label="이번 주 마감 작업">
          <div className="ls-card-head">
            <h3>이번 주 마감</h3>
            <span className="muted tabular" style={{ fontSize: '0.8rem' }}>
              {dueThisWeek.length}건
            </span>
          </div>
          {dueThisWeek.length === 0 ? (
            <p className="muted" style={{ fontSize: '0.88rem', margin: '8px 0' }}>
              이번 주 마감 예정인 작업이 없습니다.
            </p>
          ) : (
            <div className="ls-due-list">
              {dueThisWeek.map((t) => {
                const ld = lateDays(t, today);
                const dueDate = t.due ?? today;
                const dayNum = dueDate.slice(8, 10);
                const pm = t.project_id ? projectMap.get(t.project_id)?.project : null;
                const assignee = t.assignee_id ? memberMap.get(t.assignee_id) : null;
                const pal = assignee ? pastelForId(assignee.id) : null;
                return (
                  <div key={t.id} className="ls-due-row">
                    <div className={`ls-cal-chip tabular${ld > 0 ? ' is-late' : ''}`}>
                      <small>{formatWeekdayShort(dueDate)}</small>
                      <strong>{Number(dayNum)}</strong>
                    </div>
                    <div className="ls-due-meta">
                      <strong>{t.title}</strong>
                      <span className="muted">
                        {pm ? pm.name : '서버 공통'} ·{' '}
                        {t.status === 'doing' ? '진행 중' : '할 일'}
                      </span>
                    </div>
                    {ld > 0 && <span className="ls-late-pill tabular">{ld}일 지연</span>}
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
                );
              })}
            </div>
          )}
        </section>

        {/* Team Load This Week */}
        <section className="ls-card" aria-label="이번 주 팀 부하">
          <div className="ls-card-head">
            <h3>이번 주 팀 부하</h3>
            <span className="muted tabular" style={{ fontSize: '0.8rem' }}>
              {totalBookedWeek}/{weeklyCapacity} h
            </span>
          </div>
          <div className="ls-load-list">
            {memberLoads.map(({ member, cap, booked, over }) => {
              const pal = pastelForId(member.id);
              const pct = cap > 0 ? Math.min(100, Math.round((booked / cap) * 100)) : 0;
              return (
                <div key={member.id} className="ls-load-row">
                  <span className="ls-avatar sm" style={{ background: pal.bg, color: pal.ink }}>
                    {initialsOf(member.display_name)}
                  </span>
                  <div className="ls-load-name">
                    <strong>{member.display_name}</strong>
                    <small className="muted">{member.role_title || '멤버'}</small>
                  </div>
                  <div className="ls-load-bar-track">
                    <span
                      className={`ls-load-bar-fill${over ? ' is-over' : ''}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className={`ls-load-hours tabular${over ? ' is-over' : ''}`}>
                    {booked}/{cap} h
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
