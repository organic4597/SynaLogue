import { useEffect, useState } from "react";
import { FileText, MessageSquare, Moon, ShieldCheck, Sun } from "lucide-react";
import { api } from "../lib/api";
import logo from "../../../docs/assets/synalogue-logo.png";
import { useColorMode } from "./ThemeContext";

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className="brand">
      <img width="28" height="28" alt="" src={logo} />
      {!compact && <span>SynaLogue</span>}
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
    <div className="login-shell">
      <aside className="login-aside" aria-label="서비스 안내">
        <Brand />

        <div className="login-aside-body">
          <p className="login-aside-headline">
            대화가 문서가 되고,
            <br />
            검토가 기록으로 남습니다.
          </p>
          <p className="login-aside-copy">
            초대받은 팀이 채널 대화, 작업 관리, Markdown 문서 작성과 버전 검토를
            하나의 차분한 공간에서 이어갑니다.
          </p>

          <ul className="login-pillars">
            <li>
              <span className="login-pillar-icon" aria-hidden="true">
                <MessageSquare size={16} />
              </span>
              <div>
                <div className="login-pillar-title">서버와 채널 중심 협업</div>
                <div className="login-pillar-desc">
                  대화에서 바로 작업과 결정을 만들고 스레드로 맥락을 유지합니다.
                </div>
              </div>
            </li>
            <li>
              <span className="login-pillar-icon" aria-hidden="true">
                <FileText size={16} />
              </span>
              <div>
                <div className="login-pillar-title">버전 기반 Markdown 문서</div>
                <div className="login-pillar-desc">
                  연결이 끊겨도 초안을 보호하고 충돌 시 양쪽을 안전하게 비교합니다.
                </div>
              </div>
            </li>
            <li>
              <span className="login-pillar-icon" aria-hidden="true">
                <ShieldCheck size={16} />
              </span>
              <div>
                <div className="login-pillar-title">서버 단위 권한 격리</div>
                <div className="login-pillar-desc">
                  개인 문서와 비공개 채널은 허가된 멤버 외에는 보이지 않습니다.
                </div>
              </div>
            </li>
          </ul>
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

          <h1>{signup ? "초대로 가입하기" : "로그인"}</h1>
          <p className="login-subtitle">
            {signup
              ? "운영자가 전달한 초대 코드로 새 계정을 만듭니다."
              : "이메일과 비밀번호로 워크스페이스에 접속하세요."}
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
                  <input
                    name="invite"
                    required
                    placeholder="전달받은 초대 코드 입력"
                  />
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
            <span>
              {signup ? "이미 계정이 있나요?" : "초대 코드를 받으셨나요?"}
            </span>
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
    </div>
  );
}
