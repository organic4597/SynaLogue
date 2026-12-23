import { useEffect, useMemo, useRef, useState } from "react";
import { Compass, FileText, Hash, Moon, Search, Sun, X } from "lucide-react";
import { api } from "../lib/api";
import { useColorMode } from "./ThemeContext";

interface NoteSummary {
  id: string;
  title: string;
  version: number;
  trashed?: boolean;
}

interface ServerSummary {
  id: string;
  name: string;
}

export function CommandPalette({
  open,
  onClose,
  pages,
  servers,
}: {
  open: boolean;
  onClose: () => void;
  pages: string[];
  servers: ServerSummary[];
}) {
  const [query, setQuery] = useState("");
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { mode, toggleMode } = useColorMode();

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const dialog = dialogRef.current!;
    const returnFocus = document.activeElement as HTMLElement | null;
    const openedHash = location.hash;
    dialog.showModal();
    inputRef.current?.focus();
    api<NoteSummary[]>("/notes")
      .then((list) => setNotes((list ?? []).filter((n) => !n.trashed)))
      .catch(() => setNotes([]));
    return () => {
      dialog.close();
      if (location.hash === openedHash && returnFocus?.isConnected) {
        requestAnimationFrame(() => returnFocus.focus());
      }
    };
  }, [open]);


  const q = query.trim().toLowerCase();
  const filteredPages = useMemo(
    () => (q ? pages.filter((p) => p.toLowerCase().includes(q)) : pages),
    [pages, q],
  );
  const filteredServers = useMemo(
    () =>
      (q ? servers.filter((s) => s.name.toLowerCase().includes(q)) : servers).slice(
        0,
        8,
      ),
    [servers, q],
  );
  const filteredNotes = useMemo(
    () =>
      (q ? notes.filter((n) => n.title.toLowerCase().includes(q)) : notes).slice(
        0,
        8,
      ),
    [notes, q],
  );

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="cmd-backdrop"
      aria-label="빠른 이동"
      onCancel={onClose}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.cmd-item'));
        if (event.key === 'Enter' && event.target === inputRef.current) {
          event.preventDefault();
          items[0]?.click();
        }
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const index = items.indexOf(event.target as HTMLButtonElement);
        const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? items.length - 1 : index - 1;
        (items[next] ?? inputRef.current)?.focus();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cmd-dialog">
        <div className="cmd-input-row">
          <Search size={16} aria-hidden="true" className="muted" />
          <input
            ref={inputRef}
            type="search"
            id="command-palette-search"
            name="q"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="화면, 서버, 문서 제목 검색…"
            aria-label="빠른 이동 검색"
          />
          <button
            type="button"
            className="ghost icon-btn"
            onClick={onClose}
            aria-label="빠른 이동 닫기"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="cmd-list">
          {filteredPages.length > 0 && (
            <>
              <div className="cmd-group-title">화면 이동</div>
              {filteredPages.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="cmd-item"
                  onClick={() => {
                    location.hash = "#" + p;
                    onClose();
                  }}
                >
                  <span className="cmd-item-left">
                    <Compass size={15} aria-hidden="true" className="muted" />
                    {p}
                  </span>
                  <small>#{p}</small>
                </button>
              ))}
            </>
          )}

          {filteredServers.length > 0 && (
            <>
              <div className="cmd-group-title">팀 서버</div>
              {filteredServers.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="cmd-item"
                  onClick={() => {
                    location.hash = "#서버/" + s.id;
                    onClose();
                  }}
                >
                  <span className="cmd-item-left">
                    <Hash size={15} aria-hidden="true" className="muted" />
                    {s.name}
                  </span>
                  <small>서버</small>
                </button>
              ))}
            </>
          )}

          {filteredNotes.length > 0 && (
            <>
              <div className="cmd-group-title">문서</div>
              {filteredNotes.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className="cmd-item"
                  onClick={() => {
                    location.hash = "#문서/" + n.id;
                    onClose();
                  }}
                >
                  <span className="cmd-item-left">
                    <FileText size={15} aria-hidden="true" className="muted" />
                    {n.title || "제목 없는 문서"}
                  </span>
                  <span className="version-badge">v{n.version}</span>
                </button>
              ))}
            </>
          )}

          {!q && <>
          <div className="cmd-group-title">환경 설정</div>
          <button
            type="button"
            className="cmd-item"
            onClick={() => {
              toggleMode();
              onClose();
            }}
          >
            <span className="cmd-item-left">
              {mode === "dark" ? (
                <Sun size={15} aria-hidden="true" className="muted" />
              ) : (
                <Moon size={15} aria-hidden="true" className="muted" />
              )}
              {mode === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환"}
            </span>
            <small>{mode === "dark" ? "Light" : "Dark"}</small>
          </button>

          </>}
          {filteredPages.length === 0 &&
            filteredServers.length === 0 &&
            filteredNotes.length === 0 && (
              <p
                className="muted"
                style={{ padding: "12px 10px", fontSize: "0.875rem" }}
              >
                일치하는 화면, 서버, 문서가 없습니다.
              </p>
            )}
        </div>
      </div>
    </dialog>
  );
}
