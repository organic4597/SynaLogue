import { api } from '../../lib/api';
import {
  flushSaves,
  parseConflictDraft,
  readUnsaved,
  serializeConflictDraft,
  stackRecovery,
  unsavedNoteIds,
} from './editSession';

// 응답이 없는 요청 때문에 로그아웃이 멈추지 않게 한다. 시간이 지나면 저장 못 한 것으로 본다.
const LIMIT_MS = 10_000;
const within = (work: Promise<unknown>) =>
  Promise.race([work.catch(() => {}), new Promise((resolve) => setTimeout(resolve, LIMIT_MS))]);

const plain = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

/** 사본 하나가 문서 본문이나 서버 복구 초안에 있게 만든다. */
async function secure(userId: string, noteId: string, raw: string | undefined) {
  const copy = readUnsaved(userId, noteId);
  if (!copy) return;
  const note = await api<{ title: string; body: string }>(`/notes/${encodeURIComponent(noteId)}`)
    .catch(() => null);
  const saved = note && note.title === copy.title && plain(note.body) === plain(copy.body);
  if (saved && !copy.older) return;
  const next = stackRecovery(saved ? copy.older : copy, raw ? parseConflictDraft(raw, '') : null);
  if (!next || serializeConflictDraft(next) === raw) return;
  await api('/drafts', 'PUT', { target: `conflict:${noteId}`, body: serializeConflictDraft(next) });
}

/** 로그아웃 전에 저장을 마치고, 남은 글은 서버 복구 초안으로 옮긴다. 옮기지 못한 문서 수를 돌려준다. */
export async function secureBeforeLogout(userId: string): Promise<number> {
  await within(flushSaves());
  const pending = unsavedNoteIds(userId);
  if (!pending.length) return 0;
  const secured = new Set<string>();
  await within(
    api<{ target: string; body: string }[]>('/drafts').then((drafts) =>
      Promise.allSettled(
        pending.map(async (noteId) => {
          await secure(userId, noteId, drafts.find((d) => d.target === `conflict:${noteId}`)?.body);
          secured.add(noteId);
        }),
      ),
    ),
  );
  // 그사이 저장에 성공해 사본이 지워진 문서는 잃을 것이 없다.
  return pending.filter((noteId) => !secured.has(noteId) && readUnsaved(userId, noteId)).length;
}
