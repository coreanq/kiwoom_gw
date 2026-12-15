import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, sha256 } from '../src/store.ts';

const DAY = 24 * 60 * 60 * 1000;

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

// ── 공개 신청: 사용자 필드, 링크, 신청 ─────────────────────

const consent = { version: '2026-12-11', at: '2026-12-11T00:00:00.000Z' };
const applicationInput = {
  email: 'user@example.com', name: '신청자', mode: 'mock' as const, permissions: ['info' as const],
  reason: '연습용', consent,
};

test('new users start without email or consent, and carry only the known fields', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  assert.equal(u.email, null);
  assert.equal(u.consent, null);
  assert.deepEqual(
    Object.keys(u).sort(),
    ['broker', 'consent', 'createdAt', 'email', 'id', 'keyPin', 'lastUsedAt', 'mode', 'name', 'permissions', 'status', 'tokenHash'],
  );
});

test('a newer link of the same kind replaces the older one', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const older = s.createLink('reissue', { userId: u.id }, DAY);
  const other = s.createLink('consent', { userId: u.id }, DAY);
  const newer = s.createLink('reissue', { userId: u.id }, DAY);

  assert.equal(s.peekLink(older), null);
  assert.equal(s.peekLink(newer)?.kind, 'reissue');
  assert.equal(s.peekLink(other)?.kind, 'consent', 'a different kind is untouched');
});

test('link tokens are 32 random bytes and old 24-byte invite codes still work', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  assert.equal(Buffer.from(s.createLink('stop', { userId: u.id }, DAY), 'base64url').length, 32);
  assert.equal(Buffer.from(s.prepareLink('consent', { userId: u.id }, DAY).raw, 'base64url').length, 32);
  assert.equal(Buffer.from(s.createInvite(u.id), 'base64url').length, 32);

  // 이미 보낸 24바이트 코드: 해시로 찾으므로 길이와 상관없이 열린다
  const oldCode = randomBytes(24).toString('base64url');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.links.push({ hash: sha256(oldCode), kind: 'invite', subject: { userId: u.id }, expiresAt: Date.now() + DAY, usedAt: null });
  writeFileSync(file, JSON.stringify(data));
  assert.equal(new Store(file).peekInvite(oldCode)?.user.id, u.id);
});

test('the saved file keeps an empty invites list so the previous build can roll back onto it', () => {
  const file = tempFile();
  const s = new Store(file);
  s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).invites, []);

  const u = s.listUsers()[0]!;
  s.createInvite(u.id);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).invites, [], 'invites live in links, not here');
});

test('an uncommitted link changes nothing', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const older = s.createLink('reissue', { userId: u.id }, DAY);

  const prepared = s.prepareLink('reissue', { userId: u.id }, DAY);
  assert.equal(s.peekLink(prepared.raw), null);
  assert.equal(s.peekLink(older)?.user?.id, u.id);
  assert.ok(!readFileSync(file, 'utf8').includes(sha256(prepared.raw)));

  prepared.commit();
  assert.equal(s.peekLink(older), null);
  assert.equal(s.peekLink(prepared.raw)?.user?.id, u.id);
});

test('a link can be prepared before its application exists but commit needs it', () => {
  const s = new Store(tempFile());
  const id = randomUUID();
  const prepared = s.prepareLink('confirm', { applicationId: id }, DAY);
  assert.throws(() => prepared.commit());
  assert.equal(s.peekLink(prepared.raw), null);

  s.upsertApplication(applicationInput, id);
  prepared.commit();
  assert.equal(s.peekLink(prepared.raw)?.application?.id, id);
});

test('useLink is single use and kind checked', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const raw = s.createLink('consent', { userId: u.id }, DAY);

  assert.equal(s.useLink(raw, 'stop'), false, 'wrong kind');
  assert.equal(s.peekLink(raw)?.kind, 'consent', 'a wrong-kind attempt does not consume it');
  assert.equal(s.useLink(raw, 'consent'), true);
  assert.equal(s.useLink(raw, 'consent'), false);
  assert.equal(s.peekLink(raw), null);
  assert.equal(s.useLink('', 'consent'), false);
  assert.equal(s.useLink('nope', 'consent'), false);
});

test('an expired link neither peeks nor uses', () => {
  let now = 1_000_000;
  const s = new Store(tempFile(), () => now);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const raw = s.createLink('stop', { userId: u.id }, 60_000);
  now += 60_001;
  assert.equal(s.peekLink(raw), null);
  assert.equal(s.useLink(raw, 'stop'), false);
});

test('raw link tokens are never written', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const raw = s.createLink('reissue', { userId: u.id }, DAY);
  const token = s.issueToken(u.id);

  const onDisk = readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes(raw));
  assert.ok(!onDisk.includes(token));
  assert.ok(onDisk.includes(sha256(raw)));
});

test('issueToken activates an approved user and rotates the token', () => {
  const s = new Store(tempFile());
  const app = s.upsertApplication(applicationInput);
  s.confirmApplication(app.id);
  const u = s.approveApplication(app.id, 'mock', ['info']);
  assert.equal(u.status, 'approved');

  const first = s.issueToken(u.id);
  assert.match(first, /^kgw_[A-Za-z0-9_-]{40,}$/);
  assert.equal(s.getUser(u.id)?.status, 'active');
  assert.equal(s.findUserByToken(first)?.id, u.id);

  const second = s.issueToken(u.id);
  assert.equal(s.findUserByToken(first), undefined);
  assert.equal(s.findUserByToken(second)?.id, u.id);
  assert.equal(s.getUser(u.id)?.status, 'active');
  assert.throws(() => s.issueToken('no-such-user'));
});

test('issueToken never revives a suspended user', () => {
  const s = new Store(tempFile());
  const a = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  s.updateUser(a.id, { status: 'suspended' });

  assert.throws(() => s.issueToken(a.id));
  assert.equal(s.getUser(a.id)?.status, 'suspended');
  assert.equal(s.getUser(a.id)?.tokenHash, null);
});

test('an invite for a suspended user is refused without being used up', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = s.createInvite(u.id);
  s.updateUser(u.id, { status: 'suspended' });
  assert.equal(s.redeemInvite(code), null);
  s.updateUser(u.id, { status: 'active' });
  assert.ok(s.redeemInvite(code), 'still usable once resumed');
});

test('applications are stored with a normalised email and replaced while unconfirmed', () => {
  const s = new Store(tempFile());
  const first = s.upsertApplication({ ...applicationInput, email: '  User@Example.COM ' });
  assert.equal(first.email, 'user@example.com');
  assert.equal(first.state, 'unconfirmed');
  assert.equal(first.confirmedAt, null);
  assert.equal(s.findApplicationByEmail('USER@example.com')?.id, first.id);

  const second = s.upsertApplication({ ...applicationInput, name: '다시' });
  assert.equal(s.listApplications().length, 1);
  assert.equal(second.name, '다시');
  assert.notEqual(second.id, first.id);

  const chosen = randomUUID();
  const third = s.upsertApplication({ ...applicationInput, name: '또' }, chosen);
  assert.equal(third.id, chosen);
  assert.equal(s.listApplications().length, 1);
});

test('replacing an unconfirmed application drops its old links', () => {
  const s = new Store(tempFile());
  const first = s.upsertApplication(applicationInput);
  const oldLink = s.createLink('confirm', { applicationId: first.id }, DAY);
  const second = s.upsertApplication(applicationInput);
  assert.equal(s.peekLink(oldLink), null);

  const sameIdLink = s.createLink('confirm', { applicationId: second.id }, DAY);
  s.upsertApplication(applicationInput, second.id);
  assert.equal(s.peekLink(sameIdLink)?.application?.id, second.id, 'same id keeps its link');
});

test('a taken email cannot be applied for again', () => {
  const s = new Store(tempFile());
  const app = s.upsertApplication(applicationInput);
  s.confirmApplication(app.id);
  assert.throws(() => s.upsertApplication(applicationInput), 'pending application exists');

  const u = s.approveApplication(app.id, 'mock', ['info']);
  assert.equal(s.findUserByEmail('USER@example.com')?.id, u.id);
  assert.throws(() => s.upsertApplication(applicationInput), 'user exists');
});

test('confirmApplication moves it to pending', () => {
  const s = new Store(tempFile(), () => Date.parse('2026-12-11T01:00:00Z'));
  const app = s.upsertApplication(applicationInput);
  s.confirmApplication(app.id);
  const stored = s.listApplications()[0]!;
  assert.equal(stored.state, 'pending');
  assert.equal(stored.confirmedAt, '2026-12-11T01:00:00.000Z');
  assert.throws(() => s.confirmApplication('missing'));
});

test('approve copies consent and deletes the application', () => {
  const s = new Store(tempFile());
  const app = s.upsertApplication({ ...applicationInput, permissions: ['info', 'balance'] });
  const link = s.createLink('confirm', { applicationId: app.id }, DAY);
  s.confirmApplication(app.id);

  const u = s.approveApplication(app.id, 'real', ['info']);
  assert.equal(u.status, 'approved');
  assert.equal(u.email, 'user@example.com');
  assert.equal(u.name, '신청자');
  assert.equal(u.mode, 'real');
  assert.deepEqual(u.permissions, ['info']);
  assert.deepEqual(u.consent, consent);
  assert.equal(u.tokenHash, null);
  assert.equal(s.getUser(u.id)?.id, u.id);
  assert.deepEqual(s.listApplications(), []);
  assert.equal(s.peekLink(link), null, 'its links go with it');
  assert.throws(() => s.approveApplication(app.id, 'real', ['info']));
});

test('approve refuses an unconfirmed application', () => {
  const s = new Store(tempFile());
  const app = s.upsertApplication(applicationInput);
  assert.throws(() => s.approveApplication(app.id, 'mock', ['info']));
  assert.equal(s.listApplications().length, 1);
  assert.equal(s.listApplications()[0]!.state, 'unconfirmed');
  assert.deepEqual(s.listUsers(), []);
});

test('deleteApplication removes it and its links', () => {
  const s = new Store(tempFile());
  const app = s.upsertApplication(applicationInput);
  const link = s.createLink('cancel', { applicationId: app.id }, DAY);
  s.deleteApplication(app.id);
  assert.deepEqual(s.listApplications(), []);
  assert.equal(s.peekLink(link), null);
});

test('deleting a user removes its links', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const link = s.createLink('stop', { userId: u.id }, DAY);
  s.deleteUser(u.id);
  assert.equal(s.peekLink(link), null);
});

test('changing a user\'s email drops the links mailed to the old address; the same address keeps them', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  s.updateUser(u.id, { email: 'typo@example.com' });
  const stop = s.createLink('stop', { userId: u.id }, 7 * DAY);
  const consent = s.createLink('consent', { userId: u.id }, 7 * DAY);
  const other = s.createUser({ name: 'b', mode: 'mock', permissions: [] });
  const otherLink = s.createLink('reissue', { userId: other.id }, DAY);

  s.updateUser(u.id, { email: 'typo@example.com', name: 'a2' });
  assert.ok(s.peekLink(stop), 'same address: links stay');

  s.updateUser(u.id, { email: 'right@example.com' });
  assert.equal(s.peekLink(stop), null);
  assert.equal(s.peekLink(consent), null);
  assert.ok(s.peekLink(otherLink), 'other users keep theirs');
  assert.equal(new Store(file).peekLink(stop), null, 'saved');
});

test('meta defaults closed and can be patched', () => {
  const file = tempFile();
  const s = new Store(file);
  assert.deepEqual(s.meta(), { applyOpen: false, tossApplyOpen: false });
  s.setMeta({ applyOpen: true });
  assert.deepEqual(new Store(file).meta(), { applyOpen: true, tossApplyOpen: false });
});

test('the Toss apply switch: an old-build file without it reads closed, a value that is not true or false reads closed, and it survives a reload', () => {
  const file = tempFile();
  writeFileSync(file, JSON.stringify({ users: [], applications: [], links: [], invites: [], meta: { applyOpen: true } }));
  const s = new Store(file);
  assert.deepEqual(s.meta(), { applyOpen: true, tossApplyOpen: false });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).meta.tossApplyOpen, false, 'the default is written back once');
  s.setMeta({ tossApplyOpen: true });
  assert.deepEqual(new Store(file).meta(), { applyOpen: true, tossApplyOpen: true });

  writeFileSync(file, JSON.stringify({ users: [], applications: [], links: [], invites: [], meta: { applyOpen: false, tossApplyOpen: 'yes' } }));
  assert.equal(new Store(file).meta().tossApplyOpen, false);
});

test('switchBroker: the new broker and mode; token, key pin, consent and the pending key and consent links are gone; stop links stay; only the given permissions stay', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: ['info', 'balance', 'buy', 'condition'] });
  const token = s.issueToken(u.id);
  s.updateUser(u.id, { keyPin: 'fp', consent: { version: 'v', at: '2026-12-11T00:00:00.000Z', broker: 'kiwoom' }, email: 'a@example.com' });
  const invite = s.createLink('invite', { userId: u.id }, DAY);
  const reissue = s.createLink('reissue', { userId: u.id }, DAY);
  const consent = s.createLink('consent', { userId: u.id }, DAY);
  const stop = s.createLink('stop', { userId: u.id }, DAY);
  const other = s.createUser({ name: 'b', mode: 'mock', permissions: [] });
  const otherInvite = s.createLink('invite', { userId: other.id }, DAY);

  const switched = s.switchBroker(u.id, 'toss', 'real', ['info', 'balance', 'buy', 'sell']);
  assert.equal(switched.broker, 'toss');
  assert.equal(switched.mode, 'real');
  assert.deepEqual(switched.permissions, ['info', 'balance', 'buy'], 'condition is not in the given list');
  assert.equal(switched.status, 'approved', 'an active user waits for the new key');
  assert.equal(switched.tokenHash, null);
  assert.equal(switched.keyPin, null);
  assert.equal(switched.consent, null);
  assert.equal(switched.email, 'a@example.com', 'the address stays');
  assert.equal(s.findUserByToken(token), undefined, 'the old token finds nobody');
  for (const raw of [invite, reissue, consent]) assert.equal(s.peekLink(raw), null);
  assert.ok(s.peekLink(stop), 'the stop link stays');
  assert.ok(s.peekLink(otherInvite), 'other users keep their links');

  const reloaded = new Store(file).getUser(u.id)!;
  assert.deepEqual(
    [reloaded.broker, reloaded.mode, reloaded.status, reloaded.tokenHash, reloaded.keyPin, reloaded.consent],
    ['toss', 'real', 'approved', null, null, null],
    'saved',
  );
});

test('switchBroker keeps a suspended user suspended, refuses the same broker and an unknown user, and changes nothing when it refuses', () => {
  const file = tempFile();
  const s = new Store(file);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: ['info'] });
  s.issueToken(u.id);
  s.updateUser(u.id, { status: 'suspended', keyPin: 'fp' });
  const before = readFileSync(file, 'utf8');
  assert.throws(() => s.switchBroker(u.id, 'kiwoom', 'real', ['info']), /same broker/);
  assert.throws(() => s.switchBroker('nope', 'toss', 'real', ['info']), /no such user/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(s.getUser(u.id)!.mode, 'mock');

  const switched = s.switchBroker(u.id, 'toss', 'real', ['info']);
  assert.equal(switched.status, 'suspended');
  assert.equal(switched.tokenHash, null);
});

test('updateUser never changes the broker: switchBroker is the only way', () => {
  const s = new Store(tempFile());
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  assert.throws(() => s.updateUser(u.id, { name: 'b', broker: 'toss' } as Parameters<Store['updateUser']>[1]), /switchBroker/);
  assert.equal(s.getUser(u.id)!.broker, 'kiwoom');
  assert.equal(s.getUser(u.id)!.name, 'a');
});

test('purge removes unconfirmed after 24h and pending after 30 days and returns the auto-rejected', () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const s = new Store(tempFile(), () => now);
  const stale = s.upsertApplication({ ...applicationInput, email: 'stale@example.com' });
  const pending = s.upsertApplication({ ...applicationInput, email: 'pending@example.com' });
  s.confirmApplication(pending.id);
  const staleLink = s.createLink('confirm', { applicationId: stale.id }, 365 * DAY);

  now += DAY - 1;
  assert.deepEqual(s.purgeExpired(), []);
  assert.equal(s.listApplications().length, 2);

  now += 2;
  s.upsertApplication({ ...applicationInput, email: 'fresh@example.com' });
  assert.deepEqual(s.purgeExpired(), [], 'unconfirmed are removed silently');
  assert.deepEqual(s.listApplications().map((a) => a.email).sort(), ['fresh@example.com', 'pending@example.com']);
  assert.equal(s.peekLink(staleLink), null);

  now += 29 * DAY - 2;
  assert.deepEqual(s.purgeExpired().map((a) => a.email), [], 'pending lives 30 days from confirmation');
  now += 2;
  const rejected = s.purgeExpired();
  assert.deepEqual(rejected.map((a) => a.email), ['pending@example.com']);
  assert.equal(s.findApplicationByEmail('pending@example.com'), undefined);
  assert.deepEqual(s.listApplications(), [], 'the later unconfirmed one aged out meanwhile');
});

test('purge drops links a week after they were used or expired', () => {
  let now = 1_000_000;
  const file = tempFile();
  const s = new Store(file, () => now);
  const u = s.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const usedRaw = s.createLink('stop', { userId: u.id }, DAY);
  s.useLink(usedRaw, 'stop');
  const liveRaw = s.createLink('consent', { userId: u.id }, 30 * DAY);

  now += 7 * DAY - 1;
  s.purgeExpired();
  assert.ok(readFileSync(file, 'utf8').includes(sha256(usedRaw)));
  now += 2;
  s.purgeExpired();
  const onDisk = readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes(sha256(usedRaw)));
  assert.ok(onDisk.includes(sha256(liveRaw)));
});

test('the same key fingerprint under a different broker is not held by another user', () => {
  const s = new Store(tempFile());
  const holder = s.createUser({ name: 'holder', mode: 'mock', permissions: [] });
  s.updateUser(holder.id, { keyPin: 'fp' });
  assert.equal(holder.broker, 'kiwoom');
  assert.equal(s.keyHeldByOther('fp', 'u2', 'kiwoom'), true);
  assert.equal(s.keyHeldByOther('fp', 'u2', 'toss'), false);
  assert.equal(s.keyHeldByOther('fp', holder.id, 'kiwoom'), false, 'the holder itself is not "another user"');
});

test('a new user and a new application take a broker, default kiwoom, and approval carries it to the user', () => {
  const file = tempFile();
  const s = new Store(file);
  assert.equal(s.createUser({ name: 'a', mode: 'mock', permissions: [] }).broker, 'kiwoom');
  assert.equal(s.createUser({ name: 'b', mode: 'mock', permissions: [], broker: 'toss' }).broker, 'toss');

  const plain = s.upsertApplication(applicationInput);
  assert.equal(plain.broker, 'kiwoom');
  const toss = s.upsertApplication({ ...applicationInput, email: 'toss@example.com', broker: 'toss' });
  assert.equal(toss.broker, 'toss');
  s.confirmApplication(plain.id);
  s.confirmApplication(toss.id);
  assert.equal(s.approveApplication(plain.id, 'mock', ['info']).broker, 'kiwoom');
  assert.equal(s.approveApplication(toss.id, 'mock', ['info']).broker, 'toss');
  assert.deepEqual(new Store(file).listUsers().map((u) => u.broker), ['kiwoom', 'toss', 'kiwoom', 'toss'], 'saved and reloaded');
});
