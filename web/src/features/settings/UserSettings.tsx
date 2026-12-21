import { lazy, Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bot, Laptop, LogOut, Palette, Shield, User } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { api, type Me, type UserPreferences } from '../../lib/api';
import { useColorMode } from '../../app/ThemeContext';
import './UserSettings.css';

const AccountDelete = lazy(() => import('../security/AccountDelete'));
const MyAgentsPage = lazy(() => import('../agents/MyAgentsPage'));

interface ProfileData {
  id: string;
  email: string;
  username: string;
  display_name: string;
  bio: string;
  avatar_color: string;
  quota: number;
  used: number;
}

interface SessionItem {
  id: string;
  client_label: string;
  created_at: string;
  expires_at: string;
  current: boolean;
}

interface SettingsPayload {
  profile: ProfileData;
  preferences: UserPreferences;
  sessions: SessionItem[];
}

const AVATAR_COLORS: Array<{ id: string; label: string; swatch: string }> = [
  { id: 'blue', label: '블루', swatch: '#2563eb' },
  { id: 'indigo', label: '인디고', swatch: '#4f46e5' },
  { id: 'emerald', label: '에메랄드', swatch: '#059669' },
  { id: 'amber', label: '앰버', swatch: '#d97706' },
  { id: 'rose', label: '로즈', swatch: '#e11d48' },
  { id: 'slate', label: '슬레이트', swatch: '#475569' },
];

type TabKey = 'profile' | 'appearance' | 'security' | 'agents';

function formatDt(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function UserSettings({ me }: { me: Me }) {
  const { setPreference } = useColorMode();
  const [tab, setTab] = useState<TabKey>('profile');
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Profile form state
  const [displayName, setDisplayName] = useState(me.display_name);
  const [bio, setBio] = useState(me.bio ?? '');
  const [avatarColor, setAvatarColor] = useState(me.avatar_color ?? 'blue');

  // Preferences form state
  const [themePref, setThemePref] = useState<UserPreferences['theme']>(
    me.preferences?.theme ?? 'light',
  );
  const [density, setDensity] = useState<UserPreferences['density']>(
    me.preferences?.density ?? 'comfortable',
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    me.preferences?.sidebar_collapsed ?? false,
  );
  const [notifyMentions, setNotifyMentions] = useState<boolean>(
    me.preferences?.notify_mentions ?? true,
  );
  const [notifyHandoffs, setNotifyHandoffs] = useState<boolean>(
    me.preferences?.notify_handoffs ?? true,
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const payload = await api<SettingsPayload>('/me/settings');
      setData(payload);
      setDisplayName(payload.profile.display_name);
      setBio(payload.profile.bio ?? '');
      setAvatarColor(payload.profile.avatar_color ?? 'blue');
      setThemePref(payload.preferences.theme);
      setDensity(payload.preferences.density);
      setSidebarCollapsed(payload.preferences.sidebar_collapsed);
      setNotifyMentions(payload.preferences.notify_mentions);
      setNotifyHandoffs(payload.preferences.notify_handoffs);
    } catch (e) {
      setError(e instanceof Error ? e.message : '사용자 설정을 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveProfile(e: FormEvent) {
    e.preventDefault();
    if (saving || !displayName.trim()) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api('/me/profile', 'PATCH', {
        display_name: displayName.trim(),
        bio: bio.trim(),
        avatar_color: avatarColor,
      });
      setNotice('프로필 정보를 저장했습니다. 웹과 데스크톱 앱에 동일하게 적용됩니다.');
      await load();
      window.dispatchEvent(new Event('profile-updated'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '프로필 저장에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  }

  async function savePreferences(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await api<UserPreferences>('/me/preferences', 'PATCH', {
        theme: themePref,
        density,
        sidebar_collapsed: sidebarCollapsed,
        notify_mentions: notifyMentions,
        notify_handoffs: notifyHandoffs,
      });
      setPreference(updated.theme);
      document.documentElement.dataset.density = updated.density;
      setNotice('사용자 환경설정을 서버에 저장했습니다.');
      await load();
      window.dispatchEvent(new Event('profile-updated'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '환경설정 저장에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  }

  async function revokeOneSession(sid: string) {
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api(`/me/sessions/${sid}`, 'DELETE');
      setNotice('선택한 기기 세션을 원격 로그아웃했습니다.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '세션 종료에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  }

  async function revokeOthers() {
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api<{ revoked_count: number }>('/me/sessions/revoke-others', 'POST', {});
      setNotice(`다른 기기 세션 ${res.revoked_count}건을 모두 로그아웃했습니다.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '다른 기기 로그아웃에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  }

  const sessions = data?.sessions ?? [];
  const otherSessionsCount = sessions.filter((s) => !s.current).length;
  const activeSwatch =
    AVATAR_COLORS.find((c) => c.id === avatarColor)?.swatch ?? AVATAR_COLORS[0].swatch;

  return (
    <section className="stack user-settings-page" aria-labelledby="user-settings-title">
      <header className="stack" style={{ gap: 4 }}>
        <h1 id="user-settings-title" style={{ margin: 0, fontSize: '1.35rem' }}>
          사용자 설정
        </h1>
        <small className="muted">
          모든 프로필·화면·세션 설정은 브라우저가 아닌 계정에 저장되어 웹과 데스크톱 앱에서 동일하게 유지됩니다.
        </small>
      </header>

      <div role="tablist" aria-label="사용자 설정 항목" className="row user-settings-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'profile'}
          className={tab === 'profile' ? 'selected' : 'ghost'}
          onClick={() => setTab('profile')}
        >
          <User size={14} aria-hidden="true" /> 프로필
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'appearance'}
          className={tab === 'appearance' ? 'selected' : 'ghost'}
          onClick={() => setTab('appearance')}
        >
          <Palette size={14} aria-hidden="true" /> 화면 · 알림
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'security'}
          className={tab === 'security' ? 'selected' : 'ghost'}
          onClick={() => setTab('security')}
        >
          <Shield size={14} aria-hidden="true" /> 보안 · 활성 세션 ({sessions.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'agents'}
          className={tab === 'agents' ? 'selected' : 'ghost'}
          onClick={() => setTab('agents')}
        >
          <Bot size={14} aria-hidden="true" /> 내 에이전트
        </button>
      </div>

      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}

      {loading && !data ? (
        <p className="muted">설정을 불러오는 중…</p>
      ) : (
        <>
          {tab === 'profile' && (
            <form className="panel stack user-settings-card" onSubmit={(e) => void saveProfile(e)}>
              <div className="row" style={{ gap: 14 }}>
                <span
                  className="settings-avatar-preview"
                  style={{ background: activeSwatch }}
                  aria-hidden="true"
                >
                  {(displayName || me.username || 'U').slice(0, 1).toUpperCase()}
                </span>
                <div className="stack" style={{ gap: 2 }}>
                  <strong>{displayName || me.display_name}</strong>
                  <small className="muted">
                    @{data?.profile.username ?? me.username} · {data?.profile.email ?? me.email}
                  </small>
                </div>
              </div>

              <label>
                표시 이름
                <input
                  required
                  maxLength={60}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>

              <label>
                자기소개 (역할·담당 업무 등, 최대 280자)
                <textarea
                  rows={3}
                  maxLength={280}
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  placeholder="예: 백엔드 아키텍처 담당 · 에이전트 협업 워크플로 운영"
                />
              </label>

              <fieldset className="agent-scope-set">
                <legend>아바타 색상</legend>
                <div className="row" style={{ gap: 8 }}>
                  {AVATAR_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`avatar-swatch-btn${avatarColor === c.id ? ' is-active' : ''}`}
                      aria-pressed={avatarColor === c.id}
                      onClick={() => setAvatarColor(c.id)}
                    >
                      <span className="avatar-swatch-dot" style={{ background: c.swatch }} />
                      {c.label}
                    </button>
                  ))}
                </div>
              </fieldset>

              <div className="row">
                <button type="submit" className="primary" disabled={saving || !displayName.trim()}>
                  {saving ? '저장 중…' : '프로필 저장'}
                </button>
              </div>
            </form>
          )}

          {tab === 'appearance' && (
            <form
              className="panel stack user-settings-card"
              onSubmit={(e) => void savePreferences(e)}
            >
              <label>
                테마 모드
                <select
                  value={themePref}
                  onChange={(e) => setThemePref(e.target.value as UserPreferences['theme'])}
                >
                  <option value="light">라이트 모드</option>
                  <option value="dark">다크 모드</option>
                  <option value="system">시스템 설정 따르기</option>
                </select>
              </label>

              <label>
                화면 밀도
                <select
                  value={density}
                  onChange={(e) => setDensity(e.target.value as UserPreferences['density'])}
                >
                  <option value="comfortable">보통 (여유 있는 간격)</option>
                  <option value="compact">컴팩트 (넓은 정보 밀도)</option>
                </select>
              </label>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={sidebarCollapsed}
                  onChange={(e) => setSidebarCollapsed(e.target.checked)}
                />
                <span>로그인 시 왼쪽 보조 사이드바를 기본으로 접어 두기</span>
              </label>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={notifyMentions}
                  onChange={(e) => setNotifyMentions(e.target.checked)}
                />
                <span>나를 언급(@멘션)한 메시지 알림 받기</span>
              </label>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={notifyHandoffs}
                  onChange={(e) => setNotifyHandoffs(e.target.checked)}
                />
                <span>에이전트 1:1 작업 인계 및 문서 승인 요청 알림 받기</span>
              </label>

              <div className="row">
                <button type="submit" className="primary" disabled={saving}>
                  {saving ? '저장 중…' : '환경설정 저장'}
                </button>
              </div>
            </form>
          )}

          {tab === 'security' && (
            <div className="stack">
              <section className="panel stack user-settings-card" aria-label="활성 로그인 세션">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>활성 로그인 세션 ({sessions.length})</strong>
                  {otherSessionsCount > 0 && (
                    <button
                      type="button"
                      className="danger"
                      disabled={saving}
                      onClick={() => void revokeOthers()}
                    >
                      <LogOut size={13} aria-hidden="true" /> 다른 기기 모두 로그아웃
                    </button>
                  )}
                </div>
                <div className="stack" style={{ gap: 6 }}>
                  {sessions.map((s) => (
                    <div key={s.id} className="handoff-row">
                      <div className="row" style={{ gap: 8 }}>
                        <Laptop size={14} aria-hidden="true" />
                        <strong>{s.client_label || 'Web'}</strong>
                        {s.current && <Badge variant="success" label="현재 세션" />}
                        <small className="muted">
                          로그인: {formatDt(s.created_at)} · 만료: {formatDt(s.expires_at)}
                        </small>
                      </div>
                      {!s.current && (
                        <button
                          type="button"
                          className="danger"
                          disabled={saving}
                          onClick={() => void revokeOneSession(s.id)}
                        >
                          로그아웃
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              <section className="panel stack user-settings-card" aria-label="계정 삭제">
                <strong>위험 구역</strong>
                <Suspense fallback={<span className="muted">불러오는 중…</span>}>
                  <AccountDelete me={me} />
                </Suspense>
              </section>
            </div>
          )}

          {tab === 'agents' && (
            <Suspense fallback={<p className="muted">에이전트 화면을 여는 중…</p>}>
              <MyAgentsPage me={me} />
            </Suspense>
          )}
        </>
      )}
    </section>
  );
}
