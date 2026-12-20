import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { api } from "../lib/api";
import logo from "../../../docs/assets/synalogue-logo.png";
import { useColorMode } from "./ThemeContext";

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className="brand">
      <img width="30" height="30" alt="" src={logo} />
      {!compact && <span className="sidebar-brand-text">SynaLogue</span>}
    </div>
  );
}

export function LoginView({
  done,
  externalError,
}: {
  done: () => void;
  externalError?: string;
}) {
  const [providers, setProviders] = useState<string[]>([]);
  const [signup, toggle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const { mode, toggleMode } = useColorMode();

  useEffect(() => {
    api<string[]>("/oauth/providers")
      .then(setProviders)
      .catch(() => fail("외부 로그인 설정을 불러오지 못했습니다."));
  }, []);

  const shownError = error || externalError;

  return (
    <main className="login">
      <div className="login-card">
        <div className="login-head">
          <Brand />
          <button
            type="button"
            className="ghost icon-btn"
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
        </div>

        <h1>{signup ? "초대로 가입하기" : "로그인"}</h1>
        <p className="login-subtitle">
          {signup
            ? "운영자가 전달한 초대 코드로 계정을 만듭니다."
            : "대화·작업·Markdown 문서를 한 흐름으로 잇는 워크스페이스."}
        </p>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            fail("");
            try {
              await api(
                signup ? "/signup" : "/login",
                "POST",
                Object.fromEntries(new FormData(e.currentTarget)),
              );
              done();
            } catch (err) {
              fail((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {signup && (
            <>
              <label>
                초대 코드
                <input name="invite" required placeholder="전달받은 초대 코드 입력" />
              </label>
              <label>
                사용자명 (영문 소문자·숫자·밑줄 3~32자)
                <input
                  name="username"
                  pattern="[a-z0-9_]{3,32}"
                  required
                  placeholder="예: synalogue_user"
                />
              </label>
              <label>
                표시 이름
                <input
                  name="display_name"
                  required
                  maxLength={60}
                  placeholder="팀원에게 표시될 이름"
                />
              </label>
            </>
          )}

          <label>
            이메일
            <input
              name="email"
              type="email"
              autoComplete="email"
              required
              placeholder="name@example.com"
            />
          </label>

          <label>
            비밀번호{signup ? " (12자 이상)" : ""}
            <input
              name="password"
              type="password"
              autoComplete={signup ? "new-password" : "current-password"}
              minLength={signup ? 12 : 1}
              required
            />
          </label>

          {shownError && <p role="alert">{shownError}</p>}

          <button className="primary" type="submit" disabled={busy}>
            {busy ? "처리 중…" : signup ? "가입하기" : "로그인"}
          </button>
        </form>

        {!signup && providers.length > 0 && (
          <>
            <div className="login-divider">또는 외부 계정으로 계속</div>
            <div className="login-oauth">
              {providers.map((p) => (
                <a key={p} href={`/api/v1/oauth/${p}/start`}>
                  {p === "google" ? "Google로 로그인" : "GitHub로 로그인"}
                </a>
              ))}
            </div>
          </>
        )}

        <div className="login-switch">
          <span>{signup ? "이미 계정이 있나요?" : "초대 코드를 받으셨나요?"}</span>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              toggle(!signup);
              fail("");
            }}
          >
            {signup ? "로그인으로 돌아가기" : "초대 코드로 가입"}
          </button>
        </div>
      </div>
    </main>
  );
}
