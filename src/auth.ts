/**
 * /api 요청 인증: Bearer "접속토큰.앱키.시크릿" 한 값 → 사용자, 그 사용자의 증권사, 그 증권사의 키 (키는 요청에서만 받는다)
 * 서버에는 증권사 키가 없고, 대신 쓸 키(fallback)도 없다.
 */

import type { Broker, Brokers } from './brokers/types.ts';
import type { Permission, Store, User } from './store.ts';

export class AuthError extends Error {
  readonly status: 400 | 401 | 403;
  constructor(status: 400 | 401 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

export const NO_TOKEN_MESSAGE = '접속 토큰이 없거나 올바르지 않습니다.';
/** 통합 키의 모양이 틀렸을 때 (400) */
export const KEY_FORMAT_MESSAGE = 'Authorization 값은 "Bearer 접속토큰.키움앱키.키움시크릿키" 한 값이어야 합니다 (점 두 개로 이어 붙임).';
/** 다른 사용자에게 이미 묶인 키움 키 (/api 의 키 묶기와 링크 화면 공통). 다른 사용자가 누구인지는 말하지 않는다 */
export const KEY_TAKEN_MESSAGE = '이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.';
const SUSPENDED_MESSAGE = '사용이 정지된 계정입니다. 운영자에게 문의하세요.';
/** 사용자의 증권사가 이 서버에 붙어 있지 않을 때 (/api 와 링크 화면 공통) */
export const BROKER_UNAVAILABLE_MESSAGE = '이 계정의 증권사는 이 서버에서 쓸 수 없습니다. 운영자에게 문의하세요.';
/** 사용자의 거래 모드를 증권사가 내놓지 않을 때 (/api 와 링크 화면 공통) */
export function modeUnavailableMessage(broker: Pick<Broker<any>, 'name'>, mode: User['mode']): string {
  return `${broker.name}에는 ${mode === 'mock' ? '모의투자' : '실전투자'}가 없습니다. 운영자에게 문의하세요.`;
}

export function authenticate(store: Store, brokers: Brokers, headers: Headers): { user: User; broker: Broker<any>; creds: unknown } {
  // 비밀 값은 한 값으로만 받는다: Bearer <접속 토큰>.<키움 앱 키>.<키움 시크릿 키>
  // Muse 처럼 요청 하나에 비밀 값을 하나만 싣는 에이전트도 쓸 수 있게 한 값이다. 접속 토큰에는 '.' 이 없다.
  const match = /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '');
  if (!match) throw new AuthError(401, NO_TOKEN_MESSAGE);
  // 접속 토큰 뒤의 부분은 몇 개든 증권사가 읽는다 (키움은 둘, 모양이 틀리면 parseCreds 가 400)
  const [token, ...rest] = match[1].split('.');
  if (!token || rest.length === 0 || rest.some((part) => !part)) throw new AuthError(400, KEY_FORMAT_MESSAGE);
  const user = store.findUserByToken(token);
  if (!user) throw new AuthError(401, NO_TOKEN_MESSAGE);
  // 다른 증권사의 사용자를 이 서버에 있는 증권사로 다루지 않는다
  const broker = brokers[user.broker];
  if (!broker) throw new AuthError(403, BROKER_UNAVAILABLE_MESSAGE);
  // 증권사가 없는 거래 모드의 사용자는 키를 읽기 전에 막는다 (증권사를 부르지 않는다)
  if (!broker.modes.includes(user.mode)) throw new AuthError(403, modeUnavailableMessage(broker, user.mode));
  const creds = broker.parseCreds(rest);

  // 묶기는 요청 처리 전에 키움이 이 키로 토큰을 내준 뒤에 한다 (binding.ts) — 첫 요청의 오타 키가 묶이지 않게
  checkUser(user, broker.fingerprint(creds));

  return { user, broker, creds };
}

/** 이 사용자가 이 키(지문)로 쓸 수 있는가. 인증 때, 그리고 묶기에서 키움을 기다린 뒤 다시 본다 */
export function checkUser(user: User, fingerprint: string): void {
  if (user.status !== 'active') throw new AuthError(403, SUSPENDED_MESSAGE);
  if (user.keyPin !== null && user.keyPin !== fingerprint) {
    throw new AuthError(403, '이 접속 토큰에 등록된 키움 앱 키와 다릅니다. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.');
  }
}

export function requirePermission(user: User, permission: Permission): void {
  if (!user.permissions.includes(permission)) {
    throw new AuthError(403, `이 계정에는 '${permission}' 권한이 없습니다.`);
  }
}

/** 권한 중 하나라도 있으면 통과 (예: 주문 내역은 잔고·매수·매도 중 하나) */
export function requireAnyPermission(user: User, permissions: readonly Permission[]): void {
  if (!permissions.some((p) => user.permissions.includes(p))) {
    throw new AuthError(403, `이 계정에는 ${permissions.map((p) => `'${p}'`).join(', ')} 권한 중 하나가 필요합니다.`);
  }
}
