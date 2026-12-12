/**
 * 키 묶기 — /api 요청을 처리하기 전에 (app.ts 미들웨어, 인증 다음). 키움 키 하나는 사용자 한 명에게만 묶인다.
 * 1. 키가 안 묶였으면 키움 토큰 발급으로 키를 먼저 증명한다. 실패하면 키움 오류를 그대로 던지고 아무것도 묶지 않는다
 *    (잘못 친 키는 묶이지 않는다. 증명 전에는 다른 사용자를 보지 않아, 앱 키만 아는 사람은 그 키가 등록됐는지 알 수 없다)
 * 2. 증명 뒤, 다른 사용자(상태와 상관없이)에게 같은 키가 묶여 있으면 403 으로 거절한다. 아무도 멈추지 않는다
 * 단일 프로세스 전제: 마지막 await 뒤 한 동기 블록에서 다시 보고 쓴다.
 */

import { AuthError, checkUser, KEY_TAKEN_MESSAGE, keyFingerprint, NO_TOKEN_MESSAGE, type KiwoomCreds } from './auth.ts';
import type { KiwoomClient } from './kiwoom/client.ts';
import type { Store, User } from './store.ts';

export interface BindDeps {
  store: Store;
  client: KiwoomClient;
}

/**
 * 요청 처리 전에 키를 묶는다. 막아야 하면 던진다 (그러면 처리하지 않는다).
 * 여기서 나가는 KiwoomError 는 키 증명의 것뿐이다 (app.ts 의 GET /me 가 그것만 받아 이유를 보여 준다).
 */
export async function ensureBound(d: BindDeps, user: User, creds: KiwoomCreds): Promise<void> {
  if (user.keyPin !== null) return;
  const { store, client } = d;
  const fingerprint = keyFingerprint(creds.appKey);
  const tokenHash = user.tokenHash;
  await client.token(user.id, user.mode, creds);

  // 마지막 await 뒤: 다시 보고 이 블록에서 쓴다
  const me = current(store, user.id, tokenHash, fingerprint);
  if (store.keyHeldByOther(fingerprint, me.id)) throw new AuthError(403, KEY_TAKEN_MESSAGE);
  if (me.keyPin === null) store.updateUser(me.id, { keyPin: fingerprint });
}

/** await 뒤에 다시: 그 사이 지워졌거나, 토큰이 바뀌었거나, 정지됐거나, 다른 키가 묶였으면 여기서 막는다 */
function current(store: Store, id: string, tokenHash: string | null, fingerprint: string): User {
  const me = store.getUser(id);
  if (!me) throw new AuthError(401, NO_TOKEN_MESSAGE);
  checkUser(me, fingerprint);
  if (me.tokenHash !== tokenHash) throw new AuthError(401, NO_TOKEN_MESSAGE);
  return me;
}
