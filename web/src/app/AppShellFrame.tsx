import type React from 'react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Bell,
  Bot,
  ChevronDown,
  FileText,
  FolderKanban,
  Hash,
  Home,
  LifeBuoy,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  Shield,
  Sun,
  Users,
  X,
} from "lucide-react";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { api, type Me } from "../lib/api";
import { Brand } from "./LoginView";
import { BrandMark } from "./brandMark";
import { CommandPalette } from "./CommandPalette";
import { useSoftEnter } from "./useSoftEnter";
import { SkeletonList } from "./Skeleton";
import { useColorMode } from "./ThemeContext";
import { useWorkspaceShell } from "./InspectorContext";
import { MyAgentsSection } from "../features/agents/MyAgentsSection";
import { safeDecode } from '../lib/safeDecode';

const AccountDelete = lazy(() => import("../features/security/AccountDelete"));

interface ServerItem {
  id: string;
  name: string;
}

interface RecentNote {
  id: string;
  title: string;
  trashed?: boolean;
}

interface NavGroupDef {
  label: string;
  items: string[];
}

const NAV_GROUPS: NavGroupDef[] = [
  { label: "작업 공간", items: ["문서", "정리", "서버", "에이전트", "검색", "소통"] },
  { label: "도움말 및 관리", items: ["설정", "지원", "운영"] },
];

const NAV_ICONS: Record<string, typeof Home> = {
  홈: Home,
  알림함: Bell,
  검색: Search,
  문서: FileText,
  정리: FolderKanban,
  서버: Hash,
  에이전트: Bot,
  소통: MessageSquare,
  대화: MessageSquare,
  친구: Users,
  설정: Settings,
  지원: LifeBuoy,
  운영: Shield,
};

const WORKSPACE_OPEN_KEY = "syna:sidebar:workspace-open";
const MOBILE_TABS = ["홈", "문서", "서버", "소통", "알림함"];
const SOCIAL_LINKS = ["대화", "친구"];

function serverToneIndex(id: string): number {
  let acc = 0;
  for (let i = 0; i < id.length; i += 1) {
    acc = (acc * 31 + id.charCodeAt(i)) % 5;
  }
  return acc;
}

function serverInitials(name: string, allNames: string[]) {
  const trimmed = name.trim();
  if (!trimmed) return "S";
  const prefix = trimmed.slice(0, 2);
  const collides = allNames.some(
    (other) => other.trim() !== trimmed && other.trim().slice(0, 2) === prefix,
  );
  if (collides && trimmed.length >= 2) {
    return trimmed[0] + trimmed[trimmed.length - 1];
  }
  return prefix;
}

export function AppShellFrame({
  me,
  page,
  title,
  routeKey,
  pageKeys,
  wsConnected,
  networkOnline,
  error,
  onLogout,
  children,
}: {
  me: Me;
  page: string;
  title?: string;
  routeKey: string;
  pageKeys: string[];
  wsConnected: boolean;
  networkOnline: boolean;
  error: string;
  onLogout: () => Promise<void>;
  children: ReactNode;
}) {
  const canvasRef = useSoftEnter<HTMLDivElement>(routeKey);
  const live = networkOnline && wsConnected;
  const {
    sidebarCollapsed,
    setSidebarCollapsed,
    toggleSidebar,
    inspector,
    closeInspector,
    setTraySlot,
    registerMobileDrawerCloser,
  } = useWorkspaceShell();
  const { mode, toggleMode } = useColorMode();
  const DEFAULT_SIDEBAR_W = 240;
  const MIN_SIDEBAR_W = 190;
  const MAX_SIDEBAR_W = 480;
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem("syna:sidebar:width"));
      if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_W && raw <= MAX_SIDEBAR_W) {
        return Math.round(raw);
      }
    } catch {}
    return DEFAULT_SIDEBAR_W;
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const lastHandleDownRef = useRef(0);

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(DEFAULT_SIDEBAR_W);
    try { localStorage.setItem("syna:sidebar:width", String(DEFAULT_SIDEBAR_W)); } catch {}
  }, []);

  const startSidebarResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const now = Date.now();
    if (event.detail >= 2 || now - lastHandleDownRef.current < 350) {
      lastHandleDownRef.current = 0;
      resetSidebarWidth();
      return;
    }
    lastHandleDownRef.current = now;
    const startX = event.clientX;
    const startW = sidebarWidthRef.current;
    setResizingSidebar(true);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";

    let latest = startW;
    const onMove = (e: PointerEvent) => {
      const next = Math.round(Math.max(MIN_SIDEBAR_W, Math.min(MAX_SIDEBAR_W, startW + (e.clientX - startX))));
      latest = next;
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      setResizingSidebar(false);
      try { localStorage.setItem("syna:sidebar:width", String(latest)); } catch {}
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, [resetSidebarWidth]);

  const [cmdOpen, setCmdOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [socialOpen, setSocialOpen] = useState(page === "소통");
  useEffect(() => {
    if (page === "소통") setSocialOpen(true);
  }, [page]);
  const [workspaceOpen, setWorkspaceOpen] = useState(() => {
    try { return localStorage.getItem(WORKSPACE_OPEN_KEY) !== "0"; } catch { return true; }
  });
  const toggleWorkspace = () => {
    setWorkspaceOpen(!workspaceOpen);
    try { localStorage.setItem(WORKSPACE_OPEN_KEY, workspaceOpen ? "0" : "1"); } catch {}
  };
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [recentNotes, setRecentNotes] = useState<RecentNote[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [activeServerId, setActiveServerId] = useState<string>(() =>
    page === "서버" ? location.hash.split("/")[1] || "" : "",
  );
  const profileRef = useRef<HTMLDivElement>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement>(null);
  const mobileDrawerRef = useRef<HTMLDivElement>(null);
  const wasDrawerOpenRef = useRef(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 740px)").matches : false,
  );

  const closeMobileDrawer = useCallback(() => {
    setMobileDrawerOpen(false);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.fontScale = me.preferences?.font_scale ?? "normal";
  }, [me.preferences?.font_scale]);

  // 저장된 값이 바뀔 때만 맞춘다. 그 뒤의 접기/펼치기는 이 화면에서 그대로 유지된다.
  useEffect(() => {
    setSidebarCollapsed(me.preferences?.sidebar_collapsed ?? false);
  }, [me.preferences?.sidebar_collapsed, setSidebarCollapsed]);

  useEffect(() => {
    registerMobileDrawerCloser(closeMobileDrawer);
  }, [registerMobileDrawerCloser, closeMobileDrawer]);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 740px)");
    const sync = () => {
      setIsMobileViewport(mq.matches);
      if (!mq.matches) setMobileDrawerOpen(false);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (wasDrawerOpenRef.current && !mobileDrawerOpen) {
      setProfileOpen(false);
      window.requestAnimationFrame(() => {
        mobileMenuBtnRef.current?.focus();
      });
    }
    wasDrawerOpenRef.current = mobileDrawerOpen;
  }, [mobileDrawerOpen]);

  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const drawer = mobileDrawerRef.current;
    if (!drawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const focusable = Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null);
      if (focusable.length === 0) {
        e.preventDefault();
        drawer.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || !drawer.contains(active) || active === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || !drawer.contains(active) || active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [mobileDrawerOpen]);

  const loadShellData = useCallback(() => {
    api<ServerItem[] | { servers: ServerItem[] }>("/servers")
      .then((res) => setServers(Array.isArray(res) ? res : (res?.servers ?? [])))
      .catch(() => {});
    api<RecentNote[]>("/notes?summary=1")
      .then((res) =>
        setRecentNotes((res ?? []).filter((n) => !n.trashed).slice(0, 6)),
      )
      .catch(() => {});
    api<{ unread_count: number }>("/notifications/summary")
      .then((res) => setUnreadCount(res?.unread_count ?? 0))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadShellData();
    const onSync = () => loadShellData();
    // Keep the lazy notification page out of the shell bundle; it emits this
    // event after mark-read mutations so the rail/topbar badge can stay live.
    const onNotificationsSync = (e: Event) => {
      const detail = (e as CustomEvent<{ unreadCount?: number }>).detail;
      if (typeof detail?.unreadCount === "number") {
        setUnreadCount(detail.unreadCount);
      }
    };
    const onHash = () => {
      const parts = safeDecode(location.hash.slice(1)).split("/");
      setActiveServerId(parts[0] === "서버" && parts[1] ? parts[1] : "");
      if (!(parts[0] === "서버" && parts[1] && !parts[2])) setMobileDrawerOpen(false);
    };
    const onServerSelected = (e: Event) => {
      const ce = e as CustomEvent<string>;
      if (typeof ce.detail === "string") setActiveServerId(ce.detail);
    };
    window.addEventListener("sync", onSync);
    window.addEventListener("synalogue:notifications-sync", onNotificationsSync);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("synalogue:server-selected", onServerSelected);
    return () => {
      window.removeEventListener("sync", onSync);
      window.removeEventListener("synalogue:notifications-sync", onNotificationsSync);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("synalogue:server-selected", onServerSelected);
    };
  }, [loadShellData]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog.creation-dialog[open]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        toggleSidebar();
      } else if (e.key === "Escape") {
        setProfileOpen(false);
        setMobileDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  useEffect(() => {
    if (!profileOpen || mobileDrawerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) {
        setProfileOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [profileOpen, mobileDrawerOpen]);

  const initial = (me.display_name || me.username || "U")
    .slice(0, 1)
    .toUpperCase();
  const usedMb = Math.ceil(me.used / 1e6);
  const quotaMb = Math.max(1, Math.round(me.quota / 1e6));
  const quotaPct = Math.min(
    100,
    Math.round((me.used / Math.max(1, me.quota)) * 100),
  );

  const renderProfileDetails = () => (
    <div className="profile-popover" role="dialog" aria-label="계정 및 용량">
      <div className="profile-popover-head">
        <div className="user-meta">
          <span className="user-name">{me.display_name}</span>
          <span className="user-handle">@{me.username}</span>
        </div>
        <button
          type="button"
          className="ghost icon-btn"
          onClick={() => setProfileOpen(false)}
          aria-label="프로필 메뉴 닫기"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="quota-box">
        <div className="quota-meta">
          <span>개인 첨부 용량</span>
          <span>
            {usedMb} MB / {quotaMb} MB ({quotaPct}%)
          </span>
        </div>
        <div
          className="quota-track"
          role="progressbar"
          aria-label="개인 첨부 용량 사용률"
          aria-valuenow={quotaPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="quota-fill" style={{ width: `${quotaPct}%` }} />
        </div>
      </div>

      <MyAgentsSection onNavigate={() => { setProfileOpen(false); setMobileDrawerOpen(false); }} />

      <a
        href="#설정"
        className="nav-link"
        onClick={() => { setProfileOpen(false); setMobileDrawerOpen(false); }}
      >
        <span className="nav-link-main">
          <Settings size={15} aria-hidden="true" />
          <span>사용자 설정 (프로필 · 화면 · 세션)</span>
        </span>
      </a>

      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="muted" style={{ fontSize: "0.84rem" }}>
          화면 테마
        </span>
        <button type="button" onClick={() => {
          const next = mode === "dark" ? "light" : "dark";
          toggleMode();
          api("/me/preferences", "PATCH", { theme: next }).catch(() => {});
        }}>
          {mode === "dark" ? (
            <>
              <Sun size={14} aria-hidden="true" /> 라이트 모드
            </>
          ) : (
            <>
              <Moon size={14} aria-hidden="true" /> 다크 모드
            </>
          )}
        </button>
      </div>

      <div
        style={{
          paddingTop: 10,
          borderTop: "1px solid var(--syna-border)",
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <Suspense fallback={<SkeletonList rows={2} avatar={false} label="계정 정보를 여는 중…" />}>
          <AccountDelete me={me} />
        </Suspense>
      </div>
    </div>
  );

  const isServerSpace = page === "서버";
  const socialSub = safeDecode(routeKey.slice(1)).startsWith("소통/친구") ? "친구" : "대화";
  const renderSocialLinks = () =>
    SOCIAL_LINKS.map((sub) => {
      const Icon = NAV_ICONS[sub];
      return (
        <a
          key={sub}
          className="nav-link"
          aria-current={page === "소통" && socialSub === sub ? "page" : undefined}
          href={`#소통/${sub}`}
        >
          <span className="nav-link-main">
            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>{sub}</span>
          </span>
        </a>
      );
    });
  const activeServerObj = servers.find((s) => s.id === activeServerId) ?? null;

  const shellClass = [
    "shell",
    sidebarCollapsed ? "is-sidebar-collapsed" : "",
    resizingSidebar ? "is-resizing-sidebar" : "",
    inspector ? "has-inspector" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={shellClass}
      data-space={isServerSpace ? "server" : "personal"}
      style={{ "--syna-sidebar-w": `${sidebarWidth}px` } as React.CSSProperties}
    >
      <a className="skip-content" href="#workspace-content" onClick={(event) => { event.preventDefault(); document.getElementById('workspace-content')?.focus(); }}>본문 바로가기</a>
      {/* Far-left Discord-style Server Switcher Rail (Desktop / Tablet) */}
      <aside className="server-rail" aria-label="서버 전환 레일">
        <div className="rail-personal-group">
          <a
            href="#홈"
            aria-current={page === "홈" ? "page" : undefined}
            className={`rail-item${page === "홈" ? " is-active" : ""}`}
            aria-label="홈"
            title="개인 홈"
          >
            <BrandMark size={24} />
          </a>

          <a
            href="#알림함"
            aria-current={page === "알림함" ? "page" : undefined}
            className={`rail-item${page === "알림함" ? " is-active" : ""}`}
            aria-label="알림함"
            title="알림함"
          >
            <Bell size={19} aria-hidden="true" />
            {unreadCount > 0 && (
              <span className="rail-badge" aria-hidden="true">
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            )}
          </a>

          <a
            href="#소통/대화"
            aria-current={page === "소통" ? "page" : undefined}
            className={`rail-item${page === "소통" ? " is-active" : ""}`}
            aria-label="개인 대화"
            title="개인 대화"
          >
            <MessageSquare size={19} aria-hidden="true" />
          </a>
        </div>

        <div className="rail-divider-label" aria-hidden="true">
          <span>서버</span>
        </div>

        {servers.map((srv) => {
          const isCurrent = page === "서버" && activeServerId === srv.id;
          return (
            <a
              key={srv.id}
              href={`#서버/${srv.id}`}
              data-tone={serverToneIndex(srv.id)}
              className={`rail-item rail-server${isCurrent ? " is-active" : ""}`}
              aria-current={isCurrent ? "page" : undefined}
              aria-label={`서버: ${srv.name}`}
              title={`팀 서버 · ${srv.name}`}
            >
              {serverInitials(
                srv.name,
                servers.map((x) => x.name),
              )}
            </a>
          );
        })}

        <a
          href="#서버/new"
          onClick={() => {
            window.dispatchEvent(new Event("synalogue:open-server-forms"));
          }}
          className={`rail-item${page === "서버" && (location.hash.endsWith("/new") || !activeServerId) ? " is-active" : ""}`}
          aria-label="서버 만들기 또는 참여"
          title="서버 만들기 또는 참여"
        >
          <Plus size={19} aria-hidden="true" />
        </a>

        <div className="rail-bottom">
          <button
            type="button"
            className="rail-item"
            onClick={toggleMode}
            aria-label={mode === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환"}
            title={mode === "dark" ? "라이트 모드" : "다크 모드"}
          >
            {mode === "dark" ? (
              <Sun size={18} aria-hidden="true" />
            ) : (
              <Moon size={18} aria-hidden="true" />
            )}
          </button>
        </div>
      </aside>

      {/* Collapsible Context Sidebar (Desktop / Tablet) */}
      <aside className="context-sidebar" aria-label="탐색 사이드바">
        <div className="sidebar-header">
          <Brand />
          <button
            type="button"
            className="ghost icon-btn"
            onClick={toggleSidebar}
            aria-label="사이드바 접기"
            aria-expanded="true"
            title="사이드바 접기 (Ctrl+\\)"
          >
            <PanelLeftClose size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="sidebar-scroll">
          <nav className="workspace-nav" aria-label="작업 공간">
            {NAV_GROUPS.map((group) => {
              const visible = group.items.filter((k) => pageKeys.includes(k));
              if (visible.length === 0) return null;
              const collapsible = group === NAV_GROUPS[0];
              const open = !collapsible || workspaceOpen;
              const links = visible.map((k) => {
                    const Icon = NAV_ICONS[k] ?? FileText;
                    if (k !== "소통") {
                      return (
                        <a
                          key={k}
                          className="nav-link"
                          aria-current={k === page ? "page" : undefined}
                          href={"#" + k}
                        >
                          <span className="nav-link-main">
                            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                            <span>{k}</span>
                          </span>
                        </a>
                      );
                    }
                    return (
                      <div key={k} className="nav-social">
                        <button
                          type="button"
                          className="ghost nav-link nav-social-toggle"
                          aria-expanded={socialOpen}
                          aria-controls="social-subnav"
                          // 펼쳐진 동안에는 하위 항목이 현재 위치를 표시한다.
                          aria-current={page === "소통" && !socialOpen ? "page" : undefined}
                          onClick={() => {
                            // 다른 화면에서는 늘 열어 보여 주고, 소통 화면에서만 접고 펼친다.
                            if (page === "소통") return setSocialOpen((v) => !v);
                            setSocialOpen(true);
                            location.hash = "#소통/대화";
                          }}
                        >
                          <span className="nav-link-main">
                            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                            <span>{k}</span>
                          </span>
                          <ChevronDown size={12} aria-hidden="true" />
                        </button>
                        <div className="nav-sub" id="social-subnav" hidden={!socialOpen}>
                          {renderSocialLinks()}
                        </div>
                      </div>
                    );
              });
              return (
                <div key={group.label} className="nav-group">
                  {collapsible ? (
                    <>
                      <button
                        type="button"
                        className="ghost nav-group-label nav-group-toggle"
                        aria-expanded={open}
                        aria-controls="workspace-nav-items"
                        onClick={toggleWorkspace}
                      >
                        <span>{group.label}</span>
                        {/* 접힌 동안에도 지금 위치는 제목에서 알 수 있게 한다. */}
                        {!open && visible.includes(page) && (
                          <span className="nav-group-current">{page}</span>
                        )}
                        <ChevronDown size={14} aria-hidden="true" />
                      </button>
                      <div className="nav-group-items" id="workspace-nav-items" hidden={!open}>
                        {links}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="nav-group-label">{group.label}</div>
                      {links}
                    </>
                  )}
                </div>
              );
            })}
          </nav>
          {page !== "홈" && (
            <div
              className="sidebar-context-slot"
              data-space={isServerSpace ? "server" : "personal"}
              ref={isMobileViewport ? null : setTraySlot}
            />
          )}

          {!['홈', '문서', '서버'].includes(page) && recentNotes.length > 0 && (
            <div className="nav-group">
              <div className="nav-group-label">최근 문서</div>
              {recentNotes.map((n) => (
                <a
                  key={n.id}
                  className="nav-link"
                  href={`#문서/${n.id}`}
                  title={n.title || "제목 없는 문서"}
                >
                  <span className="nav-link-main">
                    <FileText size={14} aria-hidden="true" className="muted" />
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {n.title || "제목 없는 문서"}
                    </span>
                  </span>
                </a>
              ))}
            </div>
          )}
        </div>

        <footer className="sidebar-footer" ref={profileRef}>
          <button
            type="button"
            className="profile-trigger"
            aria-expanded={profileOpen}
            aria-label="프로필 및 용량 메뉴"
            onClick={() => setProfileOpen((v) => !v)}
          >
            <span className="user-avatar" aria-hidden="true">
              {me.avatar_url ? (
                <img src={me.avatar_url} alt="" className="profile-avatar-img" />
              ) : (
                initial
              )}
            </span>
            <span className="user-meta">
              <span className="user-name">{me.display_name}</span>
              <span className="user-handle">@{me.username}</span>
            </span>
          </button>

          <button
            type="button"
            className="ghost"
            style={{ fontSize: "0.82rem", padding: "6px 8px", minHeight: 34 }}
            onClick={() => void onLogout()}
            aria-label="로그아웃"
            title="로그아웃"
          >
            <LogOut size={15} aria-hidden="true" />
            <span>로그아웃</span>
          </button>

          {profileOpen && renderProfileDetails()}
        </footer>
              <div
          className="sidebar-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="사이드바 너비 조절"
          title="드래그하여 사이드바 너비 조절 · 더블클릭 기본 너비"
          onPointerDown={startSidebarResize}
          onDoubleClick={resetSidebarWidth}
        />
      </aside>

      {/* Main Generous Central Canvas */}
      <main className="shell-main" id="workspace-content" tabIndex={-1} inert={mobileDrawerOpen || (!!inspector && isMobileViewport)}>
        <div className="topbar">
          <div className="topbar-left">
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className="ghost icon-btn mobile-menu-btn"
              aria-expanded={mobileDrawerOpen}
              onClick={() => setMobileDrawerOpen(true)}
              aria-label="메뉴 열기"
            >
              <Menu size={19} aria-hidden="true" />
            </button>

            {sidebarCollapsed && (
              <button
                type="button"
                className="ghost icon-btn"
                onClick={toggleSidebar}
                aria-label="사이드바 펼치기"
                aria-expanded="false"
                title="사이드바 펼치기 (Ctrl+\\)"
              >
                <PanelLeftOpen size={17} aria-hidden="true" />
              </button>
            )}

            <h1>{title ?? page}</h1>
            <span
              className={`space-pill ${isServerSpace ? "is-server" : "is-personal"}`}
              data-space-badge={isServerSpace ? "server" : "personal"}
            >
              {isServerSpace ? (
                <>
                  <Hash size={12} aria-hidden="true" />
                  <span className="space-pill-text">
                    팀 서버{activeServerObj ? ` · ${activeServerObj.name}` : ""}
                  </span>
                </>
              ) : (
                <>
                  <Home size={12} aria-hidden="true" />
                  <span className="space-pill-text">개인 작업공간</span>
                </>
              )}
            </span>
            {isServerSpace && (
              <a
                href="#홈"
                className="space-return-link"
                title="개인 작업공간으로 돌아가기"
              >
                개인 홈
              </a>
            )}
          </div>

          <div className="topbar-center">
            <button
              type="button"
              className="cmd-trigger"
              onClick={() => setCmdOpen(true)}
              aria-label="빠른 이동 열기"
            >
              <Search size={16} aria-hidden="true" />
              <span className="cmd-trigger-label">검색 또는 빠른 이동</span>
              <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
            </button>
          </div>

          <div className="topbar-right">
            <span
              className={`sync-pill${live ? "" : " is-offline-text"}`}
              title={
                !networkOnline
                  ? "네트워크 연결 끊김"
                  : wsConnected
                    ? "실시간 동기화 연결됨"
                    : "재연결 대기 중"
              }
            >
              <StatusDot
                variant={live ? "success" : "warning"}
                label={
                  !networkOnline
                    ? "네트워크 연결 끊김"
                    : wsConnected
                      ? "실시간 동기화 연결됨"
                      : "재연결 대기 중"
                }
              />
              <span className="sync-pill-text">
                {!networkOnline ? "오프라인" : wsConnected ? "온라인" : "재연결 중"}
              </span>
            </span>

            <button
              type="button"
              className="ghost icon-btn topbar-bell"
              onClick={() => {
                location.hash = "#알림함";
              }}
              aria-label="알림함 열기"
              title="알림함"
            >
              <Bell size={18} aria-hidden="true" />
              {unreadCount > 0 && (
                <span className="topbar-bell-badge tabular" aria-hidden="true">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              )}
            </button>

            <button
              type="button"
              className="ghost icon-btn topbar-theme-btn"
              onClick={() => {
                const next = mode === "dark" ? "light" : "dark";
                toggleMode();
                api("/me/preferences", "PATCH", { theme: next }).catch(() => {});
              }}
              aria-label={mode === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환"}
              title={mode === "dark" ? "라이트 모드" : "다크 모드"}
            >
              {mode === "dark" ? (
                <Sun size={17} aria-hidden="true" />
              ) : (
                <Moon size={17} aria-hidden="true" />
              )}
            </button>

            {isServerSpace && activeServerObj && (
              <button
                type="button"
                className="topbar-new-task-btn"
                onClick={() => window.dispatchEvent(new CustomEvent("synalogue:new-task"))}
              >
                <Plus size={14} aria-hidden="true" />
                <span>새 작업</span>
              </button>
            )}
          </div>
        </div>

        <div className="canvas" ref={canvasRef}>
          {error && (
            <p role="alert" style={{ marginBottom: 14 }}>
              {error}
            </p>
          )}
          {children}
        </div>
      </main>

      {/* On-demand Right Inspector / Thread Detail Panel */}
      {inspector && (
        <aside
          className="inspector-panel"
          aria-label={inspector.title || "상세 패널"}
        >
          <div className="inspector-head">
            <h3>{inspector.title}</h3>
            <button
              type="button"
              className="ghost icon-btn"
              autoFocus
              onClick={closeInspector}
              aria-label="상세 패널 닫기"
            >
              <X size={17} aria-hidden="true" />
            </button>
          </div>
          <div className="inspector-body">{inspector.content}</div>
        </aside>
      )}

      {/* Mobile Slide-over Drawer (Servers + Secondary Nav + Account/Quota/Logout) */}
      {mobileDrawerOpen && (
        <div
          className="mobile-drawer-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileDrawerOpen(false);
          }}
        >
          <div className="mobile-drawer" ref={mobileDrawerRef} role="dialog" aria-modal="true" aria-label="전체 메뉴" tabIndex={-1}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <Brand />
              <button
                type="button"
                className="ghost icon-btn"
                autoFocus
                onClick={() => setMobileDrawerOpen(false)}
                aria-label="메뉴 닫기"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            <div className="stack" style={{ gap: 6 }}>
              <div className="nav-group-label">참여 중인 서버</div>
              <div className="mobile-drawer-servers">
                {servers.map((srv) => (
                  <a
                    key={srv.id}
                    href={`#서버/${srv.id}`}
                    className={`mobile-drawer-server${page === "서버" && activeServerId === srv.id ? " is-active" : ""}`}
                  >
                    <Hash size={14} aria-hidden="true" />
                    {srv.name}
                  </a>
                ))}
                <a
                  href="#서버/new"
                  className="mobile-drawer-server"
                  onClick={() => {
                    setMobileDrawerOpen(false);
                    window.dispatchEvent(new Event("synalogue:open-server-forms"));
                  }}
                >
                  <Plus size={14} aria-hidden="true" />
                  서버 만들기 · 참여
                </a>
              </div>
            </div>

            {pageKeys.includes("소통") && (
              <div className="stack" style={{ gap: 4 }}>
                <div className="nav-group-label">소통</div>
                {renderSocialLinks()}
              </div>
            )}

            <div className="stack" style={{ gap: 4 }}>
              <div className="nav-group-label">추가 메뉴</div>
              {pageKeys
                .filter((k) => !MOBILE_TABS.includes(k))
                .map((k) => {
                  const Icon = NAV_ICONS[k] ?? FileText;
                  return (
                    <a
                      key={k}
                      className="nav-link"
                      aria-current={k === page ? "page" : undefined}
                      href={"#" + k}
                    >
                      <span className="nav-link-main">
                        <Icon size={17} aria-hidden="true" />
                        <span>{k}</span>
                      </span>
                    </a>
                  );
                })}
            </div>

            {page !== "홈" && (
              <div
                className="mobile-drawer-context-slot"
                ref={isMobileViewport ? setTraySlot : null}
              />
            )}

            <div className="stack" style={{ marginTop: "auto", gap: 10 }}>
              <button
                type="button"
                onClick={() => {
                  const next = mode === "dark" ? "light" : "dark";
                  toggleMode();
                  api("/me/preferences", "PATCH", { theme: next }).catch(() => {});
                }}
              >
                {mode === "dark" ? (
                  <Sun size={15} aria-hidden="true" />
                ) : (
                  <Moon size={15} aria-hidden="true" />
                )}
                {mode === "dark" ? "라이트 모드" : "다크 모드"}
              </button>
              <button type="button" aria-expanded={profileOpen}
                onClick={() => setProfileOpen(v => !v)}>
                내 계정 설정
              </button>
              {profileOpen && renderProfileDetails()}
              <button
                type="button"
                onClick={() => void onLogout()}
              >
                <LogOut size={15} aria-hidden="true" />
                로그아웃
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile Persistent Bottom Tab Bar (5 Destinations, >= 44px Touch Targets) */}
      <nav className="mobile-bottom-nav" aria-label="모바일 탐색" inert={mobileDrawerOpen || !!inspector}>
        {MOBILE_TABS.filter((k) => pageKeys.includes(k)).map((k) => {
          const Icon = NAV_ICONS[k] ?? FileText;
          return (
            <a
              key={k}
              href={k === "소통" ? "#소통/대화" : "#" + k}
              aria-current={k === page ? "page" : undefined}
            >
              <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
              <span>{k}</span>
            </a>
          );
        })}
      </nav>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        pages={pageKeys}
        servers={servers}
      />
    </div>
  );
}
