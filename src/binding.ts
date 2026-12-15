/**
 * 키 묶기 — /api 요청을 처리하기 전에 (app.ts 미들웨어, 인증 다음). 키움 키 하나는 사용자 한 명에게만 묶인다.
 * 1. 키가 안 묶였으면 키움 토큰 발급으로 키를 먼저 증명한다. 실패하면 키움 오류를 그대로 던지고 아무것도 묶지 않는다
 *    (잘못 친 키는 묶이지 않는다. 증명 전에는 다른 사용자를 보지 않아, 앱 키만 아는 사람은 그 키가 등록됐는지 알 수 없다)
 * 2. 증명 뒤, 다른 사용자(상태와 상관없이)에게 같은 키가 묶여 있으면 403 으로 거절한다. 아무도 멈추지 않는다
 * 단일 프로세스 전제: 마지막 await 뒤 한 동기 블록에서 다시 보고 쓴다.
 */

import { AuthError, checkUser, NO_TOKEN_MESSAGE } from './auth.ts';
import type { Broker, Brokers } from './brokers/types.ts';
import type { Store, User } from './store.ts';

export interface BindDeps {
  store: Store;
  brokers: Brokers;
}

/**
 * 요청 처리 전에 키를 묶는다. 막아야 하면 던진다 (그러면 처리하지 않는다).
 * 여기서 나가는 BrokerError 는 키 증명의 것뿐이다 (app.ts 의 GET /me 가 그것만 받아 이유를 보여 준다).
 */
export async function ensureBound<C>(d: BindDeps, user: User, broker: Broker<C>, creds: C): Promise<void> {
  if (user.keyPin !== null) return;
  const { store } = d;
  const fingerprint = broker.fingerprint(creds);
  const tokenHash = user.tokenHash;
  await broker.prove(user, creds);

  // 마지막 await 뒤: 다시 보고 이 블록에서 쓴다
  const me = current(store, user.id, tokenHash, broker, fingerprint);
  if (store.keyHeldByOther(fingerprint, me.id, me.broker)) throw new AuthError(403, broker.messages.keyTaken);
  // 증명하는 사이 사용자의 증권사가 바뀌었으면 이 증권사의 키를 묶지 않는다 (app.ts 가 그 요청을 거절한다)
  if (me.keyPin === null && me.broker === broker.id) store.updateUser(me.id, { keyPin: fingerprint });
}

/**
 * await 뒤에 다시: 그 사이 지워졌거나, 토큰이 바뀌었거나, 정지됐거나, 다른 키가 묶였으면 여기서 막는다.
 * 토큰을 먼저 본다: 그 사이 토큰이 죽었으면(증권사 바꾸기·재발급) 새 요청과 같은 401 (정지 403 보다 먼저)
 */
function current(store: Store, id: string, tokenHash: string | null, broker: Broker<any>, fingerprint: string): User {
  const me = store.getUser(id);
  if (!me) throw new AuthError(401, NO_TOKEN_MESSAGE);
  if (me.tokenHash !== tokenHash) throw new AuthError(401, NO_TOKEN_MESSAGE);
  checkUser(me, broker, fingerprint);
  return me;
}
