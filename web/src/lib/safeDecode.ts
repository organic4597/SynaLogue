/** 주소의 해시·링크는 누구나 만들 수 있다. 잘못 인코딩돼 있으면 원문 그대로 쓴다. */
export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
