import { useEffect, useState } from "react";
import { KeyRound, RefreshCw, ShieldAlert, Trash2, Users } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { api, type Me } from "../lib/api";
import { confirmDialog } from '../lib/confirmDialog';
import CentralAdmin from "../features/central/CentralAdmin";

interface AdminUser {
  id: string;
  username: string;
  state: string;
  quota: number;
  used: number;
}

interface AdminInvite {
  id: string;
  max_uses: number;
  used_count: number;
  expires_at: string;
}

interface AdminAudit {
  id: string;
  occurred_at: string;
  action: string;
  actor_id: string | null;
  target_id: string | null;
}

interface OperatorOverview {
  users: AdminUser[];
  invites: AdminInvite[];
  audit: AdminAudit[];
}

export function AdminView({ me }: { me: Me }) {
  const [data, setData] = useState<OperatorOverview | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");

  function load() {
    fail("");
    api<OperatorOverview>("/operator")
      .then(setData)
      .catch((e) => fail((e as Error).message));
  }

  useEffect(load, []);

  async function createInvite(uses: number) {
    setBusy(true);
    fail("");
    try {
      const r = await api<{ code: string }>("/operator/invites", "POST", { uses });
      setCode(r.code);
      load();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revokeInvite(id: string) {
    setBusy(true);
    fail("");
    try {
      await api(`/operator/invites/${id}`, "DELETE");
      load();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function manageUser(
    id: string,
    payload: { state?: "active" | "suspended"; quota?: number },
  ) {
    setBusy(true);
    fail("");
    try {
      await api(`/operator/users/${id}`, "PATCH", payload);
      load();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-grid">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <p className="muted">가입 초대, 계정 상태, 용량 및 감사 기록을 관리합니다.</p>
        <button type="button" onClick={load} disabled={busy}>
          <RefreshCw size={14} aria-hidden="true" />
          새로고침
        </button>
      </div>

      {error && <p role="alert">{error}</p>}

      <CentralAdmin myId={me.id} />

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
            void createInvite(Number(f.get("uses")));
          }}
        >
          <label className="row" style={{ gap: 6, fontSize: "0.875rem" }}>
            사용 인원 (1~100)
            <input
              name="uses"
              type="number"
              min="1"
              max="100"
              defaultValue="1"
              style={{ width: 92 }}
            />
          </label>
          <button className="primary" type="submit" disabled={busy}>
            초대 발급
          </button>
        </form>
        {code && (
          <div role="status">
            발급된 초대 코드 (7일 유효): <code>{code}</code>
          </div>
        )}
        {data && data.invites.length > 0 && (
          <div className="stack" style={{ gap: 4 }}>
            <small className="muted">활성 초대 ({data.invites.length}건)</small>
            {data.invites.map((inv) => (
              <div key={inv.id} className="admin-row">
                <div className="row" style={{ gap: 8 }}>
                  <Badge variant="neutral" label={`${inv.used_count} / ${inv.max_uses}`} />
                  <small className="muted">
                    만료: {new Date(inv.expires_at).toLocaleString("ko-KR")}
                  </small>
                </div>
                <button
                  type="button"
                  className="danger"
                  disabled={busy}
                  onClick={() => void revokeInvite(inv.id)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  회수
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="panel stack">
        <h2 className="row" style={{ gap: 8 }}>
          <Users size={17} aria-hidden="true" className="muted" />
          회원 관리 ({data?.users.length ?? 0})
        </h2>
        <div>
          {!data ? (
            <p className="muted">회원 목록을 불러오고 있습니다…</p>
          ) : (
            data.users.map((u) => (
              <div key={u.id} className="admin-row">
                <div className="row" style={{ gap: 8 }}>
                  <strong>@{u.username}</strong>
                  <Badge variant={u.state === "active" ? "success" : "warning"} label={u.state} />
                  <small className="muted">
                    사용 {Math.ceil(u.used / 1e6)} MB
                  </small>
                </div>
                <div className="row">
                  <label className="row" style={{ gap: 4, fontSize: "0.8rem" }}>
                    <span className="muted">한도(MB)</span>
                    <input
                      aria-label={`${u.username} 첨부 한도(MB)`}
                      type="number"
                      min="1"
                      max="10240"
                      defaultValue={Math.round(u.quota / 1e6)}
                      style={{ width: 92 }}
                      onBlur={(e) => {
                        const mb = Number(e.target.value);
                        if (mb > 0 && mb * 1e6 !== u.quota) {
                          void manageUser(u.id, { quota: mb * 1e6 });
                        }
                      }}
                    />
                  </label>
                  {u.id !== me.id && (
                    <button
                      type="button"
                      disabled={busy}
                      className={u.state === "active" ? "danger" : undefined}
                      onClick={async () => {
                        const next =
                          u.state === "active" ? "suspended" : "active";
                        if (
                          next === "active" ||
                          (await confirmDialog({
                            title: "계정 정지",
                            message: `${u.username} 계정을 정지할까요?`,
                            confirmLabel: "정지",
                            danger: true,
                          }))
                        ) {
                          void manageUser(u.id, { state: next });
                        }
                      }}
                    >
                      {u.state === "active" ? "정지" : "정지 해제"}
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel stack">
        <h2 className="row" style={{ gap: 8 }}>
          <ShieldAlert size={17} aria-hidden="true" className="muted" />
          최근 감사 기록
        </h2>
        <div className="scroll">
          {!data ? (
            <p className="muted">감사 기록을 불러오고 있습니다…</p>
          ) : data.audit.length === 0 ? (
            <p className="muted">감사 기록이 없습니다.</p>
          ) : (
            data.audit.map((l) => (
              <div key={l.id} className="audit-line">
                {new Date(l.occurred_at).toLocaleString("ko-KR")} · {l.action} ·{" "}
                {l.actor_id ?? "system"}
              </div>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
