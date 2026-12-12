/**
 * 고지 동의 확인 (/api, 키 묶기 뒤에 한다)
 *  - 동의 기록이 없는 사용자는 동의 전까지 막는다 (예외 없음).
 *  - 동의한 고지 버전이 옛것이면 NOTICE_CHANGED_AT 부터 14일은 유예: 응답에 notice 필드. 유예가 지나면 매수·예약매수만 막는다.
 */

import type { Context, Next } from 'hono';
import { routePath } from 'hono/route';
import { AuthError } from './auth.ts';
import { NOTICE_CHANGED_AT, NOTICE_VERSION } from './notice.ts';
import type { User } from './store.ts';

const GRACE_MS = 14 * 86_400_000;

export const CONSENT_REQUIRED_MESSAGE = '책임 고지 동의가 필요합니다. 메일로 받은 링크에서 동의하세요.';
export const BUY_BLOCKED_MESSAGE = '책임 고지 동의가 필요해 매수가 막혔습니다. 메일로 받은 동의 링크에서 동의하세요 (조회·매도·취소는 계속 됩니다).';
export const NOTICE_TEXT = '책임 고지가 바뀌었습니다. 메일의 동의 링크에서 다시 동의해야 계속 매수할 수 있습니다.';

/** 동의 기록이 옛 버전인가. 이 사용자의 응답에 notice 를 붙인다 */
function staleConsent(user: User): boolean {
  return user.consent !== null && user.consent.version !== NOTICE_VERSION;
}

function isBuyRoute(c: Context): boolean {
  if (c.req.method !== 'POST') return false;
  const route = routePath(c, -1); // 맨 마지막 일치 = 요청을 처리할 핸들러
  return route === '/api/orders/buy' || route === '/api/reservations/buy';
}

/** 막아야 하면 403 으로 던진다. 핸들러 전에 부른다 */
export function requireConsent(c: Context, user: User, nowMs: number): void {
  if (user.consent === null) throw new AuthError(403, CONSENT_REQUIRED_MESSAGE);
  if (staleConsent(user) && nowMs >= NOTICE_CHANGED_AT + GRACE_MS && isBuyRoute(c)) throw new AuthError(403, BUY_BLOCKED_MESSAGE);
}

/**
 * 응답 본문이 JSON 객체이면 notice 를 더한다 (성공·오류 모두). 그 밖의 응답(텍스트·배열·빈 본문·깨진 JSON)은 그대로 둔다.
 * 사용자는 c.get('user') 에서 읽는다 (인증을 지난 뒤에만 있다). 바깥쪽에 등록해야 핸들러가 낸 오류 응답까지 본다.
 * 유예 기간이 지나도 notice 는 계속 붙는다 (막는 것은 requireConsent)
 */
export function addNotice() {
  return async (c: Context, next: Next): Promise<void> => {
    await next();
    const user = c.get('user') as User | undefined;
    if (!user || !staleConsent(user)) return;
    const res = c.res;
    if (!res.headers.get('content-type')?.startsWith('application/json')) return;
    let body: unknown;
    try {
      body = JSON.parse(await res.clone().text());
    } catch {
      return;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return;
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    c.res = new Response(JSON.stringify({ ...body, notice: NOTICE_TEXT }), { status: res.status, headers });
  };
}
