import { useEffect, useState } from "react";
import { KeyRound, ShieldAlert, Users } from "lucide-react";
import { api, type Me } from "../lib/api";

export function AdminView({ me }: { me: Me }) {
  const [data, set] = useState<any>();
  const [code, setCode] = useState("");
  const [error, fail] = useState("");

  function load() {
    api<any>("/admin/overview")
      .then(set)
      .catch((e) => fail((e as Error).message));
  }

  useEffect(load, []);

  async function act(path: string, body?: unknown) {
    fail("");
    try {
      const r = await api<any>(path, "POST", body);
      if (r.code) setCode(r.code);
      load();
    } catch (e) {
      fail((e as Error).message);
    }
  }

  return (
    <section className="admin-grid">
      {error && <p role="alert">{error}</p>}

      <div className="panel stack">
        <h2 className="row" style={{ gap: 8 }}>
          <KeyRound size={17} aria-hidden="true" className="muted" />
          가입 초대 발급
        </h2>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            act("/admin/invites", {
              max_uses: Number(f.get("max_uses")),
              hours: Number(f.get("hours")),
            });
          }}
        >
          <label className="row" style={{ gap: 6, fontSize: "0.875rem" }}>
            사용 횟수
            <input
              name="max_uses"
              type="number"
              min="1"
              max="100"
              defaultValue="1"
              style={{ width: 88 }}
            />
          </label>
          <label className="row" style={{ gap: 6, fontSize: "0.875rem" }}>
            만료(시간)
            <input
              name="hours"
              type="number"
              min="1"
              max="720"
              defaultValue="72"
              style={{ width: 96 }}
            />
          </label>
          <button className="primary" type="submit">
            초대 발급
          </button>
        </form>
        {code && (
          <div role="status">
            발급된 초대 코드: <code>{code}</code>
          </div>
        )}
      </div>

      <div className="panel stack">
        <h2 className="row" style={{ gap: 8 }}>
          <Users size={17} aria-hidden="true" className="muted" />
          회원 관리
        </h2>
        <div>
          {data?.users.map((u: any) => (
            <div key={u.id} className="admin-row">
              <div className="row" style={{ gap: 8 }}>
                <strong>{u.display_name}</strong>
                <span className="muted">@{u.username}</span>
                <span className="version-badge">{u.state}</span>
              </div>
              <div className="row">
                <input
                  aria-label={`${u.username} 첨부 한도(MB)`}
                  type="number"
                  min="1"
                  max="2048"
                  defaultValue={Math.round(u.quota / 1e6)}
                  style={{ width: 96 }}
                  onBlur={(e) => {
                    const mb = Number(e.target.value);
                    if (mb > 0 && mb * 1e6 !== u.quota)
                      act(`/admin/users/${u.id}/manage`, {
                        action: "quota",
                        quota: mb * 1e6,
                      });
                  }}
                />
                {u.id !== me.id && (
                  <button
                    type="button"
                    className={u.state === "active" ? "danger" : undefined}
                    onClick={() => {
                      const next = u.state === "active" ? "suspended" : "active";
                      if (
                        next === "active" ||
                        confirm(`${u.username} 계정을 정지할까요?`)
                      ) {
                        act(`/admin/users/${u.id}/manage`, {
                          action: "state",
                          state: next,
                        });
                      }
                    }}
                  >
                    {u.state === "active" ? "정지" : "정지 해제"}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="panel stack">
        <h2 className="row" style={{ gap: 8 }}>
          <ShieldAlert size={17} aria-hidden="true" className="muted" />
          최근 감사 기록
        </h2>
        <div className="scroll">
          {data?.audit.map((l: any) => (
            <div key={l.id} className="audit-line">
              {new Date(l.occurred_at).toLocaleString()} · {l.action} · {l.actor_id}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
