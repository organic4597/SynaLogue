const AccountDelete=lazy(()=>import("./account_delete"));
const Stepup=lazy(()=>import("./stepup"));
const Search=lazy(()=>import("./search"));
const Notifications=lazy(()=>import("./notifications"));
const Catalog=lazy(()=>import("./catalog"));
const Workspace=lazy(()=>import("./workspace"));
const Support=lazy(()=>import("./support"));
import { createRoot } from "react-dom/client";
import { lazy, Suspense, useState, useEffect } from "react";
import { api, type Me } from "./api";
import logo from "../docs/assets/synalogue-logo.png";
import "./style.css";
const Editor = lazy(() => import("./editor")),
  Team = lazy(() => import("./team")),
  Social = lazy(() => import("./social"));
function Brand() {
  return (
    <div className="brand">
      <img width="48" height="48" alt="" src={logo} />
      SynaLogue
    </div>
  );
}
function Login({ done }: { done: () => void }) {
  const [providers, setProviders] = useState<string[]>([]);
  useEffect(()=>{api<string[]>('/oauth/providers').then(setProviders).catch(()=>fail('외부 로그인 설정을 불러오지 못했습니다.'))},[]);
  const [signup, toggle] = useState(false),
    [busy, setBusy] = useState(false),
    [error, fail] = useState("");
  return (
    <main className="login">
      <div>
        <Brand />
        <h1>{signup ? "초대로 가입하기" : "로그인"}</h1>
        <p className="muted">
          {signup
            ? "운영자가 보낸 초대 코드를 준비하세요."
            : "대화가 지식이 되는 곳."}
        </p>
        <form
          className="stack"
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
                <input name="invite" required />
              </label>
              <label>
                사용자명 (영문 소문자·숫자·밑줄 3~32자)
                <input name="username" pattern="[a-z0-9_]{3,32}" required />
              </label>
              <label>
                표시 이름
                <input name="display_name" required maxLength={60} />
              </label>
            </>
          )}
          <label>
            이메일
            <input name="email" type="email" autoComplete="email" required />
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
          {error && <p role="alert">{error}</p>}
          <button disabled={busy} className="primary">
            {busy ? "확인 중…" : signup ? "가입하기" : "로그인"}
          </button>
          <button
            disabled={busy}
            type="button"
            onClick={() => {
              toggle(!signup);
              fail("");
            }}
          >
            {signup ? "로그인으로 돌아가기" : "초대 코드로 가입"}
          </button>
          {providers.map(provider=><button key={provider} type="button" disabled={busy} onClick={async e=>{
            const form=new FormData(e.currentTarget.form!);
            const fields=signup?{invite:form.get('invite'),username:form.get('username'),display_name:form.get('display_name')}:{};
            setBusy(true);fail('');
            try{const {url}=await api(`/oauth/${provider}/start`,'POST',fields);location.assign(url)}
            catch(e){fail((e as Error).message);setBusy(false)}
          }}>{provider==='google'?'Google':'GitHub'} 계정으로 {signup?'가입':'로그인'}</button>)}
        </form>
      </div>
    </main>
  );
}
function Admin({ me }: { me: Me }) {
  const [data, set] = useState<any>(),
    [err, fail] = useState(""),
    [code, show] = useState("");
  async function run(path = "", method = "GET", body?: unknown) {
    try {
      fail("");
      if (path) {
        const v = await api("/operator" + path, method, body);
        if (v.code) show(v.code);
      }
      set(await api("/operator"));
    } catch (e) {
      fail((e as Error).message);
    }
  }
  useEffect(() => {
    run();
  }, []);
  return (
    <section className="stack">
      <h2>서비스 운영</h2>
      {err && <p role="alert">{err}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run("/invites", "POST", {
            uses: Number(new FormData(e.currentTarget).get("uses")),
          });
        }}
        className="row"
      >
        <label>
          초대 인원
          <input
            type="number"
            min="1"
            max="100"
            name="uses"
            required
            defaultValue="1"
          />
        </label>
        <button className="primary">7일 초대 코드 발급</button>
      </form>
      {code && <output>발급 코드 (한 번만 표시): {code}</output>}
      {!data && !err && "운영 기록을 읽고 있습니다."}
      {data?.invites.map((i: any) => (
        <div className="row" key={i.id}>
          {i.id.slice(-8)} · {i.used_count}/{i.max_uses}명{" "}
          <button onClick={() => run("/invites/" + i.id, "DELETE")}>
            회수
          </button>
        </div>
      ))}
      <h2>회원과 저장 공간</h2>
      {data?.users.map((u: any) => (
        <div className="row" key={u.id}>
          <strong>@{u.username}</strong> {u.used} / {u.quota} B{" "}
          <button
            onClick={() => {
              const q = prompt("새 저장 한도 (바이트)", String(u.quota));
              if (q) run("/users/" + u.id, "PATCH", { quota: Number(q) });
            }}
          >
            한도 변경
          </button>
          {u.id !== me.id && (
            <button
              onClick={() => {
                if (confirm("회원 상태 변경 시 기존 세션을 종료합니다."))
                  run("/users/" + u.id, "PATCH", {
                    state: u.state === "active" ? "suspended" : "active",
                  });
              }}
            >
              {u.state === "active" ? "정지" : "정지 해제"}
            </button>
          )}
        </div>
      ))}
      <h2>최근 감사 기록</h2>
      {data?.audit.map((l: any) => (
        <div key={l.id}>
          {new Date(l.occurred_at).toLocaleString()} · {l.action} · {l.actor_id}
        </div>
      ))}
    </section>
  );
}
function Home({ me }: { me: Me }) {
  const [notes, set] = useState<any[]>(),
    [error, fail] = useState("");
  useEffect(() => {
    api<any[]>("/notes")
      .then(set)
      .catch((e) => fail(e.message));
  }, []);
  return (
    <section className="home">
      <h2>{me.display_name}님의 작업 공간</h2>
      <p className="muted">
        개인 첨부 {Math.ceil(me.used / 1e6)} MB / {me.quota / 1e6} MB
      </p>
      <Workspace me={me}/>
      <AccountDelete me={me}/>
      {error ? (
        <p role="alert">{error}</p>
      ) : !notes ? (
        "문서를 읽고 있습니다."
      ) : (
        [true, false].map((own) => {
          const list = notes.filter((n) => n.owner === own && !n.trashed);
          return (
            <section key={String(own)}>
              <h3>{own ? "이어서 작업" : "공유받은 문서"}</h3>
              {list.length ? (
                list.slice(0, 10).map((n) => (
                  <a className="item" key={n.id} href={"#문서/" + n.id}>
                    {n.title}
                    <small>버전 {n.version}</small>
                  </a>
                ))
              ) : own ? (
                <a href="#문서">첫 문서 작성하기</a>
              ) : (
                <p>아직 공유받은 문서가 없습니다.</p>
              )}
            </section>
          );
        })
      )}
    </section>
  );
}
function route() {
  return decodeURIComponent(location.hash.slice(1).split("/")[0]) || "홈";
}
function App() {
  const [me, set] = useState<Me | null>(),
    [page, nav] = useState(route),
    [error, fail] = useState("");
  function load() {
    fail("");
    api<Me>("/me")
      .then(set)
      .catch((e) => {
        if (e.message !== "로그인이 필요합니다.") fail(e.message);
        set(null);
      });
  }
  useEffect(() => {
    const hash = () => nav(route()),
      expired = () => set(null);
    window.addEventListener("hashchange", hash);
    window.addEventListener("expired", expired);
    load();
    return () => {
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("expired", expired);
    };
  }, []);
  useEffect(() => {
    if (!me) return;
    let ended = false,
      ws: WebSocket,
      timeout: number;
    function connect() {
      ws = new WebSocket("/api/v1/events");
      ws.onmessage = () => window.dispatchEvent(new Event("sync"));
      ws.onclose = () => {
        if (!ended) timeout = window.setTimeout(connect, 5000);
      };
    }
    connect();
    return () => {
      ended = true;
      clearTimeout(timeout);
      ws.close();
    };
  }, [me]);
  if (me === undefined) return <main>세션 확인 중…</main>;
  if (!me)
    return (
      <>
        {error && <p role="alert">{error}</p>}
        <Login done={load} />
      </>
    );
  const pages: Record<string, React.ComponentType<{ me: Me }>> = {
    홈: Home,
    정리: Catalog,
    받은함: Notifications,
    검색: Search,
    지원: Support,
    문서: Editor,
    서버: Team,
    대화: Social,
    ...(me.operator ? { 운영: () => <Stepup me={me}><Admin me={me}/></Stepup>, 지원: () => <Stepup me={me}><Support me={me}/></Stepup> } : {}),
  };
  const Page = Object.hasOwn(pages, page) ? pages[page] : Home;
  return (
    <div className="app">
      <header>
        <Brand />
        <nav aria-label="작업 공간">
          {Object.keys(pages).map((k) => (
            <a
              key={k}
              aria-current={k === page ? "page" : undefined}
              href={"#" + k}
            >
              {k}
            </a>
          ))}
        </nav>
        <footer>
          @{me.username}
          <button
            onClick={async () => {
              try {
                await api("/logout", "POST");
                location.hash = "";
                set(null);
              } catch (e) {
                fail((e as Error).message);
              }
            }}
          >
            로그아웃
          </button>
        </footer>
      </header>
      <main>
        <h1>{page}</h1>
        {error && <p role="alert">{error}</p>}
        <Suspense fallback="화면을 여는 중…">
          <Page key={me.id} me={me} />
        </Suspense>
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
