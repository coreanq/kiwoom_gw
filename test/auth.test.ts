import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { authenticate, AuthError, keyFingerprint } from '../src/auth.ts';

// 비밀 값은 한 값으로만 받는다: Authorization: Bearer <접속 토큰>.<키움 앱 키>.<키움 시크릿 키>
// (Muse 는 요청 하나에 비밀 값을 하나만 실을 수 있고, 더 실으면 credential_ambiguity 로 거절한다)
function setup(permissions: Array<'info' | 'balance' | 'buy' | 'sell' | 'condition'> = ['info']) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'kb-auth-')), 'users.json'));
  const user = store.createUser({ name: 'a', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  const cred = (appKey = 'APPKEY-1', secretKey = 'SECRET-1') =>
    new Headers({ authorization: `Bearer ${token}.${appKey}.${secretKey}` });
  return { store, user, token, cred };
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
  const { store, user, cred } = setup();
  const r = authenticate(store, cred());
  assert.equal(r.user.id, user.id);
  assert.deepEqual(r.creds, { appKey: 'APPKEY-1', secretKey: 'SECRET-1' });
});

test('a combined bearer value that is not exactly three parts is 400', () => {
  const { store, token } = setup();
  for (const v of [token, `${token}.APPKEY-1`, `${token}.A.B.C`, `${token}..SECRET-1`]) {
    assert.equal(status(() => authenticate(store, new Headers({ authorization: `Bearer ${v}` }))), 400, v.replace(token, '<token>'));
  }
});

test('the old separate Kiwoom headers are not accepted', () => {
  const { store, token } = setup();
  const h = new Headers({ authorization: `Bearer ${token}`, 'x-kiwoom-app-key': 'APPKEY-1', 'x-kiwoom-secret-key': 'SECRET-1' });
  assert.equal(status(() => authenticate(store, h)), 400);
});

test('missing or unknown access token is 401', () => {
  const { store } = setup();
  assert.equal(status(() => authenticate(store, new Headers())), 401);
  assert.equal(status(() => authenticate(store, new Headers({ authorization: 'Bearer kgw_wrong.APPKEY-1.SECRET-1' }))), 401);
  assert.equal(status(() => authenticate(store, new Headers({ authorization: 'Basic abc' }))), 401);
});

test('suspended user is 403', () => {
  const { store, user, cred } = setup();
  store.updateUser(user.id, { status: 'suspended' });
  assert.equal(status(() => authenticate(store, cred())), 403);
});

test('authenticating alone does not pin a key (Kiwoom has not accepted it yet)', () => {
  const { store, user, cred } = setup();
  authenticate(store, cred());
  assert.equal(store.getUser(user.id)!.keyPin, null);
});

test('a pinned token refuses a different Kiwoom app key', () => {
  const { store, user, cred } = setup();
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  assert.ok(!keyFingerprint('APPKEY-1').includes('APPKEY-1'), 'pin is a fingerprint, not the key');
  assert.equal(status(() => authenticate(store, cred())), 200);
  assert.equal(status(() => authenticate(store, cred('OTHER'))), 403);
});

test('clearing the pin lets the user bind a new Kiwoom key', () => {
  const { store, user, cred } = setup();
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  store.updateUser(user.id, { keyPin: null });
  assert.equal(status(() => authenticate(store, cred('NEWKEY'))), 200);
});
