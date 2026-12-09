import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { authenticate, AuthError, keyFingerprint } from '../src/auth.ts';

function setup(permissions: Array<'info' | 'balance' | 'buy' | 'sell' | 'condition'> = ['info']) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'kb-auth-')), 'users.json'));
  const user = store.createUser({ name: 'a', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  const headers = (extra: Record<string, string> = {}) =>
    new Headers({
      authorization: `Bearer ${token}`,
      'x-kiwoom-app-key': 'APPKEY-1',
      'x-kiwoom-secret-key': 'SECRET-1',
      ...extra,
    });
  return { store, user, token, headers };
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

test('valid token and keys authenticate as that user with those keys', () => {
  const { store, user, headers } = setup();
  const r = authenticate(store, headers());
  assert.equal(r.user.id, user.id);
  assert.deepEqual(r.creds, { appKey: 'APPKEY-1', secretKey: 'SECRET-1' });
});

test('missing or unknown access token is 401', () => {
  const { store, headers } = setup();
  assert.equal(status(() => authenticate(store, new Headers())), 401);
  assert.equal(status(() => authenticate(store, headers({ authorization: 'Bearer kgw_wrong' }))), 401);
  assert.equal(status(() => authenticate(store, headers({ authorization: 'Basic abc' }))), 401);
});

test('suspended user is 403', () => {
  const { store, user, headers } = setup();
  store.updateUser(user.id, { status: 'suspended' });
  assert.equal(status(() => authenticate(store, headers())), 403);
});

test('missing Kiwoom key or secret is 400', () => {
  const { store, token } = setup();
  const h = new Headers({ authorization: `Bearer ${token}`, 'x-kiwoom-app-key': 'APPKEY-1' });
  assert.equal(status(() => authenticate(store, h)), 400);
});

test('authenticating alone does not pin a key (Kiwoom has not accepted it yet)', () => {
  const { store, user, headers } = setup();
  authenticate(store, headers());
  assert.equal(store.getUser(user.id)!.keyPin, null);
});

test('a pinned token refuses a different Kiwoom app key', () => {
  const { store, user, headers } = setup();
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  assert.ok(!keyFingerprint('APPKEY-1').includes('APPKEY-1'), 'pin is a fingerprint, not the key');
  assert.equal(status(() => authenticate(store, headers())), 200);
  assert.equal(status(() => authenticate(store, headers({ 'x-kiwoom-app-key': 'OTHER' }))), 403);
});

test('clearing the pin lets the user bind a new Kiwoom key', () => {
  const { store, user, headers } = setup();
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  store.updateUser(user.id, { keyPin: null });
  assert.equal(status(() => authenticate(store, headers({ 'x-kiwoom-app-key': 'NEWKEY' }))), 200);
});
