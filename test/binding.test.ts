import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Mode } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

const ORIGIN = 'https://gw.test';
const BUY = { code: '005930', qty: 1, type: 'market', confirm: true };

const refusedKey = { status: 400, body: { return_code: 3, return_msg: '[8001:앱키가 올바르지 않습니다]' } };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-bind-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  /** 그 경로로 가는 키움 요청을 gate 가 풀릴 때까지 붙잡아 두는 문 (그 사이 상태를 바꾸는 테스트용) */
  const hold: { path: string; gate: Promise<void> | null; waiting: number } = { path: '', gate: null, waiting: 0 };
  const fetchImpl: typeof fetch = async (input, init) => {
    if (hold.gate && new URL(String(input)).pathname === hold.path) {
      hold.waiting += 1;
      await hold.gate;
    }
    return fake.fetch(input, init);
  };
  const clock = { now: Date.UTC(2026, 11, 11, 1, 0) };
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fetchImpl), now: () => clock.now, fillCheckWaitsMs: [0, 0, 0] }), orderLog,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: ORIGIN, serverIp: '127.0.0.1' },
    now: () => clock.now,
  });

  /** 사용자 하나와, 그 사용자의 접속 토큰으로 (기본은 자기) 앱 키를 실어 보내는 요청 */
  const addUser = (name: string, appKey: string, o: { mode?: Mode } = {}) => {
    const user = store.createUser({ name, mode: o.mode ?? 'mock', permissions: ['info', 'balance', 'buy', 'sell'] });
    const { token } = store.redeemInvite(store.createInvite(user.id))!;
    store.updateUser(user.id, { consent: currentConsent() });
    const headers = (key: string) => ({ authorization: `Bearer ${token}.${key}.SECRET-${key}` });
    return {
      user,
      token,
      get: (path: string, key = appKey) => app.request(path, { headers: headers(key) }),
      post: (path: string, body: unknown, key = appKey) =>
        app.request(path, { method: 'POST', headers: { ...headers(key), 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    };
  };
  const adminPost = (path: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': 'good', origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
  /** 키움에 그 TR 을 보낸 횟수 */
  const sent = (apiId: string) => fake.apiCalls().filter((c) => c.headers['api-id'] === apiId).length;
  const userOf = (id: string) => store.getUser(id)!;
  return { store, fake, hold, app, addUser, adminPost, sent, userOf };
}

async function errorOf(r: Response): Promise<string> {
  return ((await r.json()) as { error: string }).error;
}

async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ── 사용자당 키 하나 ──────────────────────────────────

const KEY_TAKEN = '이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.';

test('a key already pinned to another user is refused after the proof, and nobody changes', async () => {
  const { addUser, fake, sent, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  assert.equal((await a.get('/api/stocks/005930')).status, 200);
  const b = addUser('b', 'KEY-B');
  const aBefore = structuredClone(userOf(a.user.id));
  const bToken = userOf(b.user.id).tokenHash;
  const tokens = fake.tokenCalls().length;

  const r = await b.post('/api/orders/buy', BUY, 'KEY-A');
  assert.equal(r.status, 403);
  assert.equal(await errorOf(r), KEY_TAKEN);
  assert.equal(fake.tokenCalls().length, tokens + 1, 'the key was proven first');
  assert.equal(sent('kt10000'), 0, 'the buy was never sent');
  assert.deepEqual(userOf(a.user.id), aBefore, 'a is untouched');
  const now = userOf(b.user.id);
  assert.equal(now.status, 'active');
  assert.equal(now.keyPin, null);
  assert.equal(now.tokenHash, bToken);
});

test('a suspended holder still blocks the owner', async () => {
  const { addUser, adminPost, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  assert.equal((await a.get('/api/stocks/005930')).status, 200);
  assert.equal((await adminPost(`/admin/users/${a.user.id}/suspend`)).status, 303);
  const b = addUser('b', 'KEY-B');

  const r = await b.get('/api/stocks/005930', 'KEY-A');
  assert.equal(r.status, 403);
  assert.equal(await errorOf(r), KEY_TAKEN);
  assert.equal(userOf(a.user.id).status, 'suspended');
  assert.equal(userOf(a.user.id).keyPin, keyFingerprint('KEY-A'));
  assert.equal(userOf(b.user.id).status, 'active');
  assert.equal(userOf(b.user.id).keyPin, null);
});

test('unpin alone lets the wrong holder re-bind; delete or suspend+unpin lets the owner bind', async () => {
  // (가) 묶음 해제만: 잘못 가진 사용자의 다음 요청이 그 키를 다시 묶는다
  {
    const { addUser, adminPost, userOf } = setup();
    const wrong = addUser('wrong', 'KEY-X');
    assert.equal((await wrong.get('/api/stocks/005930')).status, 200);
    const owner = addUser('owner', 'KEY-O');
    assert.equal((await adminPost(`/admin/users/${wrong.user.id}/unpin`)).status, 303);
    assert.equal(userOf(wrong.user.id).keyPin, null);
    assert.equal((await wrong.get('/api/stocks/005930')).status, 200);
    assert.equal(userOf(wrong.user.id).keyPin, keyFingerprint('KEY-X'), 'bound again');
    const r = await owner.get('/api/stocks/005930', 'KEY-X');
    assert.equal(r.status, 403);
    assert.equal(await errorOf(r), KEY_TAKEN);
    assert.equal(userOf(owner.user.id).keyPin, null);
    assert.equal(userOf(wrong.user.id).status, 'active');
  }
  // (나) 삭제: 진짜 주인의 다음 요청이 묶는다
  {
    const { addUser, adminPost, store, userOf } = setup();
    const wrong = addUser('wrong', 'KEY-X');
    assert.equal((await wrong.get('/api/stocks/005930')).status, 200);
    const owner = addUser('owner', 'KEY-O');
    assert.equal((await adminPost(`/admin/users/${wrong.user.id}/delete`)).status, 303);
    assert.equal(store.getUser(wrong.user.id), undefined);
    assert.equal((await owner.get('/api/stocks/005930', 'KEY-X')).status, 200);
    assert.equal(userOf(owner.user.id).keyPin, keyFingerprint('KEY-X'));
  }
  // (다) 정지한 뒤 묶음 해제: 진짜 주인의 다음 요청이 묶고, 잘못 가진 사용자는 정지 그대로
  {
    const { addUser, adminPost, userOf } = setup();
    const wrong = addUser('wrong', 'KEY-X');
    assert.equal((await wrong.get('/api/stocks/005930')).status, 200);
    const owner = addUser('owner', 'KEY-O');
    assert.equal((await adminPost(`/admin/users/${wrong.user.id}/suspend`)).status, 303);
    assert.equal((await adminPost(`/admin/users/${wrong.user.id}/unpin`)).status, 303);
    assert.equal((await owner.get('/api/stocks/005930', 'KEY-X')).status, 200);
    assert.equal(userOf(owner.user.id).keyPin, keyFingerprint('KEY-X'));
    assert.equal(userOf(wrong.user.id).status, 'suspended');
    assert.equal(userOf(wrong.user.id).keyPin, null);
  }
});

test('two users racing with the same key: exactly one binds', async () => {
  const { addUser, hold, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  const b = addUser('b', 'KEY-B');
  let release!: () => void;
  hold.path = '/oauth2/token';
  hold.gate = new Promise((resolve) => { release = resolve; });
  const requests = [a.get('/api/stocks/005930', 'KEY-X'), b.get('/api/stocks/005930', 'KEY-X')];
  await until(() => hold.waiting === 2);
  release();
  const results = await Promise.all(requests);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
  assert.equal(await errorOf(results.find((r) => r.status === 403)!), KEY_TAKEN);
  const bound = [a.user.id, b.user.id].filter((id) => userOf(id).keyPin === keyFingerprint('KEY-X'));
  assert.equal(bound.length, 1, 'exactly one user holds the key');
  for (const id of [a.user.id, b.user.id]) assert.equal(userOf(id).status, 'active');
});

test('a key nobody holds is never checked before the proof', async () => {
  // 증명이 실패하면 남이 가진 키든 아무도 안 가진 키든 키움의 거절이 그대로 나간다 (앱 키만으로는 등록 여부를 알 수 없다)
  const { addUser, fake, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  assert.equal((await a.get('/api/stocks/005930')).status, 200);
  const aBefore = structuredClone(userOf(a.user.id));
  const b = addUser('b', 'KEY-B');
  for (const key of ['KEY-NOBODY', 'KEY-A']) {
    fake.reply('/oauth2/token', refusedKey);
    const r = await b.get('/api/stocks/005930', key);
    assert.equal(r.status, 422, key);
    const error = await errorOf(r);
    assert.match(error, /8001/, key);
    assert.notEqual(error, KEY_TAKEN, key);
  }
  assert.equal(userOf(b.user.id).keyPin, null);
  assert.equal(userOf(b.user.id).status, 'active');
  assert.deepEqual(userOf(a.user.id), aBefore, 'a is untouched');
});
// ── 키 묶기 ───────────────────────────────────────────

test('two buys at once with someone else\'s key both stop and never reach the order API', async () => {
  const { addUser, sent, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  assert.equal((await a.get('/api/stocks/005930')).status, 200);
  const b = addUser('b', 'KEY-B');

  const results = await Promise.all([b.post('/api/orders/buy', BUY, 'KEY-A'), b.post('/api/orders/buy', BUY, 'KEY-A')]);
  assert.deepEqual(results.map((r) => r.status), [403, 403]);
  for (const r of results) assert.equal(await errorOf(r), KEY_TAKEN);
  assert.equal(sent('kt10000'), 0);
  assert.equal(userOf(a.user.id).status, 'active');
  assert.equal(userOf(b.user.id).status, 'active');
  assert.equal(userOf(b.user.id).keyPin, null);
});

test('a wrong key is never bound (mock and real), and binding never looks up accounts', async () => {
  for (const mode of ['mock', 'real'] as const) {
    const { addUser, fake, userOf, sent } = setup();
    const a = addUser('a', 'KEY-A');
    assert.equal((await a.get('/api/stocks/005930')).status, 200);
    const b = addUser('b', 'KEY-B', { mode });

    fake.reply('/oauth2/token', refusedKey);
    const r = await b.get('/api/stocks/005930', 'TYPO');
    assert.equal(r.status, 422, mode);
    assert.match(await errorOf(r), /8001/, 'Kiwoom\'s reason, unchanged');
    assert.equal(userOf(b.user.id).keyPin, null, mode);
    assert.equal(userOf(b.user.id).status, 'active', mode);
    assert.equal(userOf(a.user.id).status, 'active', mode);
    assert.equal(sent('ka00001'), 0, `${mode}: no account lookup, neither for a's bind nor for the refused key`);
  }
});

test('a key bound by someone else while the first request waits on Kiwoom is not bound', async () => {
  const { addUser, store, hold, userOf, sent } = setup();
  const c = addUser('c', 'KEY-C');
  const d = addUser('d', 'KEY-D');
  let release!: () => void;
  hold.path = '/oauth2/token';
  hold.gate = new Promise((resolve) => { release = resolve; });
  const request = c.get('/api/stocks/005930', 'KEY-X');
  await until(() => hold.waiting === 1);
  store.updateUser(d.user.id, { keyPin: keyFingerprint('KEY-X') }); // 증명을 기다리는 사이 d 가 KEY-X 를 묶었다
  release();
  const r = await request;
  assert.equal(r.status, 403);
  assert.equal(await errorOf(r), KEY_TAKEN);
  assert.equal(sent('ka10001'), 0, 'the handler did not run');
  assert.equal(userOf(c.user.id).keyPin, null);
  assert.equal(userOf(c.user.id).status, 'active', 'c is refused, not stopped');
  assert.equal(userOf(d.user.id).status, 'active');
});

// ── /me 는 첫 사용 확인용 ─────────────────────────────

test('GET /api/me answers a refused first key with the reason: nothing bound, exactly one token call', async () => {
  const { addUser, fake, userOf } = setup();
  const b = addUser('b', 'KEY-B');
  fake.reply('/oauth2/token', refusedKey);
  const r = await b.get('/api/me', 'TYPO');
  assert.equal(r.status, 200);
  const body = (await r.json()) as { accounts: unknown; accountsError: string };
  assert.equal(body.accounts, null);
  assert.match(body.accountsError, /8001/);
  assert.equal(fake.tokenCalls().length, 1);
  assert.equal(fake.apiCalls().length, 0);
  assert.equal(userOf(b.user.id).keyPin, null);
});

test('the /me hand-off is narrow: other routes and an unreachable Kiwoom still fail', async () => {
  const { addUser, fake } = setup();
  const b = addUser('b', 'KEY-B');
  fake.reply('/oauth2/token', refusedKey);
  assert.equal((await b.get('/api/stocks/005930', 'TYPO')).status, 422);
  fake.reply('/oauth2/token', new TypeError('fetch failed'));
  const r = await b.get('/api/me', 'TYPO');
  assert.equal(r.status, 503);
  assert.match(await errorOf(r), /^증권사 서버에 연결하지 못했습니다/, 'me does not name the broker');
});

test('GET /api/me with a key pinned to someone else is the 403, not the hand-off', async () => {
  const { addUser, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  assert.equal((await a.get('/api/stocks/005930')).status, 200);
  const b = addUser('b', 'KEY-B');
  const r = await b.get('/api/me', 'KEY-A');
  assert.equal(r.status, 403);
  assert.equal(await errorOf(r), KEY_TAKEN.replace('키움', '증권사'), 'me does not name the broker');
  assert.equal(userOf(b.user.id).keyPin, null);
});

// ── 운영자 ────────────────────────────────────────────

test('unpin clears only the key pin', async () => {
  const { addUser, adminPost, userOf } = setup();
  const a = addUser('a', 'KEY-A');
  assert.equal((await a.get('/api/stocks/005930')).status, 200);
  const before = structuredClone(userOf(a.user.id));
  assert.equal(before.keyPin, keyFingerprint('KEY-A'));

  assert.equal((await adminPost(`/admin/users/${a.user.id}/unpin`)).status, 303);
  assert.deepEqual(userOf(a.user.id), { ...before, keyPin: null }, 'status, token and consent stay');
});

test('the admin card shows how to settle a key dispute next to unpin', async () => {
  const { app, store } = setup();
  const a = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  store.updateUser(a.id, { keyPin: 'pin-a' });
  const html = await (await app.request('/admin', { headers: { 'cf-access-jwt-assertion': 'good' } })).text();
  assert.match(html, /키 묶음 해제<\/button><\/form> <span class="muted">키 다툼이면 잘못 가진 사용자를 삭제하거나, 정지한 뒤 키 묶음 해제하세요\. 묶음 해제만 하면 그 사용자가 다음 요청에서 키를 다시 묶습니다\.<\/span>/);
  store.updateUser(a.id, { keyPin: null });
  const unpinned = await (await app.request('/admin', { headers: { 'cf-access-jwt-assertion': 'good' } })).text();
  assert.ok(!unpinned.includes('키 다툼이면'), 'no hint without a pinned key');
});
