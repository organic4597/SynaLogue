import { useState, type FormEvent } from "react";
import type { Me } from "../../lib/api";
import { dropLocalText } from "../../lib/localText";

export default function AccountDelete({
  me,
  onDeleted,
}: {
  me: Me;
  onDeleted?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!open) {
    return (
      <button type="button" className="danger" onClick={() => setOpen(true)}>
        계정 삭제
      </button>
    );
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      // Use fetch directly so a wrong password does not trigger api's global
      // 401 "expired" event and hide the error behind the login screen.
      const response = await fetch("/api/v1/account", {
        method: "DELETE",
        headers: { "X-SynaLogue": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(data?.error || "계정을 삭제하지 못했습니다.");
      }
      dropLocalText();
      if (onDeleted) onDeleted();
      else location.reload();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "계정을 삭제하지 못했습니다.",
      );
      setBusy(false);
    }
  }

  return (
    <section className="panel stack" aria-label="계정 삭제 확인">
      <p>
        @{me.username} 계정의 개인 문서·첨부·로그인 정보가 삭제되고, 팀과 대화
        기록의 이름은 <strong>익명 사용자</strong>로 바뀝니다.
      </p>
      <form className="stack" onSubmit={submit}>
        <label htmlFor="account-delete-password">비밀번호 확인</label>
        <input
          id="account-delete-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
        <div className="row">
          <button type="submit" className="danger" disabled={busy || !password}>
            {busy ? "삭제 중…" : "삭제 실행"}
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setPassword("");
              setError("");
            }}
            disabled={busy}
          >
            취소
          </button>
        </div>
      </form>
    </section>
  );
}
