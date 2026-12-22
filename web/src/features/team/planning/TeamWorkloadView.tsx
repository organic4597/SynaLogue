import { useMemo, useState } from 'react';
import { ArrowRight, Check, Copy, Pencil, UserPlus } from 'lucide-react';
import {
  dailyHoursForTaskOnDate,
  formatMonthDay,
  formatWeekdayShort,
  initialsOf,
  isTaskLate,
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

export function TeamWorkloadView({
  meId,
  isOwner,
  members,
  projects,
  tasks,
  inviteCode,
  copiedCode,
  busyKey,
  onCreateInvite,
  onCopyInvite,
  onUpdateMemberProfile,
  onShowOnTimeline,
}: {
  meId: string;
  isOwner: boolean;
  members: PlanningMember[];
  projects: PlanningProject[];
  tasks: PlanningTask[];
  inviteCode: string | null;
  copiedCode: boolean;
  busyKey: string | null;
  onCreateInvite: () => void;
  onCopyInvite: () => void;
  onUpdateMemberProfile: (userId: string, roleTitle: string, dailyHours: number) => Promise<void>;
  onShowOnTimeline: (memberId: string) => void;
}) {
  const today = todayIso();
  const weekMon = mondayOfWeek(today);
  const workdays10 = useMemo(() => nextWorkdays(10, weekMon), [weekMon]);
  const workdays5 = useMemo(() => workdays10.slice(0, 5), [workdays10]);

  const [selectedCell, setSelectedCell] = useState<{ memberId: string; dateIso: string } | null>(
    null,
  );
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [editRole, setEditRole] = useState('');
  const [editDaily, setEditDaily] = useState('8');

  const projectMap = useMemo(() => {
    const m = new Map<string, { project: PlanningProject; idx: number }>();
    projects.forEach((p, idx) => m.set(p.id, { project: p, idx }));
    return m;
  }, [projects]);

  const openTasks = useMemo(() => tasks.filter((t) => t.status !== 'done'), [tasks]);

  const memberStats = useMemo(() => {
    return members.map((m) => {
      const dailyCap = Number(m.daily_capacity_hours ?? 8);
      const weeklyCap = Math.round(dailyCap * 5);
      const mOpen = openTasks.filter((t) => t.assignee_id === m.id);
      const lateCnt = mOpen.filter((t) => isTaskLate(t, today)).length;
      const cells = workdays10.map((d) => {
        const taskSlices = mOpen
          .map((t) => ({ task: t, hours: dailyHoursForTaskOnDate(t, d) }))
          .filter((s) => s.hours > 0);
        const total = Math.round(taskSlices.reduce((s, x) => s + x.hours, 0) * 10) / 10;
        const ratio = dailyCap > 0 ? total / dailyCap : 0;
        const level: 'free' | 'light' | 'good' | 'over' =
          total === 0 ? 'free' : ratio > 1.0 ? 'over' : ratio >= 0.6 ? 'good' : 'light';
        return { dateIso: d, total, level, taskSlices };
      });
      const bookedWeek = Math.round(
        workdays5.reduce((sum, _d, idx) => sum + cells[idx].total, 0),
      );
      return {
        member: m,
        dailyCap,
        weeklyCap,
        bookedWeek,
        over: bookedWeek > weeklyCap,
        overHours: Math.max(0, bookedWeek - weeklyCap),
        openTasks: mOpen,
        lateCnt,
        cells,
      };
    });
  }, [members, openTasks, workdays10, workdays5, today]);

  const totalWeeklyCap = memberStats.reduce((s, m) => s + m.weeklyCap, 0);
  const totalWeeklyBooked = memberStats.reduce((s, m) => s + m.bookedWeek, 0);
  const overloadedMembers = memberStats.filter((m) => m.over);

  // Auto-pick first overloaded or busiest cell for drilldown if none selected
  const activeDrill = useMemo(() => {
    if (selectedCell) {
      const ms = memberStats.find((x) => x.member.id === selectedCell.memberId);
      const cell = ms?.cells.find((c) => c.dateIso === selectedCell.dateIso);
      if (ms && cell) return { ms, cell };
    }
    for (const ms of memberStats) {
      const overCell = ms.cells.find((c) => c.level === 'over');
      if (overCell) return { ms, cell: overCell };
    }
    for (const ms of memberStats) {
      const busyCell = ms.cells.find((c) => c.total > 0);
      if (busyCell) return { ms, cell: busyCell };
    }
    return null;
  }, [selectedCell, memberStats]);

  async function saveMemberEdit(uid: string) {
    const parsed = Number(editDaily);
    if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 24) return;
    await onUpdateMemberProfile(uid, editRole.trim() || '멤버', parsed);
    setEditingMemberId(null);
  }

  return (
    <div className="ls-stack" data-planning-view="team-workload">
      {/* Header */}
      <div className="ls-page-head">
        <div>
          <h2 className="ls-hero-greeting">팀 리소스</h2>
          <p className="ls-hero-sub tabular">
            {members.length}명 · 이번 주 {totalWeeklyBooked}/{totalWeeklyCap} h 배정
            {overloadedMembers.length > 0 && (
              <span className="ls-late-text">
                {' '}
                · {overloadedMembers.map((m) => m.member.display_name).join(', ')} 초과
              </span>
            )}
          </p>
        </div>

        <div className="ls-head-controls">
          {isOwner && (
            <button
              type="button"
              className="ls-btn-ghost"
              disabled={busyKey === 'create-invite'}
              onClick={onCreateInvite}
            >
              <UserPlus size={14} aria-hidden="true" />
              {busyKey === 'create-invite' ? '생성 중...' : '1회용 초대 코드 생성'}
            </button>
          )}
        </div>
      </div>

      {inviteCode && (
        <div className="ls-card ls-invite-bar">
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <span className="muted">생성된 1회용 초대 코드:</span>
            <code className="ls-invite-code">{inviteCode}</code>
            <button type="button" className="ls-btn-ghost" onClick={onCopyInvite}>
              {copiedCode ? <Check size={13} /> : <Copy size={13} />}
              {copiedCode ? '복사됨' : '코드 복사'}
            </button>
          </div>
        </div>
      )}

      {/* 2-Week Resource Heatmap */}
      <section className="ls-card ls-heatmap-card" aria-label="향후 2주간 팀 부하 히트맵">
        <div className="ls-card-head">
          <div>
            <h3>향후 2주간 부하</h3>
            <span className="muted" style={{ fontSize: '0.8rem' }}>
              각 팀원의 일일 기준 근무시간 대비 배정 공수
            </span>
          </div>
          <div className="ls-heat-legend">
            <span className="muted">여유</span>
            <span className="ls-heat-swatch is-free" />
            <span className="ls-heat-swatch is-light" />
            <span className="ls-heat-swatch is-good" />
            <span className="ls-heat-swatch is-over" />
            <span className="muted">초과</span>
          </div>
        </div>

        <div className="ls-heatmap-scroll">
          <div className="ls-heatmap-grid">
            <div className="ls-heat-header-row">
              <div className="ls-heat-member-col" />
              {workdays10.map((d) => {
                const isToday = d === today;
                return (
                  <div key={d} className={`ls-heat-day-col tabular${isToday ? ' is-today' : ''}`}>
                    <small>{formatWeekdayShort(d)}</small>
                    <strong>{Number(d.slice(8, 10))}</strong>
                  </div>
                );
              })}
            </div>

            {memberStats.map((ms) => {
              const pal = pastelForId(ms.member.id);
              return (
                <div key={ms.member.id} className="ls-heat-row">
                  <div className="ls-heat-member-col">
                    <span className="ls-avatar sm" style={{ background: pal.bg, color: pal.ink }}>
                      {initialsOf(ms.member.display_name)}
                    </span>
                    <div className="ls-heat-member-meta">
                      <strong>{ms.member.display_name}</strong>
                      <small className="muted tabular">{ms.dailyCap} h/일</small>
                    </div>
                  </div>
                  {ms.cells.map((cell) => {
                    const isSelected =
                      activeDrill?.ms.member.id === ms.member.id &&
                      activeDrill?.cell.dateIso === cell.dateIso;
                    return (
                      <button
                        key={cell.dateIso}
                        type="button"
                        className={`ls-heat-cell is-${cell.level}${isSelected ? ' is-selected' : ''} tabular`}
                        aria-label={`${ms.member.display_name} ${formatMonthDay(cell.dateIso)} ${cell.total}시간`}
                        onClick={() =>
                          setSelectedCell({ memberId: ms.member.id, dateIso: cell.dateIso })
                        }
                      >
                        {cell.total > 0 ? Math.round(cell.total) : ''}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>

        {/* Cell Drilldown Panel */}
        {activeDrill && (
          <div className="ls-drilldown" aria-label="일별 업무 배정 상세">
            <div className="ls-drilldown-head">
              {(() => {
                const pal = pastelForId(activeDrill.ms.member.id);
                const overAmt = Math.round((activeDrill.cell.total - activeDrill.ms.dailyCap) * 10) / 10;
                return (
                  <>
                    <span className="ls-avatar sm" style={{ background: pal.bg, color: pal.ink }}>
                      {initialsOf(activeDrill.ms.member.display_name)}
                    </span>
                    <div>
                      <strong>
                        {activeDrill.ms.member.display_name} · {formatWeekdayShort(activeDrill.cell.dateIso)}{' '}
                        {formatMonthDay(activeDrill.cell.dateIso)}
                      </strong>
                      <div className={`tabular${overAmt > 0 ? ' ls-late-text' : ' muted'}`} style={{ fontSize: '0.82rem' }}>
                        {activeDrill.cell.total} / {activeDrill.ms.dailyCap} h
                        {overAmt > 0 ? ` · ${overAmt} h 초과` : ' · 적정 범위'}
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>

            {activeDrill.cell.taskSlices.length === 0 ? (
              <p className="muted" style={{ fontSize: '0.84rem', margin: '6px 0 0' }}>
                이 날짜에 배정된 작업이 없습니다.
              </p>
            ) : (
              <div className="ls-drilldown-tasks">
                {activeDrill.cell.taskSlices.map(({ task, hours }) => {
                  const pm = task.project_id ? projectMap.get(task.project_id) : undefined;
                  const color = projectColor(pm?.project, pm?.idx ?? 0);
                  const sp = taskSpan(task, today);
                  const pct = Math.min(100, Math.round((hours / Math.max(activeDrill.ms.dailyCap, 1)) * 100));
                  return (
                    <div key={task.id} className="ls-drilldown-row">
                      <span className="ls-dot" style={{ background: color }} />
                      <div className="ls-drilldown-info">
                        <strong>{task.title}</strong>
                        <small className="muted tabular">
                          {pm?.project.name ?? '서버 공통'} · {formatMonthDay(sp.start)} –{' '}
                          {formatMonthDay(sp.end)}
                        </small>
                      </div>
                      <span className="tabular" style={{ fontWeight: 620 }}>
                        {hours} h
                      </span>
                      <span className="ls-drilldown-bar">
                        <span style={{ width: `${pct}%`, background: color }} />
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3-Column Team Member Summary Cards */}
      <div className="ls-member-cards-grid">
        {memberStats.map((ms) => {
          const pal = pastelForId(ms.member.id);
          const pct = ms.weeklyCap > 0 ? Math.min(100, Math.round((ms.bookedWeek / ms.weeklyCap) * 100)) : 0;
          const canEdit = isOwner || ms.member.id === meId;
          const isEditing = editingMemberId === ms.member.id;

          return (
            <section key={ms.member.id} className="ls-card ls-member-card">
              <div className="ls-member-card-head">
                <div className="row" style={{ gap: 10 }}>
                  <span className="ls-avatar md" style={{ background: pal.bg, color: pal.ink }}>
                    {initialsOf(ms.member.display_name)}
                  </span>
                  <div>
                    <strong>{ms.member.display_name}</strong>
                    <div className="muted" style={{ fontSize: '0.8rem' }}>
                      {ms.member.role_title || '멤버'}
                    </div>
                  </div>
                </div>
                <div className={`ls-member-hours tabular${ms.over ? ' is-over' : ''}`}>
                  <strong>{ms.bookedWeek}</strong>
                  <span className="muted">/{ms.weeklyCap} h</span>
                </div>
              </div>

              <div className="ls-load-bar-track is-tall">
                <span
                  className={`ls-load-bar-fill${ms.over ? ' is-over' : ''}`}
                  style={{ width: `${pct}%` }}
                />
              </div>

              <div className="ls-member-sub tabular muted">
                열린 작업 {ms.openTasks.length}건
                {ms.overHours > 0 && <span className="ls-late-text"> · {ms.overHours} h 초과</span>}
                {ms.lateCnt > 0 && <span className="ls-late-text"> · {ms.lateCnt}건 지연</span>}
              </div>

              <div className="ls-member-task-chips">
                {ms.openTasks.slice(0, 4).map((t) => {
                  const pm = t.project_id ? projectMap.get(t.project_id) : undefined;
                  const color = projectColor(pm?.project, pm?.idx ?? 0);
                  return (
                    <span key={t.id} className="ls-task-tag">
                      <span className="ls-dot xs" style={{ background: color }} />
                      <span>{t.title}</span>
                    </span>
                  );
                })}
                {ms.openTasks.length === 0 && (
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    배정된 열린 작업 없음
                  </span>
                )}
              </div>

              {isEditing && (
                <form
                  className="ls-member-edit-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveMemberEdit(ms.member.id);
                  }}
                >
                  <label>
                    직무
                    <input
                      type="text"
                      value={editRole}
                      maxLength={60}
                      onChange={(e) => setEditRole(e.target.value)}
                      placeholder="예: 디자이너, 개발자"
                    />
                  </label>
                  <label>
                    일일 기준 근무시간 (h)
                    <input
                      type="number"
                      step="0.5"
                      min="0.5"
                      max="24"
                      value={editDaily}
                      onChange={(e) => setEditDaily(e.target.value)}
                    />
                  </label>
                  <div className="row" style={{ gap: 6 }}>
                    <button type="submit" className="ls-btn-primary">
                      저장
                    </button>
                    <button
                      type="button"
                      className="ls-btn-ghost"
                      onClick={() => setEditingMemberId(null)}
                    >
                      취소
                    </button>
                  </div>
                </form>
              )}

              <div className="ls-member-card-foot">
                <button
                  type="button"
                  className="ls-inline-link"
                  onClick={() => onShowOnTimeline(ms.member.id)}
                >
                  <span>타임라인에서 보기</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </button>
                {canEdit && !isEditing && (
                  <button
                    type="button"
                    className="ls-icon-mini"
                    aria-label={`${ms.member.display_name} 근무시간 설정`}
                    title="직무 및 일일 근무시간 설정"
                    onClick={() => {
                      setEditingMemberId(ms.member.id);
                      setEditRole(ms.member.role_title || '멤버');
                      setEditDaily(String(ms.dailyCap));
                    }}
                  >
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
