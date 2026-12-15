/**
 * 종목 검색의 맞추기 규칙 (키움·토스 공통). 목록을 받는 것은 증권사가 하고, 여기서는 고르기만 한다.
 */

const SEARCH_LIMIT = 20;

/**
 * 이름 일부(대소문자 무시) 또는 종목코드가 같은 것. 코드나 이름이 똑같은 것을 앞에 (나머지는 목록 순서), 최대 20개.
 * 더 있으면 truncated. items 는 바꾸지 않는다
 */
export function matchStocks<T extends { code: string; name: string }>(items: readonly T[], q: string): { query: string; items: T[]; truncated: boolean } {
  const lower = q.toLowerCase();
  const exact = (s: T) => s.code === q.toUpperCase() || s.name.toLowerCase() === lower;
  const hits = items.filter((s) => exact(s) || s.name.toLowerCase().includes(lower));
  hits.sort((a, b) => Number(exact(b)) - Number(exact(a)));
  return { query: q, items: hits.slice(0, SEARCH_LIMIT), truncated: hits.length > SEARCH_LIMIT };
}
