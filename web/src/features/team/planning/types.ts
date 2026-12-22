export type Visibility = 'restricted' | 'server_all';
export type TaskStatus = 'todo' | 'doing' | 'done';
export type TaskPriority = 'high' | 'medium' | 'low';

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface PlanningMember {
  id: string;
  username: string;
  display_name: string;
  role_title?: string;
  daily_capacity_hours?: number;
}

export interface PlanningProject {
  id: string;
  name: string;
  visibility: Visibility;
  quota: number;
  member_ids: string[];
  archived: boolean;
  color?: string;
  client?: string;
  lead_id?: string | null;
  start_date?: string | null;
  target_ship_date?: string | null;
}

export interface PlanningTask {
  id: string;
  title: string;
  channel_id: string | null;
  message_id: string | null;
  project_id?: string | null;
  assignee_id: string | null;
  start_date?: string | null;
  due: string | null;
  status: TaskStatus;
  priority?: TaskPriority;
  weekly_hours?: number;
  checklist?: ChecklistItem[];
  comment_count?: number;
  completed_at?: string | null;
  decision: boolean;
}

export interface ActivityItem {
  id: string;
  project_id: string | null;
  task_id: string | null;
  actor_id: string;
  actor_name: string;
  action: string;
  summary: string;
  created_at: string;
}

export const PROJECT_COLORS = [
  { hex: '#E86A4A', label: '코랄' },
  { hex: '#5B8DEF', label: '블루' },
  { hex: '#4CC38A', label: '민트' },
  { hex: '#E07A9A', label: '로즈' },
] as const;

export const PASTEL_AVATARS = [
  { bg: '#F7D9C4', ink: '#6B3418' },
  { bg: '#D6E4FF', ink: '#1D3E7A' },
  { bg: '#D3F4E2', ink: '#185A3A' },
  { bg: '#F9D8E6', ink: '#732649' },
  { bg: '#F6E7B8', ink: '#664B0C' },
  { bg: '#E3D9FB', ink: '#432B7A' },
] as const;

export function pastelForId(id: string) {
  let acc = 0;
  for (let i = 0; i < id.length; i += 1) {
    acc = (acc * 31 + id.charCodeAt(i)) % PASTEL_AVATARS.length;
  }
  return PASTEL_AVATARS[acc];
}

export function initialsOf(name: string): string {
  const t = name.trim();
  if (!t) return 'U';
  const parts = t.split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return t.slice(0, 2).toUpperCase();
}

export function projectColor(p: PlanningProject | undefined | null, idx = 0): string {
  if (p?.color && /^#[0-9A-Fa-f]{6}$/.test(p.color)) return p.color;
  return PROJECT_COLORS[idx % PROJECT_COLORS.length].hex;
}

export function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseIsoDate(iso: string | null | undefined): Date | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addDaysIso(iso: string, delta: number): string {
  const base = parseIsoDate(iso) ?? new Date();
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta);
  return toIsoDate(next);
}

export function daysBetween(aIso: string, bIso: string): number {
  const a = parseIsoDate(aIso);
  const b = parseIsoDate(bIso);
  if (!a || !b) return 0;
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

export function mondayOfWeek(refIso = todayIso()): string {
  const d = parseIsoDate(refIso) ?? new Date();
  const day = d.getDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  return toIsoDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff));
}

export function nextWorkdays(count = 10, startIso = mondayOfWeek()): string[] {
  const out: string[] = [];
  let cur = startIso;
  while (out.length < count) {
    const d = parseIsoDate(cur)!;
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) out.push(cur);
    cur = addDaysIso(cur, 1);
  }
  return out;
}

export function isTaskLate(t: PlanningTask, refIso = todayIso()): boolean {
  if (t.status === 'done' || !t.due) return false;
  return t.due < refIso;
}

export function lateDays(t: PlanningTask, refIso = todayIso()): number {
  if (!isTaskLate(t, refIso) || !t.due) return 0;
  return Math.max(1, daysBetween(t.due, refIso));
}

export function taskSpan(t: PlanningTask, refIso = todayIso()): { start: string; end: string } {
  if (t.start_date && t.due) {
    return t.start_date <= t.due
      ? { start: t.start_date, end: t.due }
      : { start: t.due, end: t.start_date };
  }
  if (t.due) {
    return { start: addDaysIso(t.due, -4), end: t.due };
  }
  if (t.start_date) {
    return { start: t.start_date, end: addDaysIso(t.start_date, 4) };
  }
  return { start: refIso, end: addDaysIso(refIso, 4) };
}

export function formatMonthDay(iso: string | null | undefined): string {
  const d = parseIsoDate(iso);
  if (!d) return '미정';
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}

export function formatWeekdayShort(iso: string): string {
  const d = parseIsoDate(iso);
  if (!d) return '';
  const names = ['일', '월', '화', '수', '목', '금', '토'];
  return names[d.getDay()];
}

export function dailyHoursForTaskOnDate(t: PlanningTask, dateIso: string): number {
  if (t.status === 'done') return 0;
  const span = taskSpan(t);
  if (dateIso < span.start || dateIso > span.end) return 0;
  const wh = Number(t.weekly_hours ?? 8);
  if (wh <= 0) return 0;
  return Math.round((wh / 5) * 10) / 10;
}

export function formatRelativeTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return '방금 전';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}시간 전`;
  return `${Math.floor(diffSec / 86400)}일 전`;
}
