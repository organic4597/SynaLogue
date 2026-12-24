import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  Bot,
  Camera,
  FileText,
  HardDrive,
  Laptop,
  Lock,
  LogOut,
  Palette,
  Shield,
  Trash2,
  User,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { api, type Me, type UserPreferences } from '../../lib/api';
import { useColorMode } from '../../app/ThemeContext';
import { SkeletonPanel } from '../../app/Skeleton';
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
  avatar_url?: string | null;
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

const ALLOWED_AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

type TabKey = 'profile' | 'appearance' | 'workspace' | 'security' | 'agents';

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

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export default function UserSettings({ me }: { me: Me }) {
  const { setPreference } = useColorMode();
  const [tab, setTab] = useState<TabKey>('profile');
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Profile form state
  const [displayName, setDisplayName] = useState(me.display_name);
  const [bio, setBio] = useState(me.bio ?? '');
  const [avatarColor, setAvatarColor] = useState(me.avatar_color ?? 'blue');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(me.avatar_url ?? null);

  // Appearance & Notification preferences
  const [themePref, setThemePref] = useState<UserPreferences['theme']>(
    me.preferences?.theme ?? 'light',
  );
  const [density, setDensity] = useState<UserPreferences['density']>(
    me.preferences?.density ?? 'comfortable',
  );
  const [fontScale, setFontScale] = useState<NonNullable<UserPreferences['font_scale']>>(
    me.preferences?.font_scale ?? 'normal',
  );
  const [startPage, setStartPage] = useState<NonNullable<UserPreferences['start_page']>>(
    me.preferences?.start_page ?? '홈',
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    me.preferences?.sidebar_collapsed ?? false,
  );
  const [notifyMentions, setNotifyMentions] = useState<boolean>(
    me.preferences?.notify_mentions ?? true,
  );
  const [notifyReplies, setNotifyReplies] = useState<boolean>(
    me.preferences?.notify_replies ?? true,
  );
  const [notifyHandoffs, setNotifyHandoffs] = useState<boolean>(
    me.preferences?.notify_handoffs ?? true,
  );
  const [notifySound, setNotifySound] = useState<boolean>(
    me.preferences?.notify_sound ?? false,
  );
  const [dndEnabled, setDndEnabled] = useState<boolean>(
    me.preferences?.dnd_enabled ?? false,
  );

  // Document & Collaboration preferences
  const [editorMode, setEditorMode] = useState<NonNullable<UserPreferences['editor_mode']>>(
    me.preferences?.editor_mode ?? 'live',
  );
  const [editorFont, setEditorFont] = useState<NonNullable<UserPreferences['editor_font']>>(
    me.preferences?.editor_font ?? 'sans',
  );
  const [editorLineWidth, setEditorLineWidth] = useState<
    NonNullable<UserPreferences['editor_line_width']>
  >(me.preferences?.editor_line_width ?? 'normal');
  const [editorTabSize, setEditorTabSize] = useState<2 | 4>(
    me.preferences?.editor_tab_size ?? 2,
  );
  const [editorAutoSaveSec, setEditorAutoSaveSec] = useState<3 | 5 | 10 | 30>(
    me.preferences?.editor_auto_save_sec ?? 5,
  );
  const [timelineDefaultWeeks, setTimelineDefaultWeeks] = useState<2 | 6>(
    me.preferences?.timeline_default_weeks ?? 6,
  );
  const [defaultDailyHours, setDefaultDailyHours] = useState<string>(
    String(me.preferences?.default_daily_hours ?? 8),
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
      setAvatarUrl(payload.profile.avatar_url ?? null);

      const p = payload.preferences;
      setThemePref(p.theme);
      setDensity(p.density);
      setFontScale(p.font_scale ?? 'normal');
      setStartPage(p.start_page ?? '홈');
      setSidebarCollapsed(p.sidebar_collapsed);
      setNotifyMentions(p.notify_mentions);
      setNotifyReplies(p.notify_replies ?? true);
      setNotifyHandoffs(p.notify_handoffs);
      setNotifySound(p.notify_sound ?? false);
      setDndEnabled(p.dnd_enabled ?? false);

      setEditorMode(p.editor_mode ?? 'live');
      setEditorFont(p.editor_font ?? 'sans');
      setEditorLineWidth(p.editor_line_width ?? 'normal');
      setEditorTabSize((p.editor_tab_size === 4 ? 4 : 2) as 2 | 4);
      setEditorAutoSaveSec(
        ([3, 5, 10, 30].includes(p.editor_auto_save_sec ?? 5)
          ? p.editor_auto_save_sec
          : 5) as 3 | 5 | 10 | 30,
      );
      setTimelineDefaultWeeks((p.timeline_default_weeks === 2 ? 2 : 6) as 2 | 6);
      setDefaultDailyHours(String(p.default_daily_hours ?? 8));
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

  async function handleAvatarChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || avatarBusy) return;
    setError('');
    setNotice('');

    if (file.type && !ALLOWED_AVATAR_TYPES.has(file.type)) {
      setError('보안상 PNG, JPEG, WebP 이미지 파일만 등록할 수 있습니다.');
      return;
    }
    if (file.size === 0 || file.size > MAX_AVATAR_BYTES) {
      setError('프로필 이미지는 최대 2MB 이하의 파일만 등록할 수 있습니다.');
      return;
    }

    setAvatarBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch('/api/v1/me/avatar', {
        method: 'POST',
        headers: { 'X-SynaLogue': '1' },
        body: form,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(body?.error || '프로필 이미지 업로드에 실패했습니다.');
      }
      setAvatarUrl(body?.avatar_url ?? null);
      setNotice('프로필 이미지를 안전하게 검증·메타데이터 제거 후 등록했습니다.');
      await load();
      window.dispatchEvent(new Event('profile-updated'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '프로필 이미지 업로드에 실패했습니다.');
    } finally {
      setAvatarBusy(false);
    }
  }

  async function handleAvatarDelete() {
    if (avatarBusy || !avatarUrl) return;
    setAvatarBusy(true);
    setError('');
    setNotice('');
    try {
      await api('/me/avatar', 'DELETE');
      setAvatarUrl(null);
      setNotice('프로필 이미지를 삭제하고 기본 이니셜 아바타로 전환했습니다.');
      await load();
      window.dispatchEvent(new Event('profile-updated'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '프로필 이미지를 삭제하지 못했습니다.');
    } finally {
      setAvatarBusy(false);
    }
  }

  async function saveAppearancePreferences(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await api<UserPreferences>('/me/preferences', 'PATCH', {
        theme: themePref,
        density,
        font_scale: fontScale,
        start_page: startPage,
        sidebar_collapsed: sidebarCollapsed,
        notify_mentions: notifyMentions,
        notify_replies: notifyReplies,
        notify_handoffs: notifyHandoffs,
        notify_sound: notifySound,
        dnd_enabled: dndEnabled,
      });
      setPreference(updated.theme);
      document.documentElement.dataset.density = updated.density;
      document.documentElement.dataset.fontScale = updated.font_scale ?? 'normal';
      setNotice('화면·알림 환경설정을 서버에 저장했습니다.');
      await load();
      window.dispatchEvent(new Event('profile-updated'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '환경설정 저장에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  }

  async function saveWorkspacePreferences(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const hoursNum = Number(defaultDailyHours);
    if (!Number.isFinite(hoursNum) || hoursNum < 0.5 || hoursNum > 24) {
      setError('일일 기본 근무시간은 0.5~24시간 범위로 입력해 주세요.');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api<UserPreferences>('/me/preferences', 'PATCH', {
        editor_mode: editorMode,
        editor_font: editorFont,
        editor_line_width: editorLineWidth,
        editor_tab_size: editorTabSize,
        editor_auto_save_sec: editorAutoSaveSec,
        timeline_default_weeks: timelineDefaultWeeks,
        default_daily_hours: hoursNum,
      });
      // 이 브라우저에 남은 편집기 조정값이 새로 고른 설정을 가리지 않게 한다.
      const before = data?.preferences;
      try {
        if (editorMode !== before?.editor_mode && editorMode !== 'split') {
          localStorage.setItem('syna:editor:live', editorMode === 'live' ? '1' : '0');
        }
        if (editorLineWidth !== before?.editor_line_width) localStorage.removeItem('syna:editor:width');
      } catch {}
      setNotice('문서 편집기 및 협업 환경설정을 서버에 저장했습니다.');
      await load();
      window.dispatchEvent(new Event('profile-updated'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '문서·협업 설정 저장에 실패했습니다.');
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
  const usedBytes = data?.profile.used ?? me.used ?? 0;
  const quotaBytes = Math.max(1, data?.profile.quota ?? me.quota ?? 1);
  const quotaPct = Math.min(100, Math.round((usedBytes / quotaBytes) * 100));
  const tabOrder: TabKey[] = ['profile', 'appearance', 'workspace', 'security', 'agents'];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]',
      ) ?? [],
    );
    const current = tabs.indexOf(event.currentTarget);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next]?.focus();
    const nextTab = tabOrder[next];
    if (nextTab) setTab(nextTab);
  };

  return (
    <section className="stack user-settings-page" aria-labelledby="user-settings-title">
      <header className="stack" style={{ gap: 4 }}>
        <h1 id="user-settings-title" style={{ margin: 0, fontSize: '1.35rem' }}>
          사용자 설정
        </h1>
        <small className="muted">
          모든 프로필·화면·편집기·알림·세션 설정은 브라우저가 아닌 계정에 저장되어 웹과 데스크톱 앱에서 동일하게 유지됩니다.
        </small>
      </header>

      <div role="tablist" aria-label="사용자 설정 항목" className="row user-settings-tabs">
        <button
          type="button"
          role="tab"
          onKeyDown={handleTabKeyDown}
          tabIndex={tab === 'profile' ? 0 : -1}
          aria-selected={tab === 'profile'}
          className={tab === 'profile' ? 'selected' : 'ghost'}
          onClick={() => setTab('profile')}
        >
          <User size={14} aria-hidden="true" /> 프로필
        </button>
        <button
          type="button"
          role="tab"
          onKeyDown={handleTabKeyDown}
          tabIndex={tab === 'appearance' ? 0 : -1}
          aria-selected={tab === 'appearance'}
          className={tab === 'appearance' ? 'selected' : 'ghost'}
          onClick={() => setTab('appearance')}
        >
          <Palette size={14} aria-hidden="true" /> 화면 · 알림
        </button>
        <button
          type="button"
          role="tab"
          onKeyDown={handleTabKeyDown}
          tabIndex={tab === 'workspace' ? 0 : -1}
          aria-selected={tab === 'workspace'}
          className={tab === 'workspace' ? 'selected' : 'ghost'}
          onClick={() => setTab('workspace')}
        >
          <FileText size={14} aria-hidden="true" /> 문서 · 협업
        </button>
        <button
          type="button"
          role="tab"
          onKeyDown={handleTabKeyDown}
          tabIndex={tab === 'security' ? 0 : -1}
          aria-selected={tab === 'security'}
          className={tab === 'security' ? 'selected' : 'ghost'}
          onClick={() => setTab('security')}
        >
          <Shield size={14} aria-hidden="true" /> 보안 · 활성 세션 ({sessions.length})
        </button>
        <button
          type="button"
          role="tab"
          onKeyDown={handleTabKeyDown}
          tabIndex={tab === 'agents' ? 0 : -1}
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
        <SkeletonPanel label="설정을 불러오는 중…" />
      ) : (
        <>
          {tab === 'profile' && (
            <form className="panel stack user-settings-card syna-enter" onSubmit={(e) => void saveProfile(e)}>
              <div className="settings-avatar-block">
                <span
                  className="settings-avatar-preview"
                  style={{ background: activeSwatch }}
                >
                  {avatarUrl ? (
                    <img src={avatarUrl} alt={`${displayName || me.username} 프로필 이미지`} />
                  ) : (
                    (displayName || me.username || 'U').slice(0, 1).toUpperCase()
                  )}
                </span>
                <div className="settings-avatar-actions">
                  <div>
                    <strong>{displayName || me.display_name}</strong>{' '}
                    <small className="muted">
                      @{data?.profile.username ?? me.username} · {data?.profile.email ?? me.email}
                    </small>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      aria-label="프로필 이미지 파일 선택"
                      hidden
                      onChange={(e) => void handleAvatarChange(e)}
                    />
                    <button
                      type="button"
                      disabled={avatarBusy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Camera size={14} aria-hidden="true" />{' '}
                      {avatarBusy ? '검증·업로드 중…' : '프로필 이미지 등록'}
                    </button>
                    {avatarUrl && (
                      <button
                        type="button"
                        className="danger"
                        disabled={avatarBusy}
                        onClick={() => void handleAvatarDelete()}
                      >
                        <Trash2 size={14} aria-hidden="true" /> 이미지 삭제
                      </button>
                    )}
                  </div>
                  <span className="settings-security-hint">
                    <Lock size={12} aria-hidden="true" />
                    PNG · JPEG · WebP (최대 2MB) · 서버에서 시그니처 검증 및 EXIF/메타데이터 자동 제거
                  </span>
                </div>
              </div>

              <div className="settings-field">
                <label htmlFor="settings-display-name">표시 이름</label>
                <input
                  id="settings-display-name"
                  required
                  maxLength={60}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>

              <div className="settings-field">
                <label htmlFor="settings-bio">자기소개 (역할·담당 업무 등, 최대 280자)</label>
                <textarea
                  id="settings-bio"
                  rows={3}
                  maxLength={280}
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  placeholder="예: 백엔드 아키텍처 담당 · 에이전트 협업 워크플로 운영"
                />
              </div>

              <fieldset className="agent-scope-set">
                <legend>기본 이니셜 아바타 색상 (프로필 이미지 미등록 시 사용)</legend>
                <div className="row" style={{ gap: 8, paddingTop: 4 }}>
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
              className="panel stack user-settings-card syna-enter"
              onSubmit={(e) => void saveAppearancePreferences(e)}
            >
              <div>
                <h2 className="settings-section-title">화면 표시 및 탐색</h2>
                <p className="settings-section-desc">
                  테마, 밀도, 글꼴 크기와 로그인 직후 열릴 기본 화면을 설정합니다.
                </p>
              </div>

              <div className="settings-grid-2">
                <div className="settings-field">
                  <label htmlFor="pref-theme">테마 모드</label>
                  <select
                    id="pref-theme"
                    value={themePref}
                    onChange={(e) => setThemePref(e.target.value as UserPreferences['theme'])}
                  >
                    <option value="light">라이트 모드</option>
                    <option value="dark">다크 모드</option>
                    <option value="system">시스템 설정 따르기</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-density">화면 밀도</label>
                  <select
                    id="pref-density"
                    value={density}
                    onChange={(e) => setDensity(e.target.value as UserPreferences['density'])}
                  >
                    <option value="comfortable">보통 (여유 있는 간격)</option>
                    <option value="compact">컴팩트 (넓은 정보 밀도)</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-font-scale">인터페이스 글꼴 크기</label>
                  <select
                    id="pref-font-scale"
                    value={fontScale}
                    onChange={(e) =>
                      setFontScale(e.target.value as NonNullable<UserPreferences['font_scale']>)
                    }
                  >
                    <option value="small">작게 (고밀도 작업용)</option>
                    <option value="normal">보통 (권장)</option>
                    <option value="large">크게 (가독성 강화)</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-start-page">로그인 후 기본 시작 화면</label>
                  <select
                    id="pref-start-page"
                    value={startPage}
                    onChange={(e) =>
                      setStartPage(e.target.value as NonNullable<UserPreferences['start_page']>)
                    }
                  >
                    <option value="홈">홈 대시보드</option>
                    <option value="문서">개인 문서</option>
                    <option value="정리">문서 정리 · 카탈로그</option>
                    <option value="서버">팀 서버</option>
                    <option value="대화">개인 대화</option>
                    <option value="알림함">알림함</option>
                  </select>
                </div>
              </div>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={sidebarCollapsed}
                  onChange={(e) => setSidebarCollapsed(e.target.checked)}
                />
                <span>로그인 시 왼쪽 보조 사이드바를 기본으로 접어 두기</span>
              </label>

              <hr className="settings-divider" />

              <div>
                <h2 className="settings-section-title">알림 및 방해 금지</h2>
                <p className="settings-section-desc">
                  알림함에 표시할 이벤트 종류와 집중 시간 방해 금지 설정을 관리합니다.
                </p>
              </div>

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
                  checked={notifyReplies}
                  onChange={(e) => setNotifyReplies(e.target.checked)}
                />
                <span>내가 참여한 스레드·답글 새 메시지 알림 받기</span>
              </label>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={notifyHandoffs}
                  onChange={(e) => setNotifyHandoffs(e.target.checked)}
                />
                <span>에이전트 1:1 작업 인계 및 문서 승인 요청 알림 받기</span>
              </label>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={notifySound}
                  onChange={(e) => setNotifySound(e.target.checked)}
                />
                <span>새 멘션·인계 도착 시 알림음 재생</span>
              </label>

              <label className="row agent-check-label">
                <input
                  type="checkbox"
                  checked={dndEnabled}
                  onChange={(e) => setDndEnabled(e.target.checked)}
                />
                <span>방해 금지(DND) 모드 켜기 — 알림음 및 즉시 팝업 일시 중지</span>
              </label>

              <div className="row">
                <button type="submit" className="primary" disabled={saving}>
                  {saving ? '저장 중…' : '환경설정 저장'}
                </button>
              </div>
            </form>
          )}

          {tab === 'workspace' && (
            <form
              className="panel stack user-settings-card syna-enter"
              onSubmit={(e) => void saveWorkspacePreferences(e)}
            >
              <div>
                <h2 className="settings-section-title">문서 편집기 설정</h2>
                <p className="settings-section-desc">
                  마크다운 편집기 기본 보기, 타이포그래피, 자동 저장 주기를 설정합니다.
                </p>
              </div>

              <div className="settings-grid-2">
                <div className="settings-field">
                  <label htmlFor="pref-editor-mode">기본 편집기 보기</label>
                  <select
                    id="pref-editor-mode"
                    value={editorMode}
                    onChange={(e) =>
                      setEditorMode(e.target.value as NonNullable<UserPreferences['editor_mode']>)
                    }
                  >
                    <option value="live">실시간 렌더링 (라이브 프리뷰)</option>
                    <option value="source">마크다운 원문</option>
                    <option value="split">원문 + 미리보기 분할</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-editor-font">편집기 글꼴</label>
                  <select
                    id="pref-editor-font"
                    value={editorFont}
                    onChange={(e) =>
                      setEditorFont(e.target.value as NonNullable<UserPreferences['editor_font']>)
                    }
                  >
                    <option value="sans">산세리프 (Pretendard / Inter)</option>
                    <option value="serif">세리프 (명조 · 장문 읽기용)</option>
                    <option value="mono">고정폭 (JetBrains Mono)</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-editor-width">문서 본문 폭</label>
                  <select
                    id="pref-editor-width"
                    value={editorLineWidth}
                    onChange={(e) =>
                      setEditorLineWidth(
                        e.target.value as NonNullable<UserPreferences['editor_line_width']>,
                      )
                    }
                  >
                    <option value="narrow">좁게 (집중 읽기 · 680px)</option>
                    <option value="normal">보통 (균형 · 760px)</option>
                    <option value="wide">넓게 (표·코드 중심 · 전체 폭)</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-editor-tab">들여쓰기(Tab) 간격</label>
                  <select
                    id="pref-editor-tab"
                    value={editorTabSize}
                    onChange={(e) => setEditorTabSize(Number(e.target.value) === 4 ? 4 : 2)}
                  >
                    <option value={2}>공백 2칸</option>
                    <option value={4}>공백 4칸</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-editor-autosave">자동 저장 간격</label>
                  <select
                    id="pref-editor-autosave"
                    value={editorAutoSaveSec}
                    onChange={(e) =>
                      setEditorAutoSaveSec(Number(e.target.value) as 3 | 5 | 10 | 30)
                    }
                  >
                    <option value={3}>3초마다</option>
                    <option value={5}>기본 · 입력을 멈추면 바로 (권장)</option>
                    <option value={10}>10초마다</option>
                    <option value={30}>30초마다</option>
                  </select>
                </div>
              </div>

              <hr className="settings-divider" />

              <div>
                <h2 className="settings-section-title">프로젝트 기획 · 타임라인 기본값</h2>
                <p className="settings-section-desc">
                  서버 타임라인 간트 차트와 팀 워크로드 계산에 쓰이는 개인 기본값입니다.
                </p>
              </div>

              <div className="settings-grid-2">
                <div className="settings-field">
                  <label htmlFor="pref-timeline-weeks">타임라인 기본 표시 기간</label>
                  <select
                    id="pref-timeline-weeks"
                    value={timelineDefaultWeeks}
                    onChange={(e) =>
                      setTimelineDefaultWeeks(Number(e.target.value) === 2 ? 2 : 6)
                    }
                  >
                    <option value={2}>2주 집중 보기</option>
                    <option value={6}>6주 중기 로드맵 (권장)</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="pref-daily-hours">일일 기본 근무시간 (시간)</label>
                  <input
                    id="pref-daily-hours"
                    type="number"
                    min={0.5}
                    max={24}
                    step={0.5}
                    value={defaultDailyHours}
                    onChange={(e) => setDefaultDailyHours(e.target.value)}
                  />
                </div>
              </div>

              <div className="row">
                <button type="submit" className="primary" disabled={saving}>
                  {saving ? '저장 중…' : '문서·협업 설정 저장'}
                </button>
              </div>
            </form>
          )}

          {tab === 'security' && (
            <div className="stack syna-enter" style={{ gap: 16 }}>
              <section className="panel stack user-settings-card" aria-label="개인 저장 용량">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <HardDrive size={15} aria-hidden="true" /> 개인 저장 용량
                  </strong>
                  <small className="muted tabular">
                    {formatBytes(usedBytes)} / {formatBytes(quotaBytes)} ({quotaPct}%)
                  </small>
                </div>
                <div className="settings-quota-bar">
                  <div className="settings-quota-fill" style={{ width: `${quotaPct}%` }} />
                </div>
              </section>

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
                        <small className="muted tabular">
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
            <Suspense fallback={<SkeletonPanel label="에이전트 화면을 여는 중…" />}>
              <div className="syna-enter">
                <MyAgentsPage me={me} />
              </div>
            </Suspense>
          )}
        </>
      )}
    </section>
  );
}
