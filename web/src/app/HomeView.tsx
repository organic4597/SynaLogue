import { lazy, Suspense, useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import {
  ArrowRight,
  AtSign,
  Bell,
  Bot,
  ChevronRight,
  FilePlus2,
  FileText,
  Hash,
  MessagesSquare,
  Share2,
} from "lucide-react";
import { api, type Me } from "../lib/api";
import { SkeletonList, SkeletonPanel } from "./Skeleton";
import type { NotificationItem } from "../features/notifications/Notifications";

const Workspace = lazy(() => import("../features/workspace/Workspace"));

interface NoteItem {
  id: string;
  title: string;
  version: number;
  owner: boolean;
  trashed: boolean;
}

interface ServerBrief {
  id: string;
  name: string;
}

interface NotificationsPayload {
  items: NotificationItem[];
  unread_count: number;
}

const KIND_LABELS: Record<string, string> = {
  mention: "멘션",
  reply: "답글",
  task: "작업",
  friend_request: "친구 요청",
  message: "메시지",
  group_invite: "그룹 초대",
  friend_accept: "친구 수락",
};

function serverToneIndex(id: string): number {
  let acc = 0;
  for (let i = 0; i < id.length; i += 1) {
    acc = (acc * 31 + id.charCodeAt(i)) % 5;
  }
  return acc;
}

export function HomeView({ me }: { me: Me }) {
  const [notes, setNotes] = useState<NoteItem[] | null>(null);
  const [notesErr, setNotesErr] = useState("");
  const [inbox, setInbox] = useState<NotificationsPayload | null>(null);
  const [inboxErr, setInboxErr] = useState("");
  const [servers, setServers] = useState<ServerBrief[]>([]);
  const [serversLoaded, setServersLoaded] = useState(false);
  const [myAgentsCount, setMyAgentsCount] = useState<number>(0);

  useEffect(() => {
    let alive = true;
    const loadAll = () => {
      api<NoteItem[]>("/notes?summary=1")
        .then((list) => {
          if (alive) setNotes(list ?? []);
        })
        .catch((e) => {
          if (alive) setNotesErr((e as Error).message);
        });

      api<NotificationsPayload>("/notifications?unread_only=true&limit=6")
        .then((res) => {
          if (alive) setInbox(res);
        })
        .catch((e) => {
          if (alive) setInboxErr((e as Error).message);
        });

      api<ServerBrief[] | { servers: ServerBrief[] }>("/servers")
        .then((res) => {
          if (alive) setServers(Array.isArray(res) ? res : (res?.servers ?? []));
        })
        .catch(() => {})
        .finally(() => {
          if (alive) setServersLoaded(true);
        });

      api<{ agents: unknown[] }>("/me/agents")
        .then((res) => {
          if (alive) setMyAgentsCount(res?.agents?.length ?? 0);
        })
        .catch(() => {});
    };

    loadAll();
    const onSync = () => loadAll();
    window.addEventListener("sync", onSync);
    return () => {
      alive = false;
      window.removeEventListener("sync", onSync);
    };
  }, [me.id]);

  const ownNotes = (notes ?? []).filter((n) => n.owner && !n.trashed);
  const sharedNotes = (notes ?? []).filter((n) => !n.owner && !n.trashed);
  const unreadItems = (inbox?.items ?? []).filter((i) => !i.is_read).slice(0, 6);
  const unreadCount = inbox?.unread_count ?? 0;
  const initial = (me.display_name || me.username || "U").slice(0, 1).toUpperCase();
  const todayLabel = new Intl.DateTimeFormat("ko-KR", {
    month: "long",
    day: "numeric",
    weekday: "long",
  }).format(new Date());
  const latestNote = ownNotes[0];

  return (
    <section className="home">
      {/* Moneta-Inspired Atmospheric Impressionist Hero Banner */}
      <section className="home-launch home-moneta-hero" aria-label="오늘의 워크스페이스">
        <div className="home-launch-body">
          <div className="home-launch-meta">
            <span className="home-launch-avatar" aria-hidden="true">
              {initial}
            </span>
            <time>{todayLabel}</time>
            <span className="home-meta-sep" aria-hidden="true">·</span>
            <span>개인 작업공간</span>
          </div>
          <h2 className="home-serif-title">
            <span className="home-serif-primary">{me.display_name}님의 작업 데스크.</span>
            <span className="home-serif-secondary">
              {ownNotes.length > 0
                ? `문서 ${ownNotes.length}개 · 연결 에이전트 ${myAgentsCount}대 · 미확인 알림 ${unreadCount}건.`
                : "사람과 에이전트가 함께 기록하고 협업하는 공간."}
            </span>
          </h2>
        </div>
        <div className="home-launch-actions">
          <a
            className="home-launch-cta"
            href={latestNote ? `#문서/${latestNote.id}` : "#서버"}
          >
            {latestNote ? (
              <>
                <FileText size={15} aria-hidden="true" />
                <span>최근 문서 열기</span>
              </>
            ) : (
              <>
                <MessagesSquare size={15} aria-hidden="true" />
                <span>팀 서버 열기</span>
              </>
            )}
            <ArrowRight size={14} className="trail" aria-hidden="true" />
          </a>
          <a className="home-launch-secondary" href="#에이전트">
            <Bot size={15} aria-hidden="true" />
            <span>에이전트 ({myAgentsCount})</span>
          </a>
        </div>
      </section>

      <div className="home-studio-grid">
        <div className="home-studio-primary stack">
          <section className="home-block home-card-surface" aria-label="이어서 작업">
            <div className="home-section-head">
              <div>
                <h3>이어서 작업</h3>
                <p className="home-section-desc">최근 편집한 개인 문서를 바로 열어 이어서 작성하세요.</p>
              </div>
              {ownNotes.length > 0 && (
                <a href="#문서" className="home-section-link">
                  전체 보기 <ChevronRight size={15} aria-hidden="true" />
                </a>
              )}
            </div>

            {notesErr ? (
              <p role="alert">{notesErr}</p>
            ) : notes === null ? (
              <SkeletonList rows={4} label="문서를 불러오는 중…" />
            ) : ownNotes.length > 0 ? (
              <div className="home-grouped-list">
                {ownNotes.slice(0, 8).map((n) => (
                  <a className="home-entry" key={n.id} href={"#문서/" + n.id}>
                    <FileText size={16} className="home-entry-icon" aria-hidden="true" />
                    <div className="home-entry-body">
                      <span className="home-entry-title">
                        {n.title || "제목 없는 문서"}
                      </span>
                      <span className="home-entry-sub">개인 문서 · v{n.version}</span>
                    </div>
                    <span className="home-entry-pill" aria-hidden="true">
                      열기 <ChevronRight size={13} />
                    </span>
                  </a>
                ))}
              </div>
            ) : (
              <div className="home-empty">
                <p style={{ margin: "0 0 10px" }}>아직 작성한 개인 문서가 없습니다.</p>
                <a className="home-empty-cta" href="#문서">
                  <FilePlus2 size={15} aria-hidden="true" />첫 문서 작성하기
                </a>
              </div>
            )}
          </section>

          {sharedNotes.length > 0 && (
            <section className="home-block home-card-surface" aria-label="공유받은 문서">
              <div className="home-section-head">
                <div>
                  <h3>공유받은 문서</h3>
                  <p className="home-section-desc">동료와 함께 편집하거나 검토 중인 문서입니다.</p>
                </div>
              </div>
              <div className="home-grouped-list">
                {sharedNotes.slice(0, 5).map((n) => (
                  <a className="home-entry" key={n.id} href={"#문서/" + n.id}>
                    <Share2 size={15} className="home-entry-icon" aria-hidden="true" />
                    <div className="home-entry-body">
                      <span className="home-entry-title">
                        {n.title || "제목 없는 문서"}
                      </span>
                      <span className="home-entry-sub">공유 문서 · v{n.version}</span>
                    </div>
                    <span className="home-entry-pill" aria-hidden="true">
                      열기 <ChevronRight size={13} />
                    </span>
                  </a>
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="home-studio-aside stack">
          <section className="home-block home-card-surface" aria-label="미확인 알림">
            <div className="home-section-head">
              <div className="row" style={{ gap: 8 }}>
                <h3>미확인 알림</h3>
                {unreadCount > 0 && (
                  <Badge variant="neutral" label={`${unreadCount}건`} />
                )}
              </div>
              <a href="#알림함" className="home-section-link">
                알림함 <ChevronRight size={15} aria-hidden="true" />
              </a>
            </div>

            {inboxErr ? (
              <p role="alert">{inboxErr}</p>
            ) : inbox === null ? (
              <SkeletonList rows={3} label="알림을 불러오는 중…" />
            ) : unreadItems.length > 0 ? (
              <div className="home-grouped-list">
                {unreadItems.map((item) => (
                  <a className="home-entry" key={item.id} href="#알림함">
                    {item.kind === "mention" ? (
                      <AtSign size={15} className="home-entry-icon" aria-hidden="true" />
                    ) : (
                      <Bell size={15} className="home-entry-icon" aria-hidden="true" />
                    )}
                    <div className="home-entry-body">
                      <span className="home-entry-title">
                        {item.title || item.body || "새 알림"}
                      </span>
                      <span className="home-entry-sub">
                        {KIND_LABELS[item.kind] ?? item.kind}
                        {item.channel_name ? ` · #${item.channel_name}` : ""}
                      </span>
                    </div>
                    <ChevronRight size={15} className="home-entry-trail" aria-hidden="true" />
                  </a>
                ))}
              </div>
            ) : (
              <div className="home-empty">확인하지 않은 알림이 없습니다.</div>
            )}
          </section>

          <section className="home-block home-card-surface" aria-label="참여 중인 팀 서버">
            <div className="home-section-head">
              <h3>참여 중인 팀 서버</h3>
              <a href="#서버" className="home-section-link">
                서버 공간 <ChevronRight size={15} aria-hidden="true" />
              </a>
            </div>
            {!serversLoaded ? (
              <SkeletonList rows={2} label="서버를 불러오는 중…" />
            ) : servers.length === 0 ? (
              <div className="home-empty">
                <p style={{ margin: "0 0 8px" }}>참여 중인 팀 서버가 없습니다.</p>
                <a href="#서버/new" className="home-section-link">
                  새 서버 만들기 또는 참여 <ChevronRight size={14} aria-hidden="true" />
                </a>
              </div>
            ) : (
              <div className="home-grouped-list">
                {servers.slice(0, 6).map((srv) => (
                  <a
                    key={srv.id}
                    href={`#서버/${srv.id}`}
                    className="home-entry home-server-entry"
                  >
                    <span
                      className="home-server-chip"
                      data-tone={serverToneIndex(srv.id)}
                      aria-hidden="true"
                    >
                      {srv.name.trim().slice(0, 2) || "S"}
                    </span>
                    <div className="home-entry-body">
                      <span className="home-entry-title">{srv.name}</span>
                      <span className="home-entry-sub">팀 서버로 이동</span>
                    </div>
                    <span className="home-entry-pill" aria-hidden="true">
                      <Hash size={12} /> 입장
                    </span>
                  </a>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      <Suspense fallback={<SkeletonPanel label="작업 공간을 여는 중…" />}>
        <Workspace me={me} />
      </Suspense>
    </section>
  );
}
