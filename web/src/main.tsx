import "./styles/layers.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "./astryx-themes";
import "pretendard/dist/web/variable/pretendardvariable.css";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/p0.css";
import "./styles/motion.css";
import "./styles/skeleton.css";

import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { api, type Me } from "./lib/api";
import { ThemeProvider, useColorMode } from "./app/ThemeContext";
import { InspectorProvider } from "./app/InspectorContext";
import { AppShellFrame } from "./app/AppShellFrame";
import { SkeletonPage } from "./app/Skeleton";
import { ErrorBoundary } from "./app/ErrorBoundary";
import { safeDecode } from "./lib/safeDecode";
import { claimLocalText, dropLocalText } from "./lib/localText";
import { secureBeforeLogout } from "./features/notes/logout";
import { confirmDialog } from "./lib/confirmDialog";
import { LoginView } from "./app/LoginView";
import { REAUTH_DONE } from "./features/central/texts";
import {
  BlockedView,
  CentralNotices,
  fetchBlocked,
  LinkConfirm,
  type Blocked,
} from "./features/central/Screens";
import { HomeView } from "./app/HomeView";
import { AdminView } from "./app/AdminView";

const Editor = lazy(() => import("./features/notes/Editor"));
const Team = lazy(() => import("./features/team/Team"));
const Social = lazy(() => import("./features/social/Social"));
const Catalog = lazy(() => import("./features/catalog/Catalog"));
const Notifications = lazy(
  () => import("./features/notifications/Notifications"),
);
const Search = lazy(() => import("./features/search/Search"));
const Support = lazy(() => import("./features/support/Support"));
const Stepup = lazy(() => import("./features/security/Stepup"));
const AgentOAuthConsent = lazy(() => import("./features/agents/AgentOAuthConsent"));
const MyAgentsPage = lazy(() => import("./features/agents/MyAgentsPage"));
const UserSettings = lazy(() => import("./features/settings/UserSettings"));
const JoinView = lazy(() => import("./features/central/JoinView"));

function route() {
  const key = safeDecode(location.hash.slice(1).split(/[/?]/)[0]) || "홈";
  // 예전 주소(#대화, #대화/{id})와 저장된 시작 화면 값은 소통의 별칭이다.
  return key === "대화" ? "소통" : key;
}

function OperatorAdminPage({ me }: { me: Me }) {
  return (
    <Stepup me={me}>
      <AdminView me={me} />
    </Stepup>
  );
}

function OperatorSupportPage({ me }: { me: Me }) {
  return (
    <Stepup me={me}>
      <Support me={me} />
    </Stepup>
  );
}

function App() {
  const { setPreference } = useColorMode();
  const [me, set] = useState<Me | null | undefined>(undefined);
  const [page, nav] = useState(route);
  const [routeKey, setRouteKey] = useState(() => location.hash);
  const [error, fail] = useState("");
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  // Back from confirming the central account: return to where it was needed.
  useEffect(() => {
    if (page !== "reauth-done") return;
    sessionStorage.setItem(REAUTH_DONE, String(Date.now()));
    location.replace("#설정/security");
  }, [page]);
  const [networkOnline, setNetworkOnline] = useState(() => navigator.onLine);

  useEffect(() => {
    const online = () => setNetworkOnline(true);
    const offline = () => setNetworkOnline(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, []);

  // 로그아웃 전에 보낸 /me 응답이 뒤늦게 와서 다시 로그인된 것처럼 되지 않게 한다.
  const logouts = useRef(0);

  function applyUserPrefs(u: Me) {
    claimLocalText(u.id);
    if (u.preferences) {
      setPreference(u.preferences.theme);
      document.documentElement.dataset.density = u.preferences.density;
      try {
        for (const [sid, cid] of Object.entries(u.preferences.default_channels ?? {})) {
          if (cid) localStorage.setItem(`synalogue:default-channel:${u.id}:${sid}`, cid);
        }
      } catch {
        // ignore storage errors
      }
      const startPage = u.preferences.start_page ?? "홈";
      if (!location.hash && startPage !== "홈") {
        const target = startPage === "대화" ? "소통/대화" : startPage;
        location.hash = `#${target}`;
        nav(route());
        setRouteKey(`#${target}`);
      }
    }
    setBlocked(null);
    set(u);
  }

  /** Signed in but not allowed in: show why, and what can be done. */
  function showBlocked() {
    const since = logouts.current;
    return fetchBlocked().then((status) => {
      if (since !== logouts.current || !status) return false;
      setBlocked(status);
      set(null);
      return true;
    });
  }

  function load() {
    fail("");
    const since = logouts.current;
    api<Me | null>("/me?optional=1")
      .then((u) => {
        if (since !== logouts.current) return;
        if (u) applyUserPrefs(u);
        else {
          setBlocked(null);
          set(null);
        }
      })
      .catch(async (e) => {
        if (
          (e as { status?: number }).status === 403 &&
          (await showBlocked().catch(() => false))
        )
          return;
        fail((e as Error).message);
        set(null);
      });
  }

  useEffect(() => {
    const hash = () => {
      nav(route());
      setRouteKey(location.hash);
    };
    const expired = () => {
      setBlocked(null);
      set(null);
    };
    window.addEventListener("hashchange", hash);
    const onProfile = () => load();
    window.addEventListener("expired", expired);
    window.addEventListener("profile-updated", onProfile);
    load();
    return () => {
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("expired", expired);
      window.removeEventListener("profile-updated", onProfile);
    };
  }, []);

  useEffect(() => {
    if (!me) {
      setWsConnected(false);
      return;
    }
    let ended = false;
    let ws: WebSocket;
    let timeout: number;

    function connect() {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${location.host}/api/v1/events`);
      ws.onopen = () => setWsConnected(true);
      ws.onmessage = () => window.dispatchEvent(new Event("sync"));
      ws.onclose = () => {
        setWsConnected(false);
        if (!ended) {
          // The server closes the connection of an account it no longer lets in.
          showBlocked().catch(() => {});
          timeout = window.setTimeout(connect, 5000);
        }
      };
    }

    connect();
    return () => {
      ended = true;
      window.clearTimeout(timeout);
      ws.close();
    };
  }, [me]);

  useEffect(() => {
    if (!me) return;
    let stopped = false;
    const beat = () => {
      if (stopped || document.hidden || !navigator.onLine) return;
      api("/social/presence/heartbeat", "POST", {}).catch(() => {});
    };
    const onVisible = () => {
      if (!document.hidden) beat();
    };
    beat();
    const timer = window.setInterval(beat, 30000);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [me]);

  async function logout(userId: string) {
    const root = document.getElementById("root")!;
    if (root.inert) return;
    root.inert = true; // 정리하는 동안 새로 입력하지 못하게 한다.
    try {
      const unsaved = await secureBeforeLogout(userId);
      if (
        unsaved &&
        !(await confirmDialog({
          title: "저장하지 못한 문서가 있습니다",
          message: `문서 ${unsaved}개의 입력을 서버에 보관하지 못했습니다. 로그아웃하면 이 내용은 삭제됩니다. 로그아웃할까요?`,
          confirmLabel: "로그아웃",
          danger: true,
        }))
      )
        return;
      try {
        await api("/logout", "POST");
      } catch (e) {
        // 세션이 이미 끝난 경우라면 정리를 마저 한다.
        if ((await api("/me?optional=1").catch(() => undefined)) !== null) throw e;
      }
      logouts.current += 1;
      dropLocalText();
      location.hash = "";
      set(null);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      root.inert = false;
    }
  }

  if (me === undefined) {
    return (
      <main className="loading-shell">
        <SkeletonPage label="세션 확인 중…" />
      </main>
    );
  }

  if (blocked) {
    return (
      <BlockedView
        status={blocked}
        retry={load}
        logout={async () => {
          await api("/logout", "POST");
          logouts.current += 1;
          dropLocalText();
          location.hash = "";
          setBlocked(null);
        }}
      />
    );
  }

  if (!me) {
    if (page === "join") {
      return (
        <Suspense fallback={<SkeletonPage label="화면을 여는 중…" />}>
          <JoinView
            done={() => {
              location.hash = "";
              load();
            }}
            leave={() => {
              location.hash = "";
            }}
          />
        </Suspense>
      );
    }
    return <LoginView done={load} externalError={error} />;
  }

  const pages: Record<string, ComponentType<{ me: Me }>> = {
    홈: HomeView,
    정리: Catalog,
    알림함: Notifications,
    검색: Search,
    지원: Support,
    설정: UserSettings,
    문서: Editor,
    서버: Team,
    에이전트: MyAgentsPage,
    소통: Social,
    ...(me.operator
      ? {
          운영: OperatorAdminPage,
          지원: OperatorSupportPage,
        }
      : {}),
  };

  const isAgentConsent = page === "agent-oauth" || page === "에이전트인증";
  const isLink = page === "link";
  const activePage = isAgentConsent || isLink ? "홈" : (Object.hasOwn(pages, page) ? page : "홈");
  const Page = isAgentConsent
    ? AgentOAuthConsent
    : isLink
      ? LinkConfirm
      : pages[activePage];

  return (
    <AppShellFrame
      me={me}
      page={activePage}
      title={
        isAgentConsent
          ? "에이전트 승인"
          : isLink
            ? "SynaLogue 계정 연결"
            : undefined
      }
      routeKey={routeKey}
      pageKeys={Object.keys(pages)}
      wsConnected={wsConnected}
      networkOnline={networkOnline}
      error={error}
      onLogout={() => logout(me.id)}
    >
      <ErrorBoundary
        key={activePage}
        message="화면을 표시하지 못했습니다. 새로고침하거나 다른 메뉴를 선택해 주세요."
      >
        <CentralNotices me={me} />
        <Suspense fallback={<SkeletonPage label="화면을 여는 중…" />}>
          <Page key={me.id} me={me} />
        </Suspense>
      </ErrorBoundary>
    </AppShellFrame>
  );
}

createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <InspectorProvider>
      <App />
    </InspectorProvider>
  </ThemeProvider>,
);
