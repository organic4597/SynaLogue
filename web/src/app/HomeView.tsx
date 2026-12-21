import { lazy, Suspense, useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import {
  ArrowRight,
  AtSign,
  Bell,
  ChevronRight,
  FilePlus2,
  FileText,
  MessagesSquare,
  Share2,
} from "lucide-react";
import { api, type Me } from "../lib/api";
import type { NotificationItem } from "../features/notifications/Notifications";

const Workspace = lazy(() => import("../features/workspace/Workspace"));

interface NoteItem {
  id: string;
  title: string;
  version: number;
  owner: boolean;
  trashed: boolean;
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
};

export function HomeView({ me }: { me: Me }) {
  const [notes, setNotes] = useState<NoteItem[] | null>(null);
  const [notesErr, setNotesErr] = useState("");
  const [inbox, setInbox] = useState<NotificationsPayload | null>(null);
  const [inboxErr, setInboxErr] = useState("");

  useEffect(() => {
    let alive = true;
    api<NoteItem[]>("/notes")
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

    const onSync = () => {
      api<NotificationsPayload>("/notifications?unread_only=true&limit=6")
        .then((res) => {
          if (alive) setInbox(res);
        })
        .catch(() => {});
    };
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
      <section className="home-launch" aria-label="오늘의 워크스페이스">
        <div className="home-launch-body">
          <h2>{me.display_name}님, 안녕하세요.</h2>
          <div className="home-launch-meta">
            <span className="home-launch-avatar" aria-hidden="true">
              {initial}
            </span>
            <span>
              <time>{todayLabel}</time> · 내 문서 {ownNotes.length}개 · 공유 문서{" "}
              {sharedNotes.length}개 · 미확인 알림 {unreadCount}개
            </span>
          </div>
        </div>
        <a
          className="home-launch-cta"
          href={latestNote ? `#문서/${latestNote.id}` : "#서버"}
        >
          {latestNote ? (
            <>
              <FileText size={16} aria-hidden="true" />
              <span>최근 문서 열기</span>
            </>
          ) : (
            <>
              <MessagesSquare size={16} aria-hidden="true" />
              <span>대화 열기</span>
            </>
          )}
          <ArrowRight size={15} className="trail" aria-hidden="true" />
        </a>
      </section>

      <section className="home-block" aria-label="이어서 작업">
        <div className="home-section-head">
          <h3>이어서 작업</h3>
          {ownNotes.length > 0 && (
            <a href="#문서" className="home-section-link">
              전체 보기 <ChevronRight size={15} aria-hidden="true" />
            </a>
          )}
        </div>

        {notesErr ? (
          <p role="alert">{notesErr}</p>
        ) : notes === null ? (
          <div className="home-empty">문서를 불러오고 있습니다…</div>
        ) : ownNotes.length > 0 ? (
          <div className="stack" style={{ gap: 2 }}>
            {ownNotes.slice(0, 8).map((n) => (
              <a className="home-entry" key={n.id} href={"#문서/" + n.id}>
                <FileText size={18} className="home-entry-icon" aria-hidden="true" />
                <div className="home-entry-body">
                  <span className="home-entry-title">
                    {n.title || "제목 없는 문서"}
                  </span>
                  <span className="home-entry-sub">내 문서 · Markdown</span>
                </div>
                <Badge variant="neutral" label={`v${n.version}`} />
                <ChevronRight size={16} className="home-entry-chevron" aria-hidden="true" />
              </a>
            ))}
          </div>
        ) : (
          <div className="home-empty">
            <span>아직 작성한 문서가 없습니다. 첫 노트를 시작해 보세요.</span>
            <a
              href="#문서"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontWeight: 600,
              }}
            >
              <FilePlus2 size={15} aria-hidden="true" />첫 문서 작성하기
            </a>
          </div>
        )}
      </section>

      <section className="home-block" aria-label="받은함 요약">
        <div className="home-section-head">
          <h3>
            받은함
            {unreadCount > 0 && <span className="nav-count">{unreadCount}</span>}
          </h3>
          <a href="#받은함" className="home-section-link">
            모두 보기 <ChevronRight size={15} aria-hidden="true" />
          </a>
        </div>

        {inboxErr ? (
          <p role="alert">{inboxErr}</p>
        ) : inbox === null ? (
          <div className="home-empty">알림을 확인하고 있습니다…</div>
        ) : unreadItems.length > 0 ? (
          <div className="stack" style={{ gap: 2 }}>
            {unreadItems.map((item) => (
              <a
                key={item.id}
                href={item.link || "#받은함"}
                className="home-entry"
              >
                <AtSign size={18} className="home-entry-icon" aria-hidden="true" />
                <div className="home-entry-body">
                  <span className="home-entry-title">
                    {item.title || item.body || "새 활동이 있습니다."}
                  </span>
                  <span className="home-entry-sub">
                    {KIND_LABELS[item.kind] ?? "알림"}
                    {item.actor_display_name ? ` · ${item.actor_display_name}` : ""}
                  </span>
                </div>
                <Badge variant="blue" label="새 알림" />
                <ChevronRight size={16} className="home-entry-chevron" aria-hidden="true" />
              </a>
            ))}
          </div>
        ) : (
          <div className="home-empty">
            <span className="row" style={{ gap: 7 }}>
              <Bell size={15} aria-hidden="true" />
              새 알림을 모두 확인했습니다.
            </span>
          </div>
        )}
      </section>

      <section className="home-block" aria-label="공유받은 문서">
        <div className="home-section-head">
          <h3>공유받은 문서</h3>
        </div>

        {notesErr ? (
          <p role="alert">{notesErr}</p>
        ) : notes === null ? (
          <div className="home-empty">공유 문서를 불러오고 있습니다…</div>
        ) : sharedNotes.length > 0 ? (
          <div className="stack" style={{ gap: 2 }}>
            {sharedNotes.slice(0, 8).map((n) => (
              <a className="home-entry" key={n.id} href={"#문서/" + n.id}>
                <Share2 size={18} className="home-entry-icon" aria-hidden="true" />
                <div className="home-entry-body">
                  <span className="home-entry-title">
                    {n.title || "제목 없는 문서"}
                  </span>
                  <span className="home-entry-sub">공유 문서 · Markdown</span>
                </div>
                <Badge variant="neutral" label={`v${n.version}`} />
                <ChevronRight size={16} className="home-entry-chevron" aria-hidden="true" />
              </a>
            ))}
          </div>
        ) : (
          <div className="home-empty">
            <p>아직 공유받은 문서가 없습니다.</p>
          </div>
        )}
      </section>

      <details className="home-secondary-details">
        <summary>내 폴더 · 팀 할 일 · 개인 할 일</summary>
        <Suspense
          fallback={<div className="muted">워크스페이스를 불러오는 중…</div>}
        >
          <Workspace me={me} />
        </Suspense>
      </details>
    </section>
  );
}
