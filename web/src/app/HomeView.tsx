import { lazy, Suspense, useEffect, useState } from "react";
import { ArrowRight, FilePlus2, FileText, Share2 } from "lucide-react";
import { api, type Me } from "../lib/api";

const Workspace = lazy(() => import("../features/workspace/Workspace"));
const AccountDelete = lazy(() => import("../features/security/AccountDelete"));

interface NoteItem {
  id: string;
  title: string;
  version: number;
  owner: boolean;
  trashed: boolean;
}

export function HomeView({ me }: { me: Me }) {
  const [notes, set] = useState<NoteItem[]>();
  const [error, fail] = useState("");

  useEffect(() => {
    api<NoteItem[]>("/notes")
      .then(set)
      .catch((e) => fail((e as Error).message));
  }, []);

  const usedMb = Math.ceil(me.used / 1e6);
  const quotaMb = Math.max(1, Math.round(me.quota / 1e6));
  const pct = Math.min(100, Math.round((me.used / Math.max(1, me.quota)) * 100));

  return (
    <section className="home">
      <div className="home-hero">
        <div>
          <h2>{me.display_name}님의 작업 공간</h2>
          <p className="muted">
            최근 문서를 이어서 쓰거나 팀 서버·대화로 빠르게 이동하세요.
          </p>
        </div>

        <div className="quota-box">
          <div className="quota-meta">
            <span>개인 첨부 용량</span>
            <span>
              {usedMb} MB / {quotaMb} MB ({pct}%)
            </span>
          </div>
          <div
            className="quota-track"
            role="progressbar"
            aria-label="개인 첨부 용량 사용률"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="quota-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      </div>

      {error ? (
        <p role="alert">{error}</p>
      ) : !notes ? (
        <div className="panel muted">문서를 읽고 있습니다.</div>
      ) : (
        <div className="home-grid">
          {[true, false].map((own) => {
            const list = notes.filter((n) => n.owner === own && !n.trashed);
            return (
              <section key={String(own)} className="home-section">
                <div className="home-section-head">
                  <h3 className="row" style={{ gap: 7 }}>
                    {own ? (
                      <FileText size={16} aria-hidden="true" className="muted" />
                    ) : (
                      <Share2 size={16} aria-hidden="true" className="muted" />
                    )}
                    {own ? "이어서 작업" : "공유받은 문서"}
                  </h3>
                  <a
                    href="#문서"
                    style={{
                      fontSize: "0.8125rem",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      textDecoration: "none",
                    }}
                  >
                    전체 보기
                    <ArrowRight size={13} aria-hidden="true" />
                  </a>
                </div>

                {list.length ? (
                  <div className="stack" style={{ gap: 2 }}>
                    {list.slice(0, 10).map((n) => (
                      <a className="item" key={n.id} href={"#문서/" + n.id}>
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {n.title || "제목 없는 문서"}
                        </span>
                        <span className="version-badge">버전 {n.version}</span>
                      </a>
                    ))}
                  </div>
                ) : own ? (
                  <div className="home-empty">
                    <span>아직 작성한 문서가 없습니다. 첫 노트를 만들어 보세요.</span>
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
                ) : (
                  <div className="home-empty">
                    <p>아직 공유받은 문서가 없습니다.</p>
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <Suspense fallback={<div className="panel muted">워크스페이스 불러오는 중…</div>}>
        <Workspace me={me} />
      </Suspense>

      <div className="home-danger-zone">
        <Suspense fallback={null}>
          <AccountDelete me={me} />
        </Suspense>
      </div>
    </section>
  );
}
