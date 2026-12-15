import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { authenticate, AuthError, KEY_FORMAT_MESSAGE } from '../src/auth.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

// 비밀 값은 한 값으로만 받는다: Authorization: Bearer <접속 토큰>.<키움 앱 키>.<키움 시크릿 키>
// (Muse 는 요청 하나에 비밀 값을 하나만 실을 수 있고, 더 실으면 credential_ambiguity 로 거절한다)
function setup(permissions: Array<'info' | 'balance' | 'buy' | 'sell' | 'condition'> = ['info']) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-auth-'));
  const store = new Store(join(dir, 'users.json'));
  const brokers = kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, new FakeKiwoom().fetch) });
  const user = store.createUser({ name: 'a', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  const cred = (appKey = 'APPKEY-1', secretKey = 'SECRET-1') =>
    new Headers({ authorization: `Bearer ${token}.${appKey}.${secretKey}` });
  return { store, brokers, user, token, cred };
}

function status(fn: () => unknown): number {
  try {
    fn();
  } catch (e) {
    if (e instanceof AuthError) return e.status;
    throw e;
  }
  return 200;
}

test('one combined bearer value "token.appKey.secret" authenticates as that user with those keys', () => {
  const { store, brokers, user, cred } = setup();
  const r = authenticate(store, brokers, cred());
  assert.equal(r.user.id, user.id);
  assert.deepEqual(r.creds, { appKey: 'APPKEY-1', secretKey: 'SECRET-1' });
});

test('a combined bearer value that is not exactly three parts is 400', () => {
  const { store, brokers, token } = setup();
  for (const v of [token, `${token}.APPKEY-1`, `${token}.A.B.C`, `${token}..SECRET-1`]) {
    assert.equal(status(() => authenticate(store, brokers, new Headers({ authorization: `Bearer ${v}` }))), 400, v.replace(token, '<token>'));
  }
});

test('the old separate Kiwoom headers are not accepted', () => {
  const { store, brokers, token } = setup();
  const h = new Headers({ authorization: `Bearer ${token}`, 'x-kiwoom-app-key': 'APPKEY-1', 'x-kiwoom-secret-key': 'SECRET-1' });
  assert.equal(status(() => authenticate(store, brokers, h)), 400);
});

test('missing or unknown access token is 401', () => {
  const { store, brokers } = setup();
  assert.equal(status(() => authenticate(store, brokers, new Headers())), 401);
  assert.equal(status(() => authenticate(store, brokers, new Headers({ authorization: 'Bearer kgw_wrong.APPKEY-1.SECRET-1' }))), 401);
  assert.equal(status(() => authenticate(store, brokers, new Headers({ authorization: 'Basic abc' }))), 401);
});

test('suspended user is 403', () => {
  const { store, brokers, user, cred } = setup();
  store.updateUser(user.id, { status: 'suspended' });
  assert.equal(status(() => authenticate(store, brokers, cred())), 403);
});

test('authenticating alone does not pin a key (Kiwoom has not accepted it yet)', () => {
  const { store, brokers, user, cred } = setup();
  authenticate(store, brokers, cred());
  assert.equal(store.getUser(user.id)!.keyPin, null);
});

test('a pinned token refuses a different Kiwoom app key', () => {
  const { store, brokers, user, cred } = setup();
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  assert.ok(!keyFingerprint('APPKEY-1').includes('APPKEY-1'), 'pin is a fingerprint, not the key');
  assert.equal(status(() => authenticate(store, brokers, cred())), 200);
  assert.equal(status(() => authenticate(store, brokers, cred('OTHER'))), 403);
});

test('clearing the pin lets the user bind a new Kiwoom key', () => {
  const { store, brokers, user, cred } = setup();
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  store.updateUser(user.id, { keyPin: null });
  assert.equal(status(() => authenticate(store, brokers, cred('NEWKEY'))), 200);
});

test('a kiwoom key with four parts and a known token answers 400 with the key format message', () => {
  const { store, brokers, token } = setup();
  const h = new Headers({ authorization: `Bearer ${token}.APPKEY-1.SECRET-1.EXTRA` });
  assert.throws(() => authenticate(store, brokers, h), (e) => e instanceof AuthError && e.status === 400 && e.message === KEY_FORMAT_MESSAGE);
});

test('a key with an empty part answers 400 before the user lookup', () => {
  const { store, brokers } = setup();
  const h = new Headers({ authorization: 'Bearer kgw_wrong..SECRET-1' });
  assert.equal(status(() => authenticate(store, brokers, h)), 400);
});

test('a malformed key before the user is known answers 400 with a sentence that names no broker', () => {
  const { store, brokers, token } = setup();
  const neutral = 'Authorization 값은 "Bearer 통합키" 한 값이어야 합니다. 초대 화면에서 만든 통합 키를 그대로 넣으세요.';
  for (const v of [token, `${token}.`, `${token}..SECRET-1`, 'kgw_wrong..SECRET-1', '.APPKEY-1.SECRET-1']) {
    assert.throws(
      () => authenticate(store, brokers, new Headers({ authorization: `Bearer ${v}` })),
      (e) => e instanceof AuthError && e.status === 400 && e.message === neutral,
      v.replace(token, '<token>'),
    );
  }
});

test('a key with four parts and an unknown token answers 401', () => {
  const { store, brokers } = setup();
  const h = new Headers({ authorization: 'Bearer kgw_wrong.APPKEY-1.SECRET-1.EXTRA' });
  assert.equal(status(() => authenticate(store, brokers, h)), 401);
});
