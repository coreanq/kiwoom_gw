import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { NOTICE_ITEMS } from '../src/notice.ts';
import { currentConsent, ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

const ORIGIN = 'https://gw.test';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-admin-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const client = new KiwoomClient(ENDPOINTS, fake.fetch);
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client }), orderLog,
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
    app.request(path, { headers: { authorization: `Bearer ${token}.K.S` } });
  // 초대 링크 소비: 키움 앱 키와 시크릿 키를 함께 넣어야 통합 키가 나온다.
  // 링크 POST 는 같은 출처에서, cf-connecting-ip 와 함께, 고지·개인정보·나이 동의와 함께
  const redeem = (code: string, keys: Record<string, string> = { appKey: 'APPKEY-1', secretKey: 'SECRET-1' }) =>
    app.request(`/invite/${code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, 'cf-connecting-ip': '198.51.100.7' },
      body: new URLSearchParams({ ...consentForm(), ...keys }),
    });
  return { store, fake, app, adminGet, adminPost, apiGet, redeem, orderLog };
}

/** 고지 항목 전부, 개인정보, 나이 체크 */
function consentForm(): Record<string, string> {
  const form: Record<string, string> = { privacy: 'on', age: 'on' };
  for (const n of NOTICE_ITEMS) form[`notice_${n.id}`] = 'on';
  return form;
}

function inviteCodeFrom(html: string): string {
  const m = /\/l\/([A-Za-z0-9_-]+)/.exec(html);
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
  store.updateUser(u.id, { consent: currentConsent() });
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

test('making an invite shows a one-time /l/ link valid for 7 days', async () => {
  const { store, adminPost } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const html = await (await adminPost(`/admin/users/${u.id}/invite`)).text();
  assert.ok(html.includes(`${ORIGIN}/l/`));
  assert.ok(html.includes('7일'));
  assert.equal(store.peekInvite(inviteCodeFrom(html))?.user.id, u.id);
});

test('the invite link page copies the link on a click and says so: one inline script, allowed by its sha256 hash only', async () => {
  const { store, adminPost } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const r = await adminPost(`/admin/users/${u.id}/invite`);
  const html = await r.text();
  const link = `${ORIGIN}/l/${inviteCodeFrom(html)}`;
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'one inline script');
  assert.ok(!/<script[^>]*\ssrc=/.test(html), 'no external script');
  const hash = createHash('sha256').update(scripts[0][1]).digest('base64');
  const csp = r.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes(`script-src 'sha256-${hash}'`), 'the CSP allows exactly that script');
  assert.ok(csp.includes("default-src 'none'") && !/script-src[^;]*unsafe/.test(csp), 'nothing else opens');
  assert.match(scripts[0][1], /navigator\.clipboard\.writeText/, 'copies to the clipboard');
  assert.ok(!scripts[0][1].includes('/l/'), 'the link is not inside the script');
  const box = /<p class="token"([^>]*)>([^<]+)<\/p>/.exec(html);
  assert.ok(box, 'the link box');
  assert.equal(box![2], link, 'the box holds the link and nothing else, so that is what gets copied');
  assert.match(box![1], /role="button"/);
  assert.match(box![1], /tabindex="0"/, 'works from the keyboard');
  assert.match(box![1], /data-copied="[^"]*전달[^"]*"/, 'the message after a copy says what to do with the link');
  assert.match(html, /<p[^>]*id="copy-status"[^>]*role="status"/, 'the message is announced');
  assert.ok(html.includes('누르면 복사됩니다'), 'the page says a click copies');
});

test('the admin page itself carries no script', async () => {
  const { adminGet } = setup();
  const r = await adminGet('/admin');
  assert.ok(!(await r.text()).includes('<script'));
  assert.ok(!(r.headers.get('content-security-policy') ?? '').includes('script-src'));
});

test('recent orders appear on the admin page', async () => {
  const { adminGet, orderLog } = setup();
  orderLog.append({
    at: '2026-12-09T01:31:00.000Z', userId: 'u', userName: '홍길동', email: null, mode: 'mock', side: 'buy',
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
    assert.match(html, /<input type="text" name="appKey"[^>]*autocomplete="off"[^>]*required/);
    assert.match(html, /<input type="text" name="secretKey"[^>]*autocomplete="off"[^>]*required/);
    assert.ok(html.includes('203.0.113.10'), 'shows the server IP before the keys are made (the portal may ask for it)');
    assert.ok(!/kgw_[A-Za-z0-9_-]{20,}/.test(html), 'GET must not reveal a token');
  }
  assert.ok(store.peekInvite(code));
});

test('POST with the Kiwoom keys reveals one combined key once; it works as the Bearer value; a second POST gets 410', async () => {
  const { store, app, redeem } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = store.createInvite(u.id);

  const r = await redeem(code);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
  assert.equal(r.headers.get('referrer-policy'), 'same-origin');
  const html = await r.text();
  const combined = /kgw_[A-Za-z0-9_-]{40,}\.APPKEY-1\.SECRET-1/.exec(html)?.[0];
  assert.ok(combined, 'shows token.appKey.secret as one value');
  assert.ok(html.includes('203.0.113.10'), 'setup steps mention the server IP');
  assert.ok(html.includes(`${ORIGIN}/api`));

  const me = await app.request('/api/me', { headers: { authorization: `Bearer ${combined}` } });
  assert.equal(me.status, 200);
  assert.equal((await redeem(code)).status, 410);
});

test('the invite form needs both Kiwoom keys without dots or spaces; a refused form does not use up the invite', async () => {
  const { store, app, redeem } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = store.createInvite(u.id);
  for (const keys of [{}, { appKey: 'APPKEY-1' }, { appKey: 'A.B', secretKey: 'S' }, { appKey: 'A', secretKey: 'S S' }] as Record<string, string>[]) {
    const r = await redeem(code, keys);
    assert.equal(r.status, 400, JSON.stringify(keys));
    const html = await r.text();
    assert.ok(html.includes('<form method="post"'), 'shows the form again');
    assert.ok(!/kgw_[A-Za-z0-9_-]{20,}/.test(html), 'no token on a refused form');
  }
  assert.ok(store.peekInvite(code), 'invite still usable');
  assert.equal((await app.request(`/invite/${code}`)).status, 200);
});

test('unknown invite code is 404', async () => {
  const { app } = setup();
  assert.equal((await app.request('/invite/nope')).status, 404);
  assert.equal((await app.request('/invite/nope', { method: 'POST', headers: { origin: ORIGIN, 'cf-connecting-ip': '198.51.100.7' } })).status, 404);
});

test('redeeming a new invite drops the user\'s cached Kiwoom token', async () => {
  const { store, fake, apiGet, redeem } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: ['info'] });
  const first = store.redeemInvite(store.createInvite(u.id))!;
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 0 } }, { body: { return_code: 0 } });
  await apiGet('/api/stocks/005930', first.token);

  // 첫 사용에서 K 가 묶였으니 새 초대에도 같은 키 (다른 키는 운영자의 키 묶음 해제가 먼저)
  const html = await (await redeem(store.createInvite(u.id), { appKey: 'K', secretKey: 'S' })).text();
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
  assert.match(text, /먼저 저장된 통합 키[^\n]*있으면 GET \/api\/me/);
});

test('the guide is written for AI agents with a secure store (Muse, Grok Bot): secrets only there, never invite links', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  assert.match(text, /Muse/);
  assert.match(text, /Grok Bot/);
  assert.ok(text.split('\n').filter((l) => l.includes('피클')).every((l) => /권장하지 않습니다/.test(l)), 'Pickle appears only as not recommended');
  assert.ok(text.includes('gw.test'), 'names the host the secrets belong to');
  assert.match(text, /보안 저장소/);
  assert.match(text, /\/invite\//, 'warns the AI away from invite links');
  assert.ok(!text.includes('203.0.113.10'), 'the public guide does not show the server IP');
});

test('the guide walks the user step by step, and leaves the broker\'s own steps to the pages the user opens', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  assert.doesNotMatch(text, /openapi\.kiwoom\.com|영웅문|간편인증|QR/, 'the broker\'s own login steps are not in the guide');
  assert.match(text, /받는 방법은 증권사마다 달라, 신청을 확인한 화면과 초대 화면에 단계별로 나옵니다/, 'says where those steps are');
  assert.match(text, /1단계[\s\S]*2~4단계[\s\S]*5단계[\s\S]*6단계[\s\S]*7단계/, 'numbered steps in order');
  assert.match(text, /### 1단계\. 사용 신청[^\n]*\n[\s\S]*\/apply[\s\S]*### 2~4단계/, 'step 1 is the application at /apply');
  assert.ok(text.includes(`${ORIGIN}/stock_openapi_gw.py`), 'points the agent at the ready-made client');
  assert.match(text, /직접 짜지/, 'tells the agent not to write its own API code');
  assert.ok(text.includes('STOCK_OPENAPI_GW_CREDENTIAL'));
});

test('the guide follows the invite flow: the invite page makes the combined key, nobody joins it by hand', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  assert.ok(!text.includes('접속 토큰 보기'), 'old button name gone');
  assert.match(text, /5단계[^\n]*\n[\s\S]*보안 저장소 입력 화면[\s\S]*6단계/, 'step 5: the agent opens the secure input first and waits');
  assert.match(text, /6단계[^\n]*\n[\s\S]*통합 키 만들기[\s\S]*그대로[\s\S]*열려 있는 입력 화면[\s\S]*7단계/,
    'step 6: the user makes the key on the invite page and pastes it as is into the waiting input');
  assert.match(text, /직접 이어 붙이게 하지/, 'the AI must not ask the user to join the values');
});

test('the first AI rule: try me first, and on a missing credential or 401 open the secure input for the combined key at once', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  const rules = text.split('## AI 가 지킬 것')[1].split('\n## ')[0];
  const first = rules.split('\n- ')[1];
  assert.match(first, /^먼저 할 일/, 'it is the first rule');
  assert.match(first, /GET \/api\/me/);
  assert.match(first, /401/);
  assert.match(first, /보안 저장소 입력 화면을 띄워 통합 키/);
  assert.match(first, /기다리지 마세요/);
  assert.match(first, /me 가 성공할 때까지[^\n]*stock[^\n]*balance/);
  const second = rules.split('\n- ')[2];
  assert.match(second, /^계좌번호를 항상/, 'the second rule: always show the account number');
  assert.match(second, /계좌번호: 알 수 없음/);
  assert.match(second, /추측/);
  assert.match(text, /"accounts"/, 'the reference describes the accounts field of me');
});

test('the guide makes the AI ask for the quantity when the user did not say it', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  const rules = text.split('## AI 가 지킬 것')[1].split('\n## ')[0];
  assert.match(rules, /수량[^\n]*말하지 않았으면[^\n]*반드시 물어/);
  assert.match(rules, /수량을 추측하거나[^\n]*정하지 마세요/);
  const usage = text.split('## 2. 사용')[1].split('\n## ')[0];
  assert.match(usage, /수량[^\n]*물어/, 'the order steps repeat it');
});

test('the guide never lets notFound right after an order read as "nothing filled", and tells the AI to refetch an old client', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  const usage = text.split('## 2. 사용')[1].split('\n## ')[0];
  assert.doesNotMatch(usage, /notFound[^\n]*체결된 것 없이 끝났다/, 'the lookup may lag; notFound is not proof');
  assert.match(usage, /"notFound"[^\n]*\n?[^\n]*(order-status|fills)[^\n]*다시 확인/, 'notFound means check again');
  assert.match(usage, /notFound[\s\S]{0,200}다시 주문하지 마세요/, 'never reorder on notFound');
  assert.match(usage, /알 수 없는 명령[^\n]*curl -fsSLO [^\n]*stock_openapi_gw\.py/, 'an unknown command means the client is old: fetch it again');
  assert.match(usage, /종료 코드:[^\n]*3 접속 실패[^\n]*--confirm[^\n]*다시 보내지/, 'exit 3 on a confirmed order is not a reason to resend');
});

test('the guide lists the new commands, explains the fill check, and documents the new endpoints', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  const usage = text.split('## 2. 사용')[1].split('\n## ')[0];
  for (const cmd of ['chart 005930', 'orderbook 005930', 'search ', 'profile 005930', 'index 001', 'cash', 'orders', 'fills',
    'order-status ', 'available 005930', 'cancel ', 'modify ', '--type', 'condition-search ']) {
    assert.ok(usage.includes(`stock_openapi_gw.py ${cmd}`) || (cmd === '--type' && usage.includes('--type')), `usage lists ${cmd}`);
  }
  assert.match(usage, /권한 balance, buy, sell 중 하나/, 'says which permission the order history needs');
  for (const s of ['filled', 'partial', 'open', 'unknown', 'notFound']) assert.match(usage, new RegExp(`"${s}"`), `explains fill.status ${s}`);
  assert.match(usage, /order-status[^\n]*(나중에|다시)/, 'order-status is how to confirm later');
  assert.match(usage, /cancel[\s\S]*미리보기[\s\S]*--confirm/, 'cancel follows preview, approval, --confirm');
  assert.match(usage, /10초/, 'mentions the duplicate guard');

  const reference = text.split('## 3. 결과 해석')[1];
  for (const p of ['/api/stocks/search', '/api/stocks/{종목코드}/chart', '/api/stocks/{종목코드}/orderbook', '/api/stocks/{종목코드}/profile',
    '/api/index/', '/api/cash', '/api/orders/open', '/api/orders/filled', '/api/orders/{주문번호}', '/api/orders/available',
    '/api/orders/cancel', '/api/orders/modify', 'limit-ioc', 'best-ioc', '"fill"', 'typeName', '409']) {
    assert.ok(reference.includes(p), `reference mentions ${p}`);
  }

  const rules = text.split('## AI 가 지킬 것')[1].split('\n## ')[0].split('\n- ');
  const afterOrder = rules.find((r) => r.startsWith('매수·매도를 --confirm 으로 보낸 뒤에는')) ?? '';
  assert.match(afterOrder, /fill\.status[\s\S]*order-status[\s\S]*cancel/, 'a rule: report fill.status, offer order-status or cancel');
});

test('the guide has the AI call this server 중계 서버, never relay', async () => {
  const { app } = setup();
  const text = await (await app.request('/')).text();
  const lines = text.split('\n').filter((l) => /relay|릴레이/i.test(l));
  assert.equal(lines.length, 1, 'relay appears only in the rule that forbids it');
  assert.match(lines[0], /중계 서버[^\n]*라고/);
});

test('the combined key page tells the person to paste it into the input the agent already has open', async () => {
  const { store, redeem } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const html = await (await redeem(store.createInvite(u.id))).text();
  assert.match(html, /열려 있는 통합 키 입력 화면/);
});

test('the guide and the invite page give the connector and its secret the same fixed name (Grok Bot: the env var name)', async () => {
  const { store, app, redeem } = setup();
  const guide = await (await app.request('/')).text();
  assert.match(guide, /커넥터 이름[^\n]*stock-openapi-gw/, 'guide fixes the connector name');
  assert.match(guide, /보안 저장소 항목 이름[^\n]*stock-openapi-gw/, 'guide fixes the stored secret name');
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const reveal = await (await redeem(store.createInvite(u.id))).text();
  assert.match(reveal, /stock-openapi-gw/, 'invite page uses the same name');
  assert.match(guide, /보안 저장소 항목 이름[^\n]*stock-openapi-gw[^\n]*STOCK_OPENAPI_GW_CREDENTIAL/, 'guide: where the store takes an env var name, STOCK_OPENAPI_GW_CREDENTIAL');
  assert.match(reveal, /Grok Bot 은 <code>STOCK_OPENAPI_GW_CREDENTIAL<\/code>/, 'invite page gives Grok Bot the env var name');
});

test('the 간편인증 QR screenshot is served and shown on the invite page, not in the guide', async () => {
  const { store, app } = setup();
  const r = await app.request('/img/kiwoom-simple-auth-qr.png');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  const png = new Uint8Array(await r.arrayBuffer());
  assert.deepEqual([...png.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'PNG bytes');
  assert.equal((await app.request('/img/../package.json')).status, 404);
  assert.equal((await app.request('/img/other.png')).status, 404);

  const guide = await (await app.request('/')).text();
  assert.ok(!guide.includes('/img/'), 'the guide does not link a broker screenshot');
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const prompt = await (await app.request(`/invite/${store.createInvite(u.id)}`)).text();
  assert.match(prompt, /<img [^>]*src="\/img\/kiwoom-simple-auth-qr\.png"/);
});

test('the 일반 모드 간편인증 screenshot is served and shown before the 간편 모드 one on the invite page', async () => {
  const { store, app } = setup();
  const r = await app.request('/img/kiwoom-simple-auth-qr-normal.jpg');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  const jpg = new Uint8Array(await r.arrayBuffer());
  assert.deepEqual([...jpg.slice(0, 3)], [0xff, 0xd8, 0xff], 'JPEG bytes');

  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const prompt = await (await app.request(`/invite/${store.createInvite(u.id)}`)).text();
  const pNormal = prompt.search(/<img [^>]*src="\/img\/kiwoom-simple-auth-qr-normal\.jpg"/);
  assert.ok(pNormal >= 0, 'invite page shows the 일반 모드 screenshot');
  assert.ok(pNormal < prompt.search(/<img [^>]*src="\/img\/kiwoom-simple-auth-qr\.png"/), 'invite page shows 일반 모드 first');
});

test('the Kiwoom invite page carries the preparation the guide no longer names: account and ID, mock trading application, saved conditions', async () => {
  const { store, app } = setup();
  const page = async (mode: 'mock' | 'real') => {
    const u = store.createUser({ name: mode, mode, permissions: [] });
    return (await app.request(`/invite/${store.createInvite(u.id)}`)).text();
  };
  const mock = await page('mock');
  assert.match(mock, /키움증권 계좌와 키움증권 홈페이지 ID 가 있어야 합니다/);
  assert.match(mock, /모의투자 이용안내[^<]*모의투자 신청을 먼저/);
  assert.match(mock, /조건검색을 쓰려면 PC 의 영웅문4 에서 조건식을 만들어 저장/);
  const real = await page('real');
  assert.match(real, /키움증권 계좌와 키움증권 홈페이지 ID 가 있어야 합니다/);
  assert.doesNotMatch(real, /모의투자 이용안내/, 'a real-mode user is not told to apply for mock trading');
});

test('invite pages tell the person to set up their AI agent (Muse, Grok Bot) themselves', async () => {
  const { store, app, redeem } = setup();
  const u = store.createUser({ name: 'a', mode: 'mock', permissions: [] });
  const code = store.createInvite(u.id);
  const prompt = await (await app.request(`/invite/${code}`)).text();
  const reveal = await (await redeem(code)).text();
  for (const html of [prompt, reveal]) {
    assert.match(html, /Muse/);
    assert.match(html, /Grok Bot/);
    assert.ok(!html.includes('피클'), 'no Pickle wording on the pages');
  }
  assert.match(reveal, /보안 저장소/);
  assert.match(reveal, /보안 입력 화면이 없는 에이전트에는 넣지 마세요/, 'not into an agent without a secure input');
  assert.match(reveal, /<a href="\/" target="_blank" rel="noopener">사용법<\/a>/, 'the guide opens in a new tab, the once-only key stays on screen');
  assert.match(reveal, /채팅/, 'says not to paste the values into the chat');
});
