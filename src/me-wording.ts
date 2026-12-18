/**
 * GET /api/me 의 답은 증권사를 말하지 않는다 (오류 답 포함). 다른 주소의 답은 그대로다.
 * 오류 문장(error, accountsError)의 증권사 이름을 "증권사" 로 바꾸고, 증권사마다 다른 고정 문구 둘은 공통 문구로 바꾼다.
 * 증권사가 준 이유 글(코드, 설명)은 그대로 둔다.
 */

import type { Context, Next } from 'hono';
import { KEY_SHAPE_MESSAGE } from './auth.ts';
import type { Broker, Brokers } from './brokers/types.ts';

type Named = Pick<Broker<any>, 'name' | 'shortName' | 'messages'>;

const PIN_MISMATCH_MESSAGE = '이 접속 토큰에 등록된 증권사 키와 다릅니다. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.';
/** 받침 있는 이름(키움, 키움증권) 뒤의 조사 → 받침 없는 "증권사" 뒤의 조사 */
const PARTICLES: Record<string, string> = { 이: '가', 은: '는', 을: '를', 과: '와', 으로: '로' };
const endsWithFinal = (word: string) => (word.charCodeAt(word.length - 1) - 0xac00) % 28 !== 0;

export function withoutBrokerName(text: string, brokers: readonly Named[]): string {
  if (brokers.some((b) => text === b.messages.keyFormat)) return KEY_SHAPE_MESSAGE;
  if (brokers.some((b) => text === b.messages.pinMismatch)) return PIN_MISMATCH_MESSAGE;
  // 긴 이름 먼저 (키움증권이 "증권사증권" 이 되지 않게). 조사는 낱말 끝에 있을 때만 바꾼다
  const names = brokers.flatMap((b) => [b.name, b.shortName]).sort((a, b) => b.length - a.length).join('|');
  return text.replace(new RegExp(`(${names})(?:(이|은|을|과|으로)(?=[\\s.,)]|$))?`, 'g'), (_m, name: string, particle?: string) =>
    `증권사${particle ? (endsWithFinal(name) ? PARTICLES[particle] : particle) : ''}`);
}

/**
 * 가장 바깥에 둔다: 뒤에서 만든 답(오류 답 포함)을 고쳐 쓴다.
 * 인증에서 막힌 답은 그 사용자의 증권사를 알 수 없어, 이 서버의 모든 증권사 이름을 바꾼다
 */
export function hideBrokerOnMe(brokers: Brokers) {
  const all = Object.values(brokers).filter((b) => b !== undefined);
  return async (c: Context, next: Next): Promise<void> => {
    await next();
    const res = c.res;
    if (!res.headers.get('content-type')?.startsWith('application/json')) return;
    let body: unknown;
    try {
      body = JSON.parse(await res.clone().text());
    } catch {
      return;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      const text = (key === 'error' || key === 'accountsError') && typeof value === 'string';
      out[key === 'kiwoomCode' ? 'brokerCode' : key] = text ? withoutBrokerName(value, all) : value;
    }
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    c.res = new Response(JSON.stringify(out), { status: res.status, headers });
  };
}
