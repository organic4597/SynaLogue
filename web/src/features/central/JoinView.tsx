// Joining this server after signing in with a central account. The server checks
// every condition again; this screen shows what it says and what comes next.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LoginShell } from "../../app/LoginShell";
import { api } from "../../lib/api";
import { dateTime, messageOf, OPERATOR_CAN_READ } from "./texts";
import "./central.css";

type Gate = {
  server_name: string | null;
  central_username: string;
  central_id: string;
  state:
    | "open"
    | "approved"
    | "pending"
    | "rejected"
    | "invite_required"
    | "full"
    | "closed"
    | "server_pending";
  retry_at: number | null;
  invited: boolean;
  rules: { version: number; text: string } | null;
  password: boolean;
  questions: string[];
  approval: boolean;
  username: string;
  username_taken: boolean;
  transition: boolean;
};

export default function JoinView({
  done,
  leave,
}: {
  done: () => void;
  leave: () => void;
}) {
  const [gate, set] = useState<Gate | null>(null);
  const [error, fail] = useState("");
  const [lost, setLost] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [invite, setInvite] = useState("");

  const load = useCallback(async () => {
    try {
      set(await api<Gate>("/central/join"));
    } catch (e) {
      setLost(messageOf(e));
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function useInvite(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    fail("");
    try {
      const next = await api<Gate>("/central/join/invite", "POST", {
        invite: invite.trim(),
      });
      set(next);
      if (!next.invited) fail("쓸 수 없는 초대 코드입니다. 다시 확인해 주세요.");
    } catch (e) {
      fail(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function join(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!gate) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    fail("");
    try {
      const result = await api<{ status: string; redirect?: string }>(
        "/central/join",
        "POST",
        {
          rules_version: gate.rules?.version,
          password: form.get("password") ?? undefined,
          answers: gate.questions.map((_, i) => String(form.get(`q${i}`) ?? "")),
          username: form.get("username") ?? undefined,
        },
      );
      if (result.status === "pending") setSent(true);
      else if (result.redirect) location.assign(result.redirect);
      else done();
    } catch (e) {
      fail(messageOf(e));
      // Conditions, seats or names may have changed meanwhile.
      await load();
    } finally {
      setBusy(false);
    }
  }

  const back = (
    <button type="button" onClick={leave}>
      로그인 화면으로
    </button>
  );

  if (lost) {
    return (
      <LoginShell>
        <h1>다시 로그인해 주세요</h1>
        <p role="alert">{lost}</p>
        {back}
      </LoginShell>
    );
  }
  if (!gate) {
    return (
      <LoginShell>
        <p role="status" className="muted">
          참여 조건을 확인하고 있습니다…
        </p>
      </LoginShell>
    );
  }

  const name = gate.server_name || "이 서버";
  const state = sent ? "pending" : gate.state;
  const explain: Partial<Record<Gate["state"], [string, string]>> = {
    pending: [
      "승인을 기다리고 있습니다",
      "참여 신청을 보냈습니다. 운영자가 승인하면 SynaLogue 계정으로 다시 로그인해 주세요. 그때 참여가 끝납니다.",
    ],
    rejected: [
      "참여 신청이 거절되었습니다",
      gate.retry_at
        ? `${dateTime(gate.retry_at)} 이후에 다시 신청할 수 있습니다.`
        : "잠시 후 다시 신청할 수 있습니다.",
    ],
    full: [
      "정원이 찼습니다",
      "지금은 새로 참여할 수 없습니다. 서버 운영자에게 자리를 요청해 주세요.",
    ],
    closed: [
      "새로 참여할 수 없습니다",
      "이 서버는 정지된 상태입니다. 서버 운영자에게 문의해 주세요.",
    ],
    server_pending: [
      "아직 열리지 않았습니다",
      "이 서버는 중앙의 승인을 기다리고 있습니다. 승인된 뒤 다시 로그인해 주세요.",
    ],
  };
  const stop = explain[state];
  const canEnterInvite =
    !gate.invited && ["invite_required", "rejected", "pending", "open"].includes(state);
  const inviteForm = (
    <form onSubmit={useInvite}>
      <label>
        초대 코드
        <input
          value={invite}
          maxLength={256}
          autoComplete="off"
          required
          onChange={(e) => setInvite(e.target.value)}
        />
      </label>
      <button type="submit" disabled={busy || !invite.trim()}>
        초대 코드 확인
      </button>
    </form>
  );

  return (
    <LoginShell>
      <h1>{stop ? stop[0] : `${name}에 참여하기`}</h1>
      <p className="login-subtitle">
        SynaLogue 계정 <strong>@{gate.central_username}</strong>
      </p>

      {stop && (
        <p role="status" className="central-message">
          {stop[1]}
        </p>
      )}
      {state === "invite_required" && (
        <p role="status" className="central-message">
          비공개 서버입니다. 운영자에게 초대 코드를 받아 아래에 입력해 주세요.
        </p>
      )}
      {error && (
        <p role="alert" className="central-message">
          {error}
        </p>
      )}

      {(state === "open" || state === "approved") && (
        <form onSubmit={join}>
          <p className="central-notice" role="note">
            {OPERATOR_CAN_READ}
          </p>
          {gate.transition && (
            <p className="muted">
              이 서버에 이미 계정이 있다면 여기서 참여하지 마세요. ‘로그인
              화면으로’ 돌아가 기존 방식으로 로그인한 뒤 설정에서 계정을
              연결하면 문서가 그대로 이어집니다.
            </p>
          )}
          {state === "approved" && (
            <p role="status">운영자가 승인했습니다. 참여를 마쳐 주세요.</p>
          )}
          <label>
            이 서버에서 쓸 사용자 이름 (영문 소문자·숫자·밑줄 3~32자)
            <input
              key={gate.username}
              name="username"
              defaultValue={gate.username}
              pattern="[a-z0-9_]{3,32}"
              required
            />
          </label>
          {gate.username_taken && (
            <p className="muted">
              ‘{gate.username}’은 이미 쓰는 이름입니다. 다른 이름을 적어 주세요.
            </p>
          )}
          {gate.password && (
            <label>
              입장 비밀번호
              <input name="password" type="password" autoComplete="off" required />
            </label>
          )}
          {gate.questions.map((question, i) => (
            <label key={question}>
              {question}
              <textarea name={`q${i}`} maxLength={500} rows={3} required />
            </label>
          ))}
          {gate.rules && (
            <>
              <p className="central-rules-title">서버 규칙</p>
              <div
                className="central-rules"
                role="region"
                aria-label="서버 규칙"
                tabIndex={0}
              >
                {gate.rules.text}
              </div>
              <label className="central-check">
                <input type="checkbox" required />
                위 서버 규칙을 읽었고 동의합니다
              </label>
            </>
          )}
          {gate.approval && (
            <p className="muted">
              운영자가 신청을 승인한 뒤에 들어올 수 있습니다.
            </p>
          )}
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "처리 중…" : gate.approval ? "참여 신청하기" : "참여하기"}
          </button>
        </form>
      )}

      {canEnterInvite &&
        (state === "invite_required" ? (
          <div className="central-invite">{inviteForm}</div>
        ) : (
          <details className="central-invite">
            <summary>초대 코드가 있나요?</summary>
            {inviteForm}
          </details>
        ))}

      <div className="login-switch">{back}</div>
    </LoginShell>
  );
}
