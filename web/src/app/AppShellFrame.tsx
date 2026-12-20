import { useEffect, useState, type ReactNode } from "react";
import {
  FileText,
  FolderKanban,
  Hash,
  Home,
  Inbox,
  LifeBuoy,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Shield,
  Sun,
} from "lucide-react";
import type { Me } from "../lib/api";
import { Brand } from "./LoginView";
import { CommandPalette } from "./CommandPalette";
import { useColorMode } from "./ThemeContext";

interface NavGroupDef {
  label: string;
  items: string[];
}

const NAV_GROUPS: NavGroupDef[] = [
  { label: "워크스페이스", items: ["홈", "받은함", "검색"] },
  { label: "지식 · 문서", items: ["문서", "정리"] },
  { label: "협업 · 소통", items: ["서버", "대화"] },
  { label: "지원 · 관리", items: ["지원", "운영"] },
];

const NAV_ICONS: Record<string, typeof Home> = {
  홈: Home,
  받은함: Inbox,
  검색: Search,
  문서: FileText,
  정리: FolderKanban,
  서버: Hash,
  대화: MessageSquare,
  지원: LifeBuoy,
  운영: Shield,
};

export function AppShellFrame({
  me,
  page,
  pageKeys,
  wsConnected,
  error,
  onLogout,
  children,
}: {
  me: Me;
  page: string;
  pageKeys: string[];
  wsConnected: boolean;
  error: string;
  onLogout: () => Promise<void>;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const { mode, toggleMode } = useColorMode();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const initial = (me.display_name || me.username || "U").slice(0, 1).toUpperCase();

  return (
    <div className={`app${collapsed ? " is-collapsed" : ""}`}>
      <header className="app-sidebar">
        <div className="sidebar-top">
          <Brand compact={collapsed} />
          <button
            type="button"
            className="ghost icon-btn sidebar-collapse-btn"
            onClick={() => setCollapsed((v) => !v)}
            aria-label={collapsed ? "사이드바 펼치기" : "사이드바 접기"}
            title={collapsed ? "사이드바 펼치기" : "사이드바 접기"}
          >
            {collapsed ? (
              <PanelLeftOpen size={17} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={17} aria-hidden="true" />
            )}
          </button>
        </div>

        <button
          type="button"
          className="sidebar-cmd"
          onClick={() => setCmdOpen(true)}
          aria-label="빠른 이동 열기 (Ctrl+K)"
        >
          <span className="sidebar-cmd-left">
            <Search size={15} aria-hidden="true" />
            <span className="sidebar-cmd-label">빠른 이동</span>
          </span>
          <kbd className="sidebar-cmd-kbd">⌘K</kbd>
        </button>

        <nav className="app-nav" aria-label="작업 공간">
          {NAV_GROUPS.map((group) => {
            const visible = group.items.filter((k) => pageKeys.includes(k));
            if (visible.length === 0) return null;
            return (
              <div key={group.label} className="nav-group">
                <div className="nav-section-label">{group.label}</div>
                {visible.map((k) => {
                  const Icon = NAV_ICONS[k] ?? FileText;
                  return (
                    <a
                      key={k}
                      aria-current={k === page ? "page" : undefined}
                      href={"#" + k}
                      title={collapsed ? k : undefined}
                    >
                      <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
                      <span className="nav-link-label">{k}</span>
                    </a>
                  );
                })}
              </div>
            );
          })}
        </nav>

        <footer className="sidebar-footer">
          <div className="user-card">
            <div className="user-avatar" aria-hidden="true">
              {initial}
            </div>
            <div className="user-meta">
              <span className="user-name">{me.display_name}</span>
              <span className="user-handle">@{me.username}</span>
            </div>
          </div>

          <div className="sidebar-footer-actions">
            <button
              type="button"
              className="ghost icon-btn"
              onClick={toggleMode}
              aria-label={mode === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환"}
              title={mode === "dark" ? "라이트 모드" : "다크 모드"}
            >
              {mode === "dark" ? (
                <Sun size={16} aria-hidden="true" />
              ) : (
                <Moon size={16} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className="logout-btn"
              onClick={() => void onLogout()}
              aria-label="로그아웃"
            >
              <LogOut size={15} aria-hidden="true" />
              <span className="logout-label">로그아웃</span>
            </button>
          </div>
        </footer>
      </header>

      <main className="app-main">
        <div className="main-topbar">
          <div className="main-topbar-left">
            <h1>{page}</h1>
          </div>
          <div className="main-topbar-right">
            <span
              className="sync-pill"
              title={wsConnected ? "실시간 동기화 연결됨" : "재연결 대기 중"}
            >
              <span
                className={`sync-dot${wsConnected ? "" : " is-offline"}`}
                aria-hidden="true"
              />
              <span className="sync-pill-text">
                {wsConnected ? "실시간 연결" : "재연결 중"}
              </span>
            </span>
          </div>
        </div>

        <div className="main-content">
          {error && (
            <p role="alert" style={{ marginBottom: 16 }}>
              {error}
            </p>
          )}
          {children}
        </div>
      </main>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        pages={pageKeys}
      />
    </div>
  );
}
