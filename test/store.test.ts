import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'kb-store-')), 'users.json');
}

test('created user survives a reload from disk', () => {
  const file = tempFile();
  const a = new Store(file);
  const u = a.createUser({ name: '홍길동', mode: 'mock', permissions: ['info', 'balance'] });

  const b = new Store(file);
  const loaded = b.getUser(u.id);
  assert.equal(loaded?.name, '홍길동');
  assert.deepEqual(loaded?.permissions, ['info', 'balance']);
  assert.equal(loaded?.status, 'active');
  assert.equal(loaded?.tokenHash, null);
});

test('invite reveals a token exactly once and only its hash is stored', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = s.createInvite(u.id);

  const first = s.redeemInvite(code);
  assert.ok(first);
  assert.match(first.token, /^kgw_[A-Za-z0-9_-]{40,}$/);
  assert.equal(s.findUserByToken(first.token)?.id, u.id);

  assert.equal(s.redeemInvite(code), null, 'second redeem must fail');

  const onDisk = readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes(first.token), 'plain token must not be on disk');
  assert.ok(!onDisk.includes(code), 'plain invite code must not be on disk');
});

test('peeking an invite does not consume it', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = s.createInvite(u.id);

  assert.equal(s.peekInvite(code)?.user.id, u.id);
  assert.equal(s.peekInvite(code)?.user.id, u.id);
  assert.ok(s.redeemInvite(code));
  assert.equal(s.peekInvite(code), null);
});

test('expired invite cannot be redeemed', () => {
  let now = 1_000_000;
  const s = new Store(tempFile(), () => now);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = s.createInvite(u.id, 60_000);

  now += 60_001;
  assert.equal(s.peekInvite(code), null);
  assert.equal(s.redeemInvite(code), null);
});

test('redeeming a new invite invalidates the previous token', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const old = s.redeemInvite(s.createInvite(u.id))!;
  const fresh = s.redeemInvite(s.createInvite(u.id))!;

  assert.equal(s.findUserByToken(old.token), undefined);
  assert.equal(s.findUserByToken(fresh.token)?.id, u.id);
});

test('unknown or malformed token finds nobody', () => {
  const s = new Store(tempFile());
  assert.equal(s.findUserByToken('kgw_nope'), undefined);
  assert.equal(s.findUserByToken(''), undefined);
});
