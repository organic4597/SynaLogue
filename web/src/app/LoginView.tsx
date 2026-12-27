import { useEffect, useState } from "react";
import { api } from "../lib/api";
import {
  CentralSignIn,
  EmergencyLogin,
  useCentralConfig,
} from "../features/central/SignIn";
import { centralError, dateTime } from "../features/central/texts";
import { LoginShell } from "./LoginShell";

export { Brand } from "./LoginShell";

/** `#central-error=…` and `#emergency=…`, read once and removed from the address. */
function takeHash(name: string) {
  const match = location.hash.match(new RegExp(`^#${name}=([\\w-]+)$`));
  if (!match) return "";
  history.replaceState(null, "", location.pathname + location.search);
  return match[1];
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
  const [returned, setReturned] = useState(() => takeHash("central-error"));
  const [emergency, setEmergency] = useState(() => takeHash("emergency"));
  const config = useCentralConfig();

  useEffect(() => {
    api<string[]>("/oauth/providers")
      .then(setProviders)
      .catch(() => fail("외부 로그인 설정을 불러오지 못했습니다."));
  }, []);

  // A link pasted into a tab that already shows this screen.
  useEffect(() => {
    const changed = () => {
      const token = takeHash("emergency");
      if (token) setEmergency(token);
      const errCode = takeHash("central-error");
      if (errCode) setReturned(errCode);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);

  const shownError =
    error || (returned ? centralError(returned) : "") || externalError;

  if (emergency) {
    return (
      <LoginShell>
        <EmergencyLogin
          token={emergency}
          done={done}
          cancel={() => setEmergency("")}
        />
      </LoginShell>
    );
  }

  if (!config) {
    return (
      <LoginShell>
        <p role="status" className="muted">
          로그인 방법을 확인하고 있습니다…
        </p>
      </LoginShell>
    );
  }

  const localForm = config.mode !== "central";
  const central = config.mode !== "local";
  const canSignUp = config.mode === "local";
  const signingUp = signup && canSignUp;

  return (
    <LoginShell>
      <h1>{signingUp ? "초대로 가입하기" : "로그인"}</h1>
      <p className="login-subtitle">
        {signingUp
          ? "운영자가 전달한 초대 코드로 새 계정을 만듭니다."
          : localForm
            ? "이메일과 비밀번호로 워크스페이스에 접속하세요."
            : "SynaLogue 계정으로 이 서버에 접속합니다."}
      </p>

      {config.closed && (
        <p role="alert">
          이 서버는 정지되어 새로 로그인할 수 없습니다.
          {config.ends_at
            ? ` 이용 종료 시각: ${dateTime(config.ends_at)}.`
            : ""}{" "}
          서버 운영자에게 문의해 주세요.
        </p>
      )}

      {!localForm && shownError && <p role="alert">{shownError}</p>}

      {localForm && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            fail("");
            try {
              await api(
                signingUp ? "/signup" : "/login",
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
          {signingUp && (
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
            비밀번호{signingUp ? " (12자 이상)" : ""}
            <input
              name="password"
              type="password"
              autoComplete={signingUp ? "new-password" : "current-password"}
              minLength={signingUp ? 12 : 1}
              required
            />
          </label>

          {shownError && <p role="alert">{shownError}</p>}

          <button className="primary" type="submit" disabled={busy}>
            {busy ? "처리 중…" : signingUp ? "가입하기" : "로그인"}
          </button>
        </form>
      )}

      {localForm && !signingUp && providers.length > 0 && (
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

      {central && !config.closed && (
        <>
          {localForm && <div className="login-divider">또는</div>}
          <CentralSignIn primary={!localForm} />
        </>
      )}

      {config.mode === "transition" && (
        <p className="muted central-hint">
          이 서버에 이미 계정이 있다면 위의 기존 방식으로 로그인한 뒤 설정에서
          SynaLogue 계정을 연결하세요. 새로 참여하는 분은 SynaLogue 계정으로
          로그인하세요.
        </p>
      )}

      {canSignUp && (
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
      )}
    </LoginShell>
  );
}
