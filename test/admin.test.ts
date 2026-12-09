import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { KiwoomClient } from '../src/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { ENDPOINTS, FakeKiwoom } from './helpers.ts';

const ORIGIN = 'https://gw.test';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-admin-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const client = new KiwoomClient(ENDPOINTS, fake.fetch);
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, client, orderLog,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
  });
  const adminGet = (path: string, jwt = 'good') =>
    app.request(path, { headers: { 'cf-access-jwt-assertion': jwt } });
  const adminPost = (path: string, form: Record<string, string | string[]> = {}, opts: { jwt?: string; origin?: string | null } = {}) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
    const headers: Record<string, string> = { 'cf-access-jwt-assertion': opts.jwt ?? 'good', 'content-type': 'application/x-www-form-urlencoded' };
    if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
    return app.request(path, { method: 'POST', headers, body });
  };
  const apiGet = (path: string, token: string) =>
    app.request(path, { headers: { authorization: `Bearer ${token}`, 'x-kiwoom-app-key': 'K', 'x-kiwoom-secret-key': 'S' } });
  return { store, fake, app, adminGet, adminPost, apiGet, orderLog };
}

function inviteCodeFrom(html: string): string {
  const m = /\/invite\/([A-Za-z0-9_-]+)/.exec(html);
  assert.ok(m, 'invite link not found in page');
  return m[1];
}

// ── 관리 페이지 ────────────────────────────────────────

test('admin page requires a verified Access login', async () => {
  const { adminGet, app } = setup();
  assert.equal((await adminGet('/admin', 'bad')).status, 403);
  assert.equal((await app.request('/admin')).status, 403);
  assert.equal((await adminGet('/admin')).status, 200);
});

test('admin page lists users with names escaped', async () => {
  const { store, adminGet } = setup();
  store.createUser({ name: '<script>alert(1)</script>', mode: 'mock', permissions: [] });
  const html = await (await adminGet('/admin')).text();
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('admin pages let the browser send the real Origin on their own form POSTs', async () => {
  // With "no-referrer" browsers serialize the Origin of a POST as "null" (Fetch spec), so the
  // same-origin check below refused the admin's own "add user" form. "same-origin" keeps the
  // real Origin for our own forms and still sends nothing to other sites.
  const { adminGet } = setup();
  const r = await adminGet('/admin');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('referrer-policy'), 'same-origin');
});

test('admin POST without matching Origin is refused (CSRF)', async () => {
  const { store, adminPost } = setup();
  assert.equal((await adminPost('/admin/users', { name: 'x', mode: 'mock' }, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await adminPost('/admin/users', { name: 'x', mode: 'mock' }, { origin: null })).status, 403);
  assert.equal(store.listUsers().length, 0);
});

test('admin POST without Access login is refused', async () => {
  const { store, adminPost } = setup();
  assert.equal((await adminPost('/admin/users', { name: 'x', mode: 'mock' }, { jwt: 'bad' })).status, 403);
  assert.equal(store.listUsers().length, 0);
});

test('creating a user stores name, mode and only known permissions', async () => {
  const { store, adminPost } = setup();
  const r = await adminPost('/admin/users', { name: '홍길동', mode: 'real', perm: ['info', 'buy', 'hack'] });
  assert.equal(r.status, 303);
  const [u] = store.listUsers();
  assert.equal(u.name, '홍길동');
  assert.equal(u.mode, 'real');
  assert.deepEqual(u.permissions, ['info', 'buy']);
});

test('updating permissions and mode', async () => {
  const { store, adminPost } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: ['info'] });
  await adminPost(`/admin/users/${u.id}`, { name: 'a', mode: 'mock', perm: ['balance', 'condition'] });
  assert.deepEqual(store.getUser(u.id)!.permissions, ['balance', 'condition']);
});

test('suspend blocks the API and drops cached Kiwoom tokens; resume restores', async () => {
  const { store, fake, adminPost, apiGet } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: ['info'] });
  const { token } = store.redeemInvite(store.createInvite(u.id))!;
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 0, stk_nm: 'x' } }, { body: { return_code: 0, stk_nm: 'x' } });

  assert.equal((await apiGet('/api/stocks/005930', token)).status, 200);
  await adminPost(`/admin/users/${u.id}/suspend`);
  assert.equal((await apiGet('/api/stocks/005930', token)).status, 403);
  await adminPost(`/admin/users/${u.id}/resume`);
  assert.equal((await apiGet('/api/stocks/005930', token)).status, 200);
  assert.equal(fake.tokenCalls().length, 2, 'suspend must drop the cached Kiwoom token');
});

test('unpin clears the Kiwoom key binding', async () => {
  const { store, adminPost } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  store.updateUser(u.id, { keyPin: 'abc' });
  await adminPost(`/admin/users/${u.id}/unpin`);
  assert.equal(store.getUser(u.id)!.keyPin, null);
});

test('delete removes the user and their token stops working', async () => {
  const { store, adminPost, apiGet } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: ['info'] });
  const { token } = store.redeemInvite(store.createInvite(u.id))!;
  await adminPost(`/admin/users/${u.id}/delete`);
  assert.equal(store.getUser(u.id), undefined);
  assert.equal((await apiGet('/api/me', token)).status, 401);
});

test('making an invite shows a one-time link', async () => {
  const { store, adminPost } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const html = await (await adminPost(`/admin/users/${u.id}/invite`)).text();
  assert.ok(html.includes(`${ORIGIN}/invite/`));
  assert.equal(store.peekInvite(inviteCodeFrom(html))?.user.id, u.id);
});

test('recent orders appear on the admin page', async () => {
  const { adminGet, orderLog } = setup();
  orderLog.append({
    at: '2026-12-09T01:31:00.000Z', userId: 'u', userName: '홍길동', mode: 'mock', side: 'buy',
    code: '123456', qty: 7, type: 'market', price: null, outcome: 'accepted', orderNo: '0000999', message: '',
  });
  const html = await (await adminGet('/admin')).text();
  assert.ok(html.includes('123456'));
  assert.ok(html.includes('0000999'));
});

// ── 초대 링크 ─────────────────────────────────────────

test('opening an invite (GET) shows a button and does not consume it', async () => {
  const { store, app } = setup();
  const u = store.createUser({ name: '홍길동', mode: 'mock', permissions: [] });
  const code = store.createInvite(u.id);

  for (let i = 0; i < 2; i += 1) {
    const r = await app.request(`/invite/${code}`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes('<form method="post"'));
    assert.ok(!/kgw_[A-Za-z0-9_-]{20,}/.test(html), 'GET must not reveal a token');
  }
  assert.ok(store.peekInvite(code));
});

test('POST reveals a working token once; a second POST gets 410', async () => {
  const { store, app } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = store.createInvite(u.id);

  const r = await app.request(`/invite/${code}`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('referrer-policy'), 'same-origin');
  const html = await r.text();
  const token = /kgw_[A-Za-z0-9_-]{40,}/.exec(html)?.[0];
  assert.ok(token);
  assert.ok(html.includes('203.0.113.10'), 'setup steps mention the server IP');
  assert.ok(html.includes(`${ORIGIN}/api`));

  const me = await app.request('/api/me', { headers: { authorization: `Bearer ${token}`, 'x-kiwoom-app-key': 'K', 'x-kiwoom-secret-key': 'S' } });
  assert.equal(me.status, 200);
  assert.equal((await app.request(`/invite/${code}`, { method: 'POST' })).status, 410);
});

test('unknown invite code is 404', async () => {
  const { app } = setup();
  assert.equal((await app.request('/invite/nope')).status, 404);
  assert.equal((await app.request('/invite/nope', { method: 'POST' })).status, 410);
});

test('redeeming a new invite drops the user\'s cached Kiwoom token', async () => {
  const { store, fake, app, apiGet } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: ['info'] });
  const first = store.redeemInvite(store.createInvite(u.id))!;
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 0 } }, { body: { return_code: 0 } });
  await apiGet('/api/stocks/005930', first.token);

  const html = await (await app.request(`/invite/${store.createInvite(u.id)}`, { method: 'POST' })).text();
  const second = /kgw_[A-Za-z0-9_-]{40,}/.exec(html)![0];
  assert.equal((await apiGet('/api/stocks/005930', first.token)).status, 401);
  assert.equal((await apiGet('/api/stocks/005930', second)).status, 200);
  assert.equal(fake.tokenCalls().length, 2);
});

test('guide for the AI is public and describes the endpoints', async () => {
  const { app } = setup();
  const r = await app.request('/guide');
  assert.equal(r.status, 200);
  const text = await r.text();
  for (const p of ['/api/me', '/api/stocks/', '/api/balance', '/api/orders/buy', '/api/orders/sell', 'confirm']) {
    assert.ok(text.includes(p), `guide mentions ${p}`);
  }
});

test('the root address serves the same guide, so the AI only needs the domain', async () => {
  const { app } = setup();
  const r = await app.request('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/plain.*utf-8/i);
  assert.equal(await r.text(), await (await app.request('/guide')).text());
});

test('the guide tells a human visitor how to get access, and the AI to start with /api/me', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  assert.match(text, /초대 링크/);
  assert.match(text, /먼저 GET \/api\/me/);
});
