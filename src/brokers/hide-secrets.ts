/** 이보다 짧은 값은 가리지 않는다: 실제 키·토큰은 더 길고, 짧은 값은 답의 다른 글자와 겹칠 수 있다 */
const MIN_LENGTH = 16;

/** 증권사 답에 이 요청의 키·토큰이 그대로 들어 있으면 *** 로 바꾼다 (오류 글은 응답·주문 기록·운영자 화면에 남는다) */
export function hideSecrets(text: string, secrets: string[]): string {
  // 긴 것부터: 짧은 값이 긴 값 안에 들어 있어도 긴 값이 통째로 가려지게
  const long = secrets.filter((s) => s.length >= MIN_LENGTH).sort((a, b) => b.length - a.length);
  return long.reduce((t, s) => t.replaceAll(s, '***'), text);
}
