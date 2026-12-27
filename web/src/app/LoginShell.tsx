import type { ReactNode } from "react";
import { Moon, Sun } from "lucide-react";
import { useColorMode } from "./ThemeContext";
import { BrandMark } from "./brandMark";

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className="brand">
      <BrandMark className="brand-logo" />
      {!compact && <span>SynaLogue</span>}
    </div>
  );
}

/** The frame of every screen shown before the workspace. */
export function LoginShell({ children }: { children: ReactNode }) {
  const { mode, toggleMode } = useColorMode();
  return (
    <div className="login-shell">
      <aside className="login-aside" aria-label="서비스 안내">
        <Brand />

        <div className="login-aside-body">
          <p className="login-aside-headline">
            대화에서 시작해
            <br />
            한 페이지에 담다.
          </p>
          <p className="login-aside-copy">
            채널에서 나눈 이야기를 작업으로 옮기고,
            <br />
            팀과 함께 문서를 검토하고 다듬으세요.
          </p>
        </div>

        <small className="muted">SynaLogue · 초대제 팀 워크스페이스</small>
      </aside>

      <main className="login-main">
        <button
          type="button"
          className="ghost icon-btn login-theme-btn"
          onClick={toggleMode}
          aria-label={mode === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환"}
          title={mode === "dark" ? "라이트 모드" : "다크 모드"}
        >
          {mode === "dark" ? (
            <Sun size={17} aria-hidden="true" />
          ) : (
            <Moon size={17} aria-hidden="true" />
          )}
        </button>

        <div className="login-card">
          <div className="login-card-mobile-brand">
            <Brand />
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
