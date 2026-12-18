/** 고지 동의 확인: 동의 없는 새 사용자 막기, 고지 버전이 바뀐 뒤 14일 유예와 그 뒤의 매수 차단, notice 필드 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { Store, type User } from '../src/store.ts';
import type { Broker } from '../src/brokers/types.ts';
import { KIWOOM_NOTICE } from '../src/brokers/kiwoom/onboarding.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { KEY_TAKEN_MESSAGE } from '../src/auth.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { addNotice } from '../src/consent.ts';
import { NOTICE_CHANGED_AT, NOTICE_VERSION } from '../src/notice.ts';
import { ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

const KEY = 'APPKEY-1';
const DAY = 86_400_000;
const NEEDED = '책임 고지 동의가 필요합니다. 메일로 받은 링크에서 동의하세요.';
const NOTICE = '책임 고지가 바뀌었습니다. 메일의 동의 링크에서 다시 동의해야 계속 매수할 수 있습니다.';
const OLD = { version: '2026-01-01', at: '2026-01-02T00:00:00.000Z' };
const CURRENT = { version: NOTICE_VERSION, at: '2026-12-11T00:00:00.000Z' };
const IN_GRACE = NOTICE_CHANGED_AT + 3 * DAY;
const AFTER_GRACE = NOTICE_CHANGED_AT + 15 * DAY;
const BUY = { code: '005930', qty: 1, type: 'market', confirm: true };
const RESERVE_BUY = { code: '005930', qty: 1, type: 'limit', price: 299000, confirm: true };

interface Opts {
  consent?: User['consent'];
  at?: number;
}

function setup(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-consent-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const clock = { now: o.at ?? IN_GRACE };
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), now: () => clock.now, fillCheckWaitsMs: [0, 0, 0] }), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    now: () => clock.now,
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions: ['info', 'balance', 'buy', 'sell'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: o.consent ?? null, keyPin: keyFingerprint(KEY) });
  const headers = { authorization: `Bearer ${token}.${KEY}.SECRET-1` };
  const get = (path: string) => app.request(path, { headers });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { app, store, fake, clock, user, get, post };
}

test('a new user without consent gets 403 on every /api route, Kiwoom is not asked and the handler does not run', async () => {
  const s = setup();
  for (const [method, path] of [['GET', '/api/me'], ['GET', '/api/balance'], ['POST', '/api/orders/sell'], ['POST', '/api/orders/buy']]) {
    const r = method === 'GET' ? await s.get(path) : await s.post(path, BUY);
    assert.equal(r.status, 403, path);
    assert.deepEqual(await r.json(), { error: NEEDED }, path);
  }
  assert.equal(s.fake.apiCalls().length, 0);
});

test('a user who consented to the current version gets no notice', async () => {
  const s = setup({ consent: CURRENT, at: AFTER_GRACE });
  const r = await s.get('/api/me');
  assert.equal(r.status, 200);
  assert.equal('notice' in ((await r.json()) as object), false);
  assert.equal((await s.post('/api/orders/buy', BUY)).status, 200);
});

test('an old consent version inside the 14 days: everything works and every JSON response carries the notice', async () => {
  const s = setup({ consent: OLD });
  const me = await s.get('/api/me');
  assert.equal(me.status, 200);
  assert.equal(((await me.json()) as { notice: string }).notice, NOTICE);
  const bought = await s.post('/api/orders/buy', BUY);
  assert.equal(bought.status, 200);
  const body = (await bought.json()) as { outcome: string; notice: string };
  assert.equal(body.outcome, 'accepted');
  assert.equal(body.notice, NOTICE);
  // 오류 응답에도
  const bad = await s.get('/api/stocks/xyz');
  assert.equal(bad.status, 400);
  const badBody = (await bad.json()) as { error: string; notice: string };
  assert.ok(badBody.error);
  assert.equal(badBody.notice, NOTICE);
  const unknown = await s.get('/api/nothing-here');
  assert.equal(unknown.status, 404);
  assert.equal(((await unknown.json()) as { notice: string }).notice, NOTICE);
  assert.equal(me.headers.get('content-type')?.startsWith('application/json'), true);
});

test('the grace period is 14 days from NOTICE_CHANGED_AT, measured with the injected clock', async () => {
  const s = setup({ consent: OLD, at: NOTICE_CHANGED_AT + 14 * DAY - 1 });
  assert.equal((await s.post('/api/orders/buy', BUY)).status, 200, 'the last millisecond is still grace');
  s.clock.now = NOTICE_CHANGED_AT + 14 * DAY;
  assert.equal((await s.post('/api/orders/buy', { ...BUY, qty: 2 })).status, 403);
});

test('after the grace period only buy and reserve-buy are blocked; the notice stays on everything else', async () => {
  const s = setup({ consent: OLD, at: AFTER_GRACE });
  const buy = await s.post('/api/orders/buy', BUY);
  assert.equal(buy.status, 403);
  const buyBody = (await buy.json()) as { error: string; notice: string };
  assert.match(buyBody.error, /고지 동의가 필요해 매수가 막혔습니다/);
  assert.match(buyBody.error, /동의 링크/);
  assert.equal(buyBody.notice, NOTICE);
  const reserve = await s.post('/api/reservations/buy', RESERVE_BUY);
  assert.equal(reserve.status, 403);
  assert.match(((await reserve.json()) as { error: string }).error, /매수가 막혔습니다/);
  assert.equal(s.fake.apiCalls().length, 0, 'a blocked buy never reaches Kiwoom');

  const sell = await s.post('/api/orders/sell', BUY);
  assert.equal(sell.status, 200);
  assert.equal(((await sell.json()) as { notice: string }).notice, NOTICE);
  for (const path of ['/api/me', '/api/balance', '/api/orders/open']) {
    const r = await s.get(path);
    assert.equal(r.status, 200, path);
    assert.equal(((await r.json()) as { notice: string }).notice, NOTICE, path);
  }
  assert.equal((await s.post('/api/orders/cancel', { orderNo: '1', code: '005930', confirm: true })).status, 200);
});

test('a suspended user or a key pinned to someone else beats the consent answer', async () => {
  const suspended = setup();
  suspended.store.updateUser(suspended.user.id, { status: 'suspended' });
  const sus = await suspended.get('/api/me');
  assert.equal(sus.status, 403);
  assert.match(((await sus.json()) as { error: string }).error, /정지/);

  // 묶기가 동의보다 먼저: 다른 사용자에게 묶인 키로 온 첫 요청은 동의가 없어도 그 키의 403
  const taken = setup();
  taken.store.updateUser(taken.user.id, { keyPin: null });
  const holder = taken.store.createUser({ name: '다른 사용자', mode: 'mock', permissions: ['info'] });
  taken.store.updateUser(holder.id, { keyPin: keyFingerprint(KEY) });
  const r = await taken.get('/api/me');
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as { error: string }).error, KEY_TAKEN_MESSAGE.replace('키움', '증권사'), 'me does not name the broker');
});

test('addNotice only rewrites JSON objects: text, arrays, empty and broken bodies pass through untouched', async () => {
  const user = { id: 'u', broker: 'kiwoom', consent: OLD } as User;
  // addNotice 는 사용자의 증권사(c.get('broker'))의 고지와 비교한다: 키움 고지를 그대로 준다
  const broker = { id: 'kiwoom', notice: KIWOOM_NOTICE } as Broker;
  const app = new Hono<{ Variables: { user: User; broker: Broker } }>();
  app.use('*', addNotice());
  app.use('*', async (c, next) => { c.set('user', user); c.set('broker', broker); await next(); });
  app.get('/object', (c) => c.json({ a: 1 }, 201));
  app.get('/array', (c) => c.json([1, 2]));
  app.get('/text', (c) => c.text('{"a":1}'));
  app.get('/html', (c) => c.html('<p>hi</p>', 400));
  app.get('/empty', (c) => c.body(null, 204));
  app.get('/broken', (c) => c.body('{nope', 200, { 'content-type': 'application/json' }));
  app.get('/null', (c) => c.json(null));

  const object = await app.request('/object');
  assert.equal(object.status, 201);
  assert.deepEqual(await object.json(), { a: 1, notice: NOTICE });
  assert.equal(await (await app.request('/array')).text(), '[1,2]');
  const text = await app.request('/text');
  assert.equal(await text.text(), '{"a":1}');
  assert.match(text.headers.get('content-type') ?? '', /^text\/plain/);
  const html = await app.request('/html');
  assert.equal(html.status, 400);
  assert.equal(await html.text(), '<p>hi</p>');
  assert.equal((await app.request('/empty')).status, 204);
  assert.equal(await (await app.request('/broken')).text(), '{nope');
  assert.equal(await (await app.request('/null')).text(), 'null');
});

test('the notice and the privacy page say the app key fingerprint (SHA-256) is stored, in a new notice version', async () => {
  const { NOTICE_ITEMS, PRIVACY_ITEMS } = await import('../src/notice.ts');
  const transit = NOTICE_ITEMS.find((n) => n.id === 'transit')?.text ?? '';
  assert.match(transit, /키 원문은 저장하지 않지만, 앱 키의 지문\(SHA-256 해시\)은 저장하고/);
  assert.ok(!transit.includes('키는 저장하지 않지만'));
  const collected = PRIVACY_ITEMS.find((p) => p.title === '수집하는 정보')?.text ?? '';
  assert.match(collected, /키움 앱 키의 지문\(SHA-256 해시/);
  assert.equal(NOTICE_VERSION, '2026-12-13');
  assert.equal(NOTICE_CHANGED_AT, Date.parse('2026-12-13T00:00:00+09:00'));
});

test('the privacy page names the Toss fingerprint too (client_id, SHA-256), as a case that holds on a Kiwoom-only server', async () => {
  const { PRIVACY_ITEMS } = await import('../src/notice.ts');
  const collected = PRIVACY_ITEMS.find((p) => p.title === '수집하는 정보')?.text ?? '';
  assert.match(collected, /키움 앱 키의 지문\(SHA-256 해시, 키 원문과 시크릿 키는 저장하지 않음\) 또는 토스증권을 쓰는 경우 client_id 의 지문\(SHA-256 해시, client_id 원문과 client_secret 은 저장하지 않음\)/);
});

test('the privacy page lists the chosen broker among the collected items, next to the wished mode and features (stored per user and per application)', async () => {
  const { PRIVACY_ITEMS } = await import('../src/notice.ts');
  const collected = PRIVACY_ITEMS.find((p) => p.title === '수집하는 정보')?.text ?? '';
  assert.match(collected, /^메일 주소, 이름, 증권사, 희망 모드·기능, 신청 사유/);
});
