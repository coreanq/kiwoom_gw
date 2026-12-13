/**
 * /api 요청 인증: Bearer "접속토큰.앱키.시크릿" 한 값 → 사용자와 키움 키 (키움 키는 요청에서만 받는다)
 * 서버에는 키움 키가 없고, 대신 쓸 키(fallback)도 없다.
 */

import { sha256, type Permission, type Store, type User } from './store.ts';

export interface KiwoomCreds {
  appKey: string;
  secretKey: string;
}

export class AuthError extends Error {
  readonly status: 400 | 401 | 403;
  constructor(status: 400 | 401 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

export const NO_TOKEN_MESSAGE = '접속 토큰이 없거나 올바르지 않습니다.';
/** 다른 사용자에게 이미 묶인 키움 키 (/api 의 키 묶기와 링크 화면 공통). 다른 사용자가 누구인지는 말하지 않는다 */
export const KEY_TAKEN_MESSAGE = '이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.';
const SUSPENDED_MESSAGE = '사용이 정지된 계정입니다. 운영자에게 문의하세요.';

/** 키 원문 대신 저장하는 지문 */
export function keyFingerprint(appKey: string): string {
  return sha256(`kiwoom-app-key:${appKey}`);
}

export function authenticate(store: Store, headers: Headers): { user: User; creds: KiwoomCreds } {
  // 비밀 값은 한 값으로만 받는다: Bearer <접속 토큰>.<키움 앱 키>.<키움 시크릿 키>
  // Muse 처럼 요청 하나에 비밀 값을 하나만 싣는 에이전트도 쓸 수 있게 한 값이다. 접속 토큰에는 '.' 이 없다.
  const match = /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '');
  if (!match) throw new AuthError(401, NO_TOKEN_MESSAGE);
  const [token, appKey, secretKey, ...rest] = match[1].split('.');
  if (!token || !appKey || !secretKey || rest.length > 0) {
    throw new AuthError(400, 'Authorization 값은 "Bearer 접속토큰.키움앱키.키움시크릿키" 한 값이어야 합니다 (점 두 개로 이어 붙임).');
  }
  const user = store.findUserByToken(token);
  if (!user) throw new AuthError(401, NO_TOKEN_MESSAGE);

  // 묶기는 요청 처리 전에 키움이 이 키로 토큰을 내준 뒤에 한다 (binding.ts) — 첫 요청의 오타 키가 묶이지 않게
  checkUser(user, keyFingerprint(appKey));

  return { user, creds: { appKey, secretKey } };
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
