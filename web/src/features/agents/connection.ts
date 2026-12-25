/** A connection's fixed lifetime, chosen when it is made. 0 = until disconnected. */
export const LIFETIMES = [
  { days: 30, label: '30일 (기본)' },
  { days: 90, label: '90일' },
  { days: 180, label: '반년 (180일)' },
  { days: 365, label: '1년 (365일)' },
  { days: 0, label: '무제한' },
] as const;

export const UNLIMITED_NOTE = '직접 끊기 전까지 유효합니다.';

export interface AgentConnection {
  id: string;
  /** null: made before lifetimes existed; it expires after 30 days without use. */
  lifetime_days: number | null;
  expires_at: string | null;
  expired: boolean;
}

const date = (value: string) =>
  new Date(value).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' });

export function connectionLabel(c: AgentConnection | null | undefined): string {
  if (!c) return '연결 없음';
  if (c.lifetime_days === 0) return '직접 끊기 전까지 유효';
  if (!c.expires_at) return '연결됨';
  if (c.expired) return '만료됨 — 다시 연결하세요';
  if (c.lifetime_days === null)
    return `30일 동안 사용하지 않으면 만료 (기존 연결, 현재 ${date(c.expires_at)})`;
  return `${date(c.expires_at)} 만료`;
}
