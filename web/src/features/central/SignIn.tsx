// The parts of the sign-in screen that belong to central sign-in.
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { messageOf } from "./texts";
import "./central.css";

export type CentralConfig = {
  mode: "local" | "transition" | "central";
  closed?: boolean;
  ends_at?: number | null;
};

/** `null` until known. A server that cannot say signs in the old way. */
export function useCentralConfig() {
  const [config, set] = useState<CentralConfig | null>(null);
  useEffect(() => {
    api<CentralConfig>("/central/config")
      .then((c) => set(c?.mode ? c : { mode: "local" }))
      .catch(() => set({ mode: "local" }));
  }, []);
  return config;
}

export function CentralSignIn({ primary }: { primary: boolean }) {
  const [invite, setInvite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");

  async function start() {
    setBusy(true);
    fail("");
    try {
      const { url } = await api<{ url: string }>("/central/login", "POST", {
        invite: invite.trim() || undefined,
      });
      location.assign(url);
    } catch (e) {
      fail(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <div className="central-signin">
      {error && <p role="alert">{error}</p>}
      <button
        type="button"
        className={primary ? "primary" : undefined}
        disabled={busy}
        onClick={() => void start()}
      >
        {busy ? "이동하는 중…" : "SynaLogue 계정으로 로그인"}
      </button>
      <details>
        <summary>초대 코드가 있나요?</summary>
        <label>
          초대 코드 (처음 참여할 때만 필요합니다)
          <input
            value={invite}
            maxLength={256}
            autoComplete="off"
            onChange={(e) => setInvite(e.target.value)}
          />
        </label>
        <p className="muted">
          코드를 적은 뒤 위의 ‘SynaLogue 계정으로 로그인’을 누르세요.
        </p>
      </details>
    </div>
  );
}

/** The one-time link the operator prints in the terminal. A button, so that a
 *  link preview cannot use it up. */
export function EmergencyLogin({
  token,
  done,
  cancel,
}: {
  token: string;
  done: () => void;
  cancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");

  async function enter() {
    setBusy(true);
    fail("");
    try {
      await api("/central/emergency", "POST", { token });
      done();
    } catch (e) {
      fail(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <>
      <h1>비상 로그인</h1>
      <p className="login-subtitle">
        서버 관리자가 터미널에서 만든 링크입니다. 10분 안에 한 번만 쓸 수 있고
        사용 기록이 남습니다.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="stack">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void enter()}
        >
          {busy ? "확인 중…" : "이 계정으로 들어가기"}
        </button>
        <button type="button" onClick={cancel}>
          일반 로그인 화면으로
        </button>
      </div>
    </>
  );
}
