import { mayKeepLocalText, memoryText } from '../../lib/localText';

// 편집 중인 글은 항상 "어느 문서의 어느 버전에서 시작했는지"와 함께 다닌다.
// 저장은 이 세션만 대상으로 하므로, 선택이나 목록이 바뀌어도 다른 문서·버전에 쓰지 않는다.
export type EditSession<N> = {
  /** 편집을 시작한 서버본. base.version이 If-Match가 된다. */
  base: N;
  /** 화면을 떠난 세션의 글. 화면에 있는 동안에는 editor ref가 최신이다. */
  title: string;
  body: string;
  /** 사용자가 바꾼 뒤 아직 저장되지 않았을 수 있다. */
  touched: boolean;
  /** 서버가 다른 내용으로 바뀌었다. 사용자가 해결할 때까지 문서에 저장하지 않는다. */
  conflicted: boolean;
  /** 이 세션이 만든 복구본에 남기는 표식. 저장에 성공하면 표식이 같은 복구본만 지운다. */
  key: string;
  lease: { id: string; fencing: number; version: number } | null;
};

export type Recovery = {
  title: string;
  body: string;
  baseVersion: number;
  savedAt: string;
  writer?: string;
  /** 아직 해결하지 않은 앞 초안. 글을 이어 붙이지 않고 따로 두어 각 글의 주인이 남는다. */
  older?: Recovery;
};

// 서버에 닿지 않아도 남도록 브라우저에도 둔다. 저장에 성공하면 지운다.
const prefix = (userId: string) => `syna:editor:unsaved:${userId}:`;

export function writeUnsaved(userId: string, noteId: string, value: Recovery) {
  if (!mayKeepLocalText(userId)) return;
  const key = prefix(userId) + noteId;
  memoryText.set(key, value);
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 저장 공간이 없으면 이 탭의 메모리에만 남는다.
  }
}

export function readUnsaved(userId: string, noteId: string): Recovery | null {
  const key = prefix(userId) + noteId;
  const held = memoryText.get(key) as Recovery | undefined;
  if (held) return held;
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    return value && typeof value.body === 'string' && typeof value.title === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function clearUnsaved(userId: string, noteId: string) {
  const key = prefix(userId) + noteId;
  memoryText.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // 지울 수 없으면 다음에 열 때 서버본과 비교해 정리한다.
  }
}

export function serializeConflictDraft(payload: Recovery): string {
  return JSON.stringify({ __synalogue_conflict: 1, ...payload });
}

function toRecovery(value: unknown, fallbackTitle: string): Recovery | undefined {
  const rec = value as Record<string, unknown> | null;
  if (!rec || typeof rec !== 'object' || typeof rec.body !== 'string') return undefined;
  return {
    title: typeof rec.title === 'string' ? rec.title : fallbackTitle,
    body: rec.body,
    baseVersion: typeof rec.baseVersion === 'number' ? rec.baseVersion : 0,
    savedAt: typeof rec.savedAt === 'string' ? rec.savedAt : '',
    writer: typeof rec.writer === 'string' ? rec.writer : undefined,
    older: toRecovery(rec.older, fallbackTitle),
  };
}

export function parseConflictDraft(raw: string, fallbackTitle: string): Recovery {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && '__synalogue_conflict' in parsed) {
      const rec = toRecovery(parsed, fallbackTitle);
      if (rec) return rec;
    }
  } catch {
    // Plain text fallback for externally saved conflict drafts
  }
  return {
    title: fallbackTitle,
    body: raw,
    baseVersion: 0,
    savedAt: '',
  };
}

type Copy = Recovery | null | undefined;

const sameText = (a: Recovery, b: Recovery) => a.title === b.title && a.body === b.body;
const sameOwner = (a: Recovery, b: Recovery) => (a.writer ? a.writer === b.writer : sameText(a, b));

function layers(copy: Copy): Recovery[] {
  const out: Recovery[] = [];
  for (let at = copy; at; at = at.older) out.push({ ...at, older: undefined });
  return out;
}

const build = (list: Recovery[]) =>
  list.reduceRight<Recovery | null>((older, copy) => ({ ...copy, older: older ?? undefined }), null);

/** 앞에 준 것일수록 새것이다. 같은 작성자나 같은 글은 위의 것만 남긴다. */
export function stackRecovery(...copies: Copy[]): Recovery | null {
  const all = copies.flatMap(layers);
  return build(
    all.filter((copy, i) => !all.slice(0, i).some((above) => sameOwner(above, copy) || sameText(above, copy))),
  );
}

export const holdsRecovery = (copy: Copy, done: Recovery) =>
  layers(copy).some((layer) => sameOwner(done, layer));

/** 문서에 저장했거나 해결한 글만 뺀다. */
export const dropRecovery = (copy: Copy, done: Recovery) =>
  build(layers(copy).filter((layer) => !sameOwner(done, layer)));

export function unsavedNoteIds(userId: string): string[] {
  const start = prefix(userId);
  const keys = new Set(memoryText.keys());
  try {
    for (const key of Object.keys(localStorage)) keys.add(key);
  } catch {
    // 메모리에 있는 것만 센다.
  }
  return [...keys].filter((key) => key.startsWith(start)).map((key) => key.slice(start.length));
}

// 문서별 저장 순서. 화면을 다시 열어도(컴포넌트가 새로 생겨도) 앞 저장이 끝나길 기다린다.
const chains = new Map<string, Promise<unknown>>();

export function enqueueSave<T>(noteId: string, job: () => Promise<T>): Promise<T> {
  const run = (chains.get(noteId) ?? Promise.resolve()).then(job);
  const tail: Promise<unknown> = run.catch(() => {}).finally(() => {
    if (chains.get(noteId) === tail) chains.delete(noteId);
  });
  chains.set(noteId, tail);
  return run;
}

export const pendingSave = (noteId: string) => chains.get(noteId);

// 로그아웃 전에 화면에 있는 편집기의 남은 글을 저장하게 한다.
const flushers = new Set<() => Promise<unknown>>();

export function registerFlush(flush: () => Promise<unknown>) {
  flushers.add(flush);
  return () => void flushers.delete(flush);
}

export async function flushSaves() {
  await Promise.allSettled([...flushers].map((flush) => flush()));
  while (chains.size) await Promise.all(chains.values());
}
