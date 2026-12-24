// 저장·전송하지 못한 글의 브라우저 사본은 지금 로그인한 사용자 것만 둔다.
// 주인 표식은 localStorage에 두어, 한 탭의 로그아웃이 다른 탭의 쓰기까지 막는다.
const OWNER = 'syna:local-text:owner';
const PREFIXES = ['syna:editor:unsaved:', 'syna:social:drafts:'];

/** localStorage에 쓰지 못한 글이 이 탭에만 남는 곳. 키는 localStorage 키와 같다. */
export const memoryText = new Map<string, unknown>();

let current: string | null = null;

function owner(): string | null {
  try {
    return localStorage.getItem(OWNER) ?? current;
  } catch {
    return current;
  }
}

export function mayKeepLocalText(userId: string): boolean {
  const held = owner();
  return held === null || held === userId;
}

function purge(keep: string | null) {
  const foreign = (key: string) =>
    PREFIXES.some((p) => key.startsWith(p) && key.slice(p.length).split(':')[0] !== keep);
  for (const key of [...memoryText.keys()]) if (foreign(key)) memoryText.delete(key);
  try {
    for (const key of Object.keys(localStorage)) if (foreign(key)) localStorage.removeItem(key);
  } catch {
    // 저장소를 쓸 수 없으면 남은 사본도 없다.
  }
}

/** 로그인한 사용자를 주인으로 삼고, 다른 사용자의 사본은 지운다. */
export function claimLocalText(userId: string) {
  current = userId;
  purge(userId);
  try {
    localStorage.setItem(OWNER, userId);
  } catch {
    try {
      localStorage.removeItem(OWNER);
    } catch {
      // 탭의 값(current)만 쓴다.
    }
  }
}

/** 로그아웃·계정 삭제: 사본을 모두 지우고, 다음 로그인까지 새로 쓰지 않는다. */
export function dropLocalText() {
  current = '';
  purge(null);
  try {
    localStorage.setItem(OWNER, '');
  } catch {
    // 탭의 값(current)만 쓴다.
  }
}
