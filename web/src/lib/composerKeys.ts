import type { KeyboardEvent } from 'react';

// 화면 키보드만 있는 기기에서는 Enter가 줄바꿈이어야 한다. 전송은 버튼으로 한다.
export const isTouchInput = () => window.matchMedia('(pointer: coarse)').matches;

// 채팅 입력창의 Enter 규칙. true면 호출한 쪽에서 전송한다.
export function enterSends(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  // 한글 조합 중의 Enter는 글자를 확정할 뿐이다.
  if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return false;
  if (e.ctrlKey || e.metaKey) {
    // textarea는 Ctrl/Meta+Enter에 개행을 넣지 않는다. insertText는 커서 위치와 실행 취소를 지킨다.
    e.preventDefault();
    document.execCommand('insertText', false, '\n');
    return false;
  }
  if (e.shiftKey || e.altKey || isTouchInput()) return false;
  e.preventDefault();
  return true;
}
