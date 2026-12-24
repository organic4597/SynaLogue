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

import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { api, type Me } from "./lib/api";
import { ThemeProvider, useColorMode } from "./app/ThemeContext";
import { InspectorProvider } from "./app/InspectorContext";
import { AppShellFrame } from "./app/AppShellFrame";
import { SkeletonPage } from "./app/Skeleton";
import { ErrorBoundary } from "./app/ErrorBoundary";
import { safeDecode } from "./lib/safeDecode";
import { LoginView } from "./app/LoginView";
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

function route() {
  return safeDecode(location.hash.slice(1).split(/[/?]/)[0]) || "홈";
}

function App() {
  const { setPreference } = useColorMode();
  const [me, set] = useState<Me | null | undefined>(undefined);
  const [page, nav] = useState(route);
  const [routeKey, setRouteKey] = useState(() => location.hash);
  const [error, fail] = useState("");
  const [wsConnected, setWsConnected] = useState(false);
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

  function applyUserPrefs(u: Me) {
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
        location.hash = `#${startPage}`;
        nav(startPage);
        setRouteKey(`#${startPage}`);
      }
    }
    set(u);
  }

  function load() {
    fail("");
    api<Me | null>("/me?optional=1")
      .then((u) => {
        if (u) applyUserPrefs(u);
        else set(null);
      })
      .catch((e) => {
        fail((e as Error).message);
        set(null);
      });
  }

  useEffect(() => {
    const hash = () => {
      nav(route());
      setRouteKey(location.hash);
    };
    const expired = () => set(null);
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
        if (!ended) timeout = window.setTimeout(connect, 5000);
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

  if (me === undefined) {
    return (
      <main className="loading-shell">
        <SkeletonPage label="세션 확인 중…" />
      </main>
    );
  }

  if (!me) {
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
    대화: Social,
    ...(me.operator
      ? {
          운영: () => (
            <Stepup me={me}>
              <AdminView me={me} />
            </Stepup>
          ),
          지원: () => (
            <Stepup me={me}>
              <Support me={me} />
            </Stepup>
          ),
        }
      : {}),
  };

  const isAgentConsent = page === "agent-oauth" || page === "에이전트인증";
  const activePage = isAgentConsent ? "홈" : (Object.hasOwn(pages, page) ? page : "홈");
  const Page = isAgentConsent ? AgentOAuthConsent : pages[activePage];

  return (
    <AppShellFrame
      me={me}
      page={activePage}
      routeKey={routeKey}
      pageKeys={Object.keys(pages)}
      wsConnected={wsConnected}
      networkOnline={networkOnline}
      error={error}
      onLogout={async () => {
        try {
          await api("/logout", "POST");
          location.hash = "";
          set(null);
        } catch (e) {
          fail((e as Error).message);
        }
      }}
    >
      <ErrorBoundary
        key={activePage}
        message="화면을 표시하지 못했습니다. 새로고침하거나 다른 메뉴를 선택해 주세요."
      >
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
