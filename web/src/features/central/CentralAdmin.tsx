// The operator's screen for central sign-in: how the server stands, what it
// tells the central list, who may join, and who is waiting.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api } from "../../lib/api";
import { confirmDialog } from "../../lib/confirmDialog";
import { dateTime, messageOf, SERVER_STATES } from "./texts";
import "./central.css";

type Entry = {
  rules_enabled: boolean;
  rules_text: string;
  password_enabled: boolean;
  has_password: boolean;
  questions_enabled: boolean;
  questions: string[];
  approval_enabled: boolean;
  capacity_enabled: boolean;
  capacity_max: number;
  new_user_quota_bytes: number;
};

type Overview = {
  entry: Entry;
  requests: {
    id: string;
    username: string;
    display_name: string;
    answers: { question: string; answer: string }[];
    created_at: string;
  }[];
  bans: { sub: string; username: string }[];
  members: number;
  unlinked: number;
  linked: { user_id: string; username: string }[];
  server: {
    mode: "local" | "transition" | "central";
    registered: boolean;
    id: string | null;
    origin: string | null;
    state: string | null;
    reason: string | null;
    ends_at: number | null;
    ended: boolean;
    name: string | null;
    description: string | null;
    language: string | null;
    listed: boolean;
    hidden_reason: string | null;
    pending_review: string | null;
    owner_username: string | null;
    last_ok_at: number | null;
    last_error: string | null;
  };
};

const CONDITIONS: Record<string, string> = {
  rules: "규칙 동의",
  password: "입장 비밀번호",
  questions: "가입 질문",
  approval: "운영자 승인",
  capacity: "정원",
};

export default function CentralAdmin({ myId }: { myId: string }) {
  const [data, set] = useState<Overview | null>(null);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [serverSaved, setServerSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      set(await api<Overview>("/operator/central"));
    } catch (e) {
      fail(messageOf(e));
    }
  }, []);
  useEffect(() => void load(), [load]);

  /** Run one change, then show what the server now says. */
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    fail("");
    try {
      await work();
    } catch (e) {
      fail(messageOf(e));
    } finally {
      await load();
      setBusy(false);
    }
  }

  if (!data) {
    return (
      <div className="panel stack" role="status">
        {error || "SynaLogue 계정 로그인 설정을 불러오고 있습니다…"}
      </div>
    );
  }
  const s = data.server;

  if (!s.registered) {
    return (
      <div className="panel stack">
        <h2>SynaLogue 계정 로그인</h2>
        <p>
          아직 켜지 않았습니다. 지금은 기존 방식으로만 로그인합니다.
        </p>
        <p className="muted">
          켜려면 서버 컴퓨터의 터미널에서 서비스 계정으로{" "}
          <code>synalogue central register</code>를 실행하고 안내를 따르세요.
          웹에서는 켤 수 없습니다.
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="panel stack" aria-label="중앙 등록 상태">
        <h2>SynaLogue 계정 로그인</h2>
        {error && <p role="alert">{error}</p>}
        <p>
          상태: <strong>{SERVER_STATES[s.state ?? ""] ?? "확인 전"}</strong>
          {s.owner_username ? ` · 서버 주인 @${s.owner_username}` : ""}
        </p>
        {s.state === "pending" && (
          <p className="muted">
            중앙 관리자의 승인을 기다리는 중입니다. 승인 전에는 운영자만 들어올
            수 있고, 초대와 목록 공개를 쓸 수 없습니다.
          </p>
        )}
        {s.reason && <p>사유: {s.reason}</p>}
        {s.ends_at && (
          <p role="alert">
            {s.ended || s.ends_at * 1000 <= Date.now()
              ? "이용이 종료되었습니다. 터미널에서 synalogue central export <폴더>로 자료를 내보낼 수 있습니다."
              : `${dateTime(s.ends_at)}에 이용이 종료됩니다. 터미널에서 synalogue central export <폴더>로 자료를 내보낼 수 있습니다.`}
          </p>
        )}
        {s.hidden_reason && (
          <p role="alert">
            중앙 관리자가 목록에서 숨겼습니다: {s.hidden_reason}
          </p>
        )}
        <p className="muted central-id">
          서버 ID {s.id} · 주소 {s.origin}
        </p>
        <p className="muted">
          로그인 방식:{" "}
          {s.mode === "central"
            ? "SynaLogue 계정만"
            : s.mode === "transition"
              ? `전환 기간 (기존 로그인과 SynaLogue 계정 모두). 아직 연결하지 않은 사용자 ${data.unlinked}명`
              : "기존 로그인"}
        </p>
        <p className="muted">
          마지막 확인 성공:{" "}
          {s.last_ok_at ? dateTime(s.last_ok_at) : "아직 없음"}
        </p>
        {s.last_error && (
          <p role="alert">
            중앙 확인에 실패했습니다: {s.last_error} 7일 넘게 확인하지 못하면
            사용자의 접속이 멈춥니다.
          </p>
        )}
        <div className="row">
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const r = await api<{ error: string | null }>(
                  "/operator/central/check",
                  "POST",
                  {},
                );
                if (r.error) throw new Error(r.error);
              })
            }
          >
            지금 확인
          </button>
        </div>
      </div>

      <ServerForm
        key={`${s.name}|${s.description}|${s.language}|${s.listed}`}
        server={s}
        busy={busy}
        run={run}
        saved={serverSaved}
        setSaved={setServerSaved}
      />
      <EntryForm entry={data.entry} members={data.members} busy={busy} run={run} />

      <div className="panel stack">
        <h2>참여 신청 ({data.requests.length})</h2>
        {data.requests.length === 0 && (
          <p className="muted">기다리는 신청이 없습니다.</p>
        )}
        {data.requests.map((r) => (
          <div key={r.id} className="central-request">
            <p>
              <strong>{r.display_name}</strong> @{r.username}{" "}
              <small className="muted">
                {new Date(r.created_at).toLocaleString("ko-KR")}
              </small>
            </p>
            {r.answers.map((a, i) => (
              <p key={i} className="central-answer">
                <span className="muted">{a.question}</span>
                <br />
                {a.answer}
              </p>
            ))}
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    api(`/operator/central/requests/${r.id}`, "POST", {
                      approve: true,
                    }),
                  )
                }
              >
                승인
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    api(`/operator/central/requests/${r.id}`, "POST", {
                      approve: false,
                    }),
                  )
                }
              >
                거절
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={async () => {
                  if (
                    await confirmDialog({
                      title: "입장 차단",
                      message: `@${r.username} 계정의 입장을 막을까요? 다시 신청할 수 없게 됩니다.`,
                      confirmLabel: "차단",
                      danger: true,
                    })
                  )
                    void run(() =>
                      api("/operator/central/bans", "POST", {
                        request_id: r.id,
                      }),
                    );
                }}
              >
                차단
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="panel stack">
        <h2>입장 차단</h2>
        <p className="muted">
          차단한 SynaLogue 계정은 초대 코드나 조건과 상관없이 들어올 수 없습니다.
          잠시 막으려면 위 회원 관리의 ‘정지’를 쓰세요.
        </p>
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            const id = String(new FormData(e.currentTarget).get("user"));
            const who = data.linked.find((u) => u.user_id === id);
            if (
              who &&
              (await confirmDialog({
                title: "입장 차단",
                message: `@${who.username} 사용자를 차단할까요? 바로 로그아웃되고 다시 들어올 수 없습니다.`,
                confirmLabel: "차단",
                danger: true,
              }))
            )
              void run(() =>
                api("/operator/central/bans", "POST", { user_id: id }),
              );
          }}
        >
          <label>
            회원
            <select name="user" required defaultValue="">
              <option value="" disabled>
                고르세요
              </option>
              {data.linked
                .filter((u) => u.user_id !== myId)
                .map((u) => (
                  <option key={u.user_id} value={u.user_id}>
                    @{u.username}
                  </option>
                ))}
            </select>
          </label>
          <button type="submit" className="danger" disabled={busy}>
            차단
          </button>
        </form>
        {data.bans.map((b) => (
          <div key={b.sub} className="admin-row">
            <span>@{b.username}</span>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  api(
                    `/operator/central/bans/${encodeURIComponent(b.sub)}`,
                    "DELETE",
                  ),
                )
              }
            >
              차단 해제
            </button>
          </div>
        ))}
        {data.bans.length > 0 && (
          <p className="muted">
            차단을 풀어도 정지 상태는 남습니다. 회원 관리에서 ‘정지 해제’를 눌러야
            다시 들어올 수 있습니다.
          </p>
        )}
      </div>
    </>
  );
}

type Run = (work: () => Promise<unknown>) => Promise<void>;

function ServerForm({
  server,
  busy,
  run,
  saved,
  setSaved,
}: {
  server: Overview["server"];
  busy: boolean;
  run: Run;
  saved: boolean;
  setSaved: (v: boolean) => void;
}) {
  const [confirm, setConfirm] = useState<{
    conditions: string[];
    quota: number;
    body: Record<string, unknown>;
  } | null>(null);

  async function send(body: Record<string, unknown>) {
    const r = await api<{
      need_confirm?: boolean;
      conditions?: string[];
      quota?: number;
    }>("/operator/central/server", "PATCH", body);
    if (r.need_confirm) {
      setConfirm({
        conditions: r.conditions ?? [],
        quota: r.quota ?? 0,
        body,
      });
    } else {
      setConfirm(null);
      setSaved(true);
    }
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const nextListed = f.get("listed") === "on";
    if (server.listed && !nextListed) {
      const ok = await confirmDialog({
        title: "비공개 서버로 전환",
        message:
          "서버를 중앙 목록에서 내리고 비공개로 바꿀까요? 기존 회원은 유지되지만, 새 참여자는 초대 코드가 있어야 들어올 수 있습니다.",
        confirmLabel: "비공개로 전환",
        danger: true,
      });
      if (!ok) return;
    }
    setSaved(false);
    void run(() =>
      send({
        name: f.get("name"),
        description: f.get("description"),
        language: f.get("language"),
        listed: nextListed,
      }),
    );
  }

  return (
    <div className="panel stack">
      <h2>서버 소개와 목록 공개</h2>
      {server.pending_review && (
        <p role="status">
          새 이름·소개는 중앙 관리자의 확인을 기다리고 있습니다.
        </p>
      )}
      <form className="stack" onSubmit={save}>
        <label>
          서버 이름
          <input
            name="name"
            required
            minLength={2}
            maxLength={40}
            defaultValue={server.name ?? ""}
          />
        </label>
        <label>
          소개
          <textarea
            name="description"
            maxLength={300}
            rows={3}
            defaultValue={server.description ?? ""}
          />
        </label>
        <label>
          언어
          <select name="language" defaultValue={server.language ?? "ko"}>
            <option value="ko">한국어</option>
            <option value="en">English</option>
            {server.language &&
              server.language !== "ko" &&
              server.language !== "en" && (
                <option value={server.language}>{server.language}</option>
              )}
          </select>
        </label>
        <label className="central-check">
          <input
            type="checkbox"
            name="listed"
            defaultChecked={server.listed}
            disabled={server.state === "pending"}
          />
          중앙 서버 목록에 공개 (누구나 조건을 갖추면 참여할 수 있습니다)
        </label>
        <p className="muted">
          비공개 서버는 초대 코드를 받은 사람만 참여할 수 있습니다.
        </p>
        <button type="submit" className="primary" disabled={busy}>
          저장
        </button>
        {saved && <p role="status">저장했습니다.</p>}
      </form>
      {confirm && (
        <div className="central-confirm" role="alert">
          <p>
            <strong>목록에 공개하기 전에 확인해 주세요.</strong>
          </p>
          <p>
            참여 조건:{" "}
            {confirm.conditions.length
              ? confirm.conditions.map((c) => CONDITIONS[c] ?? c).join(", ")
              : "없음 (누구나 바로 참여합니다)"}
          </p>
          <p>
            새 사용자마다 저장 공간 {Math.round(confirm.quota / 1e6)} MB를
            씁니다.
          </p>
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  send({ ...confirm.body, confirm_listing: true }),
                )
              }
            >
              확인했고 공개합니다
            </button>
            <button type="button" onClick={() => setConfirm(null)}>
              취소
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function EntryForm({
  entry,
  members,
  busy,
  run,
}: {
  entry: Entry;
  members: number;
  busy: boolean;
  run: Run;
}) {
  const [rules, setRules] = useState(entry.rules_enabled);
  const [password, setPassword] = useState(entry.password_enabled);
  const [questions, setQuestions] = useState(entry.questions_enabled);
  const [approval, setApproval] = useState(entry.approval_enabled);
  const [capacity, setCapacity] = useState(entry.capacity_enabled);
  const [reconsent, setReconsent] = useState(false);
  const [result, setResult] = useState("");

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setResult("");
    void run(async () => {
      const r = await api<{ warning: string | null }>(
        "/operator/central/entry",
        "PUT",
        {
          rules_enabled: rules,
          rules_text: String(f.get("rules_text") ?? entry.rules_text),
          reconsent,
          password_enabled: password,
          password: String(f.get("password") ?? ""),
          questions_enabled: questions,
          questions: questions
            ? [0, 1, 2, 3, 4].map((i) => String(f.get(`q${i}`) ?? ""))
            : entry.questions,
          approval_enabled: approval,
          capacity_enabled: capacity,
          capacity_max: Number(f.get("capacity_max") ?? entry.capacity_max),
          new_user_quota_bytes: Number(f.get("quota")) * 1e6,
        },
      );
      setReconsent(false);
      setResult(r.warning ?? "저장했습니다.");
    });
  }

  const toggle = (
    label: string,
    on: boolean,
    change: (on: boolean) => void,
  ) => (
    <label className="central-check">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => change(e.target.checked)}
      />
      {label}
    </label>
  );

  return (
    <div className="panel stack">
      <h2>참여 조건</h2>
      <p className="muted">
        모두 끄면 아무 조건이 없습니다. 초대 코드를 받은 사람은 비밀번호, 질문,
        승인을 건너뜁니다. 규칙과 정원은 누구에게나 적용됩니다. 지금 회원 {members}
        명.
      </p>
      <form className="stack" onSubmit={save}>
        <fieldset className="stack">
          {toggle("규칙에 동의해야 참여", rules, setRules)}
          {rules && (
            <>
              <label>
                서버 규칙 (5000자까지)
                <textarea
                  name="rules_text"
                  rows={6}
                  maxLength={5000}
                  required
                  defaultValue={entry.rules_text}
                />
              </label>
              <label className="central-check">
                <input
                  type="checkbox"
                  name="reconsent"
                  checked={reconsent}
                  onChange={(e) => setReconsent(e.target.checked)}
                />
                바뀐 규칙을 기존 회원에게도 다시 동의받기
              </label>
            </>
          )}
        </fieldset>

        <fieldset className="stack">
          {toggle("입장 비밀번호", password, setPassword)}
          {password && (
            <label>
              {entry.has_password
                ? "새 입장 비밀번호 (바꾸지 않으면 비워 두세요)"
                : "입장 비밀번호 (4자 이상)"}
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                minLength={4}
                maxLength={128}
                required={!entry.has_password}
              />
            </label>
          )}
        </fieldset>

        <fieldset className="stack">
          {toggle("가입 질문", questions, setQuestions)}
          {questions &&
            [0, 1, 2, 3, 4].map((i) => (
              <label key={i}>
                질문 {i + 1}
                {i === 0 ? "" : " (선택)"}
                <input
                  name={`q${i}`}
                  maxLength={200}
                  required={i === 0}
                  defaultValue={entry.questions[i] ?? ""}
                />
              </label>
            ))}
        </fieldset>

        <fieldset className="stack">
          {toggle("운영자가 승인해야 참여", approval, setApproval)}
        </fieldset>

        <fieldset className="stack">
          {toggle("최대 인원", capacity, setCapacity)}
          {capacity && (
            <label>
              최대 인원 (운영자 포함)
              <input
                name="capacity_max"
                type="number"
                min={1}
                max={100000}
                required
                defaultValue={entry.capacity_max}
              />
            </label>
          )}
        </fieldset>

        <label>
          새 사용자 저장 공간 (MB)
          <input
            name="quota"
            type="number"
            min={1}
            max={1000000}
            required
            defaultValue={Math.round(entry.new_user_quota_bytes / 1e6)}
          />
        </label>
        <button type="submit" className="primary" disabled={busy}>
          참여 조건 저장
        </button>
        {result && <p role="status">{result}</p>}
      </form>
    </div>
  );
}
