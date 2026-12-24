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
  /** 복구 초안 자리에 이미 있던 다른 초안. 새 초안에 이어 붙여 잃지 않는다. */
  older?: Recovery | null;
  lease: { id: string; fencing: number; version: number } | null;
};

export type Recovery = {
  title: string;
  body: string;
  baseVersion: number;
  savedAt: string;
  writer?: string;
};

// 서버에 닿지 않아도 남도록 브라우저에도 둔다. 저장에 성공하면 지운다.
const prefix = (userId: string) => `syna:editor:unsaved:${userId}:`;
const memory = new Map<string, Recovery>();

export function writeUnsaved(userId: string, noteId: string, value: Recovery) {
  const key = prefix(userId) + noteId;
  memory.set(key, value);
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 저장 공간이 없으면 이 탭의 메모리에만 남는다.
  }
}

export function readUnsaved(userId: string, noteId: string): Recovery | null {
  const key = prefix(userId) + noteId;
  const held = memory.get(key);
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
  memory.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // 지울 수 없으면 다음에 열 때 서버본과 비교해 정리한다.
  }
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
