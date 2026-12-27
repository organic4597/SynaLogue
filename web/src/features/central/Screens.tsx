// Screens and notices for members: blocked access, linking an existing account,
// and what is about to happen to the server.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LoginShell } from "../../app/LoginShell";
import { api, type CentralInfo, type Me } from "../../lib/api";
import { dateTime, messageOf, OPERATOR_CAN_READ } from "./texts";
import "./central.css";

export type Blocked = {
  code: string;
  message: string;
  local_username?: string | null;
  central: CentralInfo | null;
};

/** `null` when nothing blocks the signed-in user. */
export async function fetchBlocked(): Promise<Blocked | null> {
  const status = await api<Blocked>("/auth/status");
  return status?.code ? status : null;
}

const NEXT_STEP: Record<string, string> = {
  suspended:
    "문서와 대화는 지워지지 않았습니다. 정지가 풀리면 다시 쓸 수 있습니다.",
  central_unverified:
    "작성해 둔 글과 문서는 지워지지 않습니다. 확인이 다시 되면 이 화면에서 ‘다시 확인’을 눌러 주세요.",
  not_linked:
    "서버 운영자에게 이 계정의 SynaLogue 계정 연결을 요청해 주세요.",
  server_pending: "서버가 승인되면 ‘다시 확인’을 눌러 주세요.",
};

export function BlockedView({
  status,
  retry,
  logout,
}: {
  status: Blocked;
  retry: () => void;
  logout: () => Promise<void>;
}) {
  const [error, fail] = useState("");
  const info = status.central;

  async function signOut() {
    fail("");
    try {
      await logout();
    } catch (e) {
      fail(messageOf(e));
    }
  }

  if (status.code === "rules") {
    return <RulesAgain done={retry} logout={signOut} />;
  }
  return (
    <LoginShell>
      <h1>지금은 들어갈 수 없습니다</h1>
      <p role="alert" className="central-message">
        {status.message}
      </p>
      {info?.reason && status.code === "server_ended" && (
        <p>사유: {info.reason}</p>
      )}
      {NEXT_STEP[status.code] && (
        <p className="central-message">{NEXT_STEP[status.code]}</p>
      )}
      {status.code === "not_linked" && status.local_username && (
        <p className="muted">이 서버의 계정 @{status.local_username}</p>
      )}
      {info?.username && (
        <p className="muted">SynaLogue 계정 @{info.username}</p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="stack">
        <button type="button" className="primary" onClick={retry}>
          다시 확인
        </button>
        <button type="button" onClick={() => void signOut()}>
          로그아웃
        </button>
      </div>
    </LoginShell>
  );
}

/** Changed rules: agree again, or sign out. */
function RulesAgain({
  done,
  logout,
}: {
  done: () => void;
  logout: () => Promise<void>;
}) {
  const [rules, set] = useState<{ version: number; text: string } | null>(null);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api<{ version: number; text: string }>("/central/rules")
      .then(set)
      .catch((e) => fail(messageOf(e)));
  }, []);
  useEffect(load, [load]);

  async function agree(e: FormEvent) {
    e.preventDefault();
    if (!rules) return;
    setBusy(true);
    fail("");
    try {
      await api("/central/rules", "POST", { version: rules.version });
      done();
    } catch (e) {
      fail(messageOf(e));
      load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <LoginShell>
      <h1>바뀐 서버 규칙에 동의해 주세요</h1>
      <p className="login-subtitle">
        동의하면 바로 이어서 쓸 수 있습니다. 문서는 그대로 있습니다.
      </p>
      {error && <p role="alert">{error}</p>}
      {rules && (
        <form onSubmit={agree}>
          <div
            className="central-rules"
            role="region"
            aria-label="서버 규칙"
            tabIndex={0}
          >
            {rules.text}
          </div>
          <label className="central-check" key={rules.version}>
            <input type="checkbox" required />
            위 서버 규칙을 읽었고 동의합니다
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "처리 중…" : "동의하고 계속"}
          </button>
        </form>
      )}
      <div className="login-switch">
        <button type="button" onClick={() => void logout()}>
          로그아웃
        </button>
      </div>
    </LoginShell>
  );
}

const ENDING = ["suspended", "rejected", "removed"];

/** Shown above every page: things the member has to know or do. */
export function CentralNotices({ me }: { me: Me }) {
  const info = me.central;
  if (!info || info.mode === "local") return null;
  const days = info.unverified_since
    ? Math.floor((Date.now() / 1000 - info.unverified_since) / 86400)
    : 0;
  return (
    <>
      {info.server_state && ENDING.includes(info.server_state) && (
        <div className="panel central-notice" role="alert">
          <p>
            <strong>
              {info.ends_at
                ? `이 서버는 ${dateTime(info.ends_at)}에 이용이 종료됩니다.`
                : "이 서버는 이용이 종료될 예정입니다."}
            </strong>
          </p>
          {info.reason && <p>사유: {info.reason}</p>}
          <p>
            그때까지 필요한 문서를 내려받으세요. 새로 로그인할 수 없으니
            로그아웃하지 마세요.
          </p>
        </div>
      )}
      {info.server_state === "pending" && info.owner && (
        <div className="panel central-notice" role="status">
          <p>
            이 서버는 중앙의 승인을 기다리고 있습니다. 승인 전에는 운영자만
            들어올 수 있고, 초대와 목록 공개를 쓸 수 없습니다.
          </p>
        </div>
      )}
      {days >= 1 && (
        <div className="panel central-notice" role="alert">
          <p>
            중앙 서버에서 계정을 {days}일째 확인하지 못했습니다. 7일이 지나면
            접속이 멈춥니다. 서버 운영자에게 알려 주세요.
          </p>
        </div>
      )}
      {!info.linked && info.mode === "transition" && (
        <div className="panel central-notice" role="status">
          <p>
            SynaLogue 계정을 연결해 주세요. 나중에는 SynaLogue 계정으로만
            로그인하게 됩니다. 문서와 설정은 그대로 이어집니다.
          </p>
          <a href="#설정/security">계정 연결하러 가기</a>
        </div>
      )}
    </>
  );
}

/** Settings → security: what is linked, or how to link it (MIG-4). */
export function CentralAccountSection({ me }: { me: Me }) {
  const info = me.central;
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  if (!info || (info.mode === "local" && !info.linked)) return null;

  async function link(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    fail("");
    try {
      const { url } = await api<{ url: string }>("/central/link/start", "POST", {
        password,
      });
      location.assign(url);
    } catch (e) {
      fail(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <section
      className="panel stack user-settings-card"
      aria-label="SynaLogue 계정"
    >
      <strong>SynaLogue 계정</strong>
      {info.linked ? (
        <>
          <p>
            연결됨
            {info.username ? <> — @{info.username}</> : null}
          </p>
          <p className="muted central-id">계정 ID: {info.id}</p>
        </>
      ) : (
        <>
          <p>
            아직 연결하지 않았습니다. 연결해도 문서와 설정은 그대로이고, 다음부터
            SynaLogue 계정으로 로그인할 수 있습니다.
          </p>
          <p className="muted">
            지금 비밀번호를 한 번 더 입력하면 SynaLogue 계정 화면으로 이동합니다.
            돌아온 뒤 어떤 계정끼리 연결하는지 확인합니다.
          </p>
          <form className="stack" onSubmit={link}>
            <label htmlFor="central-link-password">
              이 서버의 비밀번호 (Google·GitHub로만 로그인한다면 비워 두세요)
            </label>
            <input
              id="central-link-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {error && <p role="alert">{error}</p>}
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "이동하는 중…" : "SynaLogue 계정 연결"}
            </button>
          </form>
        </>
      )}
    </section>
  );
}

/** `#link`: the last confirmation before two accounts become one. */
export function LinkConfirm() {
  const [pending, set] = useState<
    { local: string; central: string; central_id: string } | null | undefined
  >(undefined);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [done, setDone] = useState(false);

  useEffect(() => {
    api<typeof pending>("/central/link")
      .then((v) => set(v ?? null))
      .catch((e) => {
        fail(messageOf(e));
        set(null);
      });
  }, []);

  async function answer(yes: boolean) {
    setBusy(true);
    fail("");
    try {
      await api("/central/link", yes ? "POST" : "DELETE", yes ? {} : undefined);
      if (yes) {
        setDone(true);
        window.dispatchEvent(new Event("profile-updated"));
      } else location.hash = "#설정/security";
    } catch (e) {
      fail(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel stack" aria-label="SynaLogue 계정 연결 확인">
      {error && <p role="alert">{error}</p>}
      {done ? (
        <>
          <p role="status">
            연결했습니다. 다음부터 SynaLogue 계정으로 로그인할 수 있습니다.
          </p>
          <a href="#홈">홈으로</a>
        </>
      ) : pending === undefined ? (
        <p role="status">확인하고 있습니다…</p>
      ) : pending === null ? (
        <>
          <p>연결 요청이 없거나 만료되었습니다. 설정에서 다시 시작해 주세요.</p>
          <a href="#설정/security">설정으로</a>
        </>
      ) : (
        <>
          <p>
            이 서버의 계정 <strong>@{pending.local}</strong>에 SynaLogue 계정{" "}
            <strong>@{pending.central}</strong>을 연결할까요?
          </p>
          <p className="muted central-id">SynaLogue 계정 ID: {pending.central_id}</p>
          <p className="muted">
            연결한 뒤에는 그 SynaLogue 계정으로 로그인하면 지금 계정의 문서와
            대화를 그대로 씁니다. {OPERATOR_CAN_READ}
          </p>
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void answer(true)}
            >
              예, 연결합니다
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void answer(false)}
            >
              아니오, 취소
            </button>
          </div>
        </>
      )}
    </section>
  );
}
