import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, PERMISSIONS, type Permission } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { TossClient } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import { FEATURES, FEATURE_OPS, type Feature, type FeatureTable } from '../src/brokers/features.ts';
import type { Ops } from '../src/brokers/ops.ts';
import type { Broker, Brokers } from '../src/brokers/types.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly, tossConsent } from './helpers.ts';

const APP_KEY = 'APPKEY-1';

interface Req {
  path: string;
  /** the Ops name this request must be answered by */
  op: keyof Ops;
  body?: unknown;
}

interface Row {
  method: 'GET' | 'POST';
  /** the route pattern as Hono registers it */
  route: string;
  /** null: not gated by a feature (only /api/me) */
  feature: Feature | null;
  /** what the route checks after the feature gate (opOf runs first) and before it calls the operation: the permission, then the input. The request has to pass it */
  validates: string;
  /** POST rows only. order: an order-type request (sent only with confirm: true, through src/orders.ts); read: sends no order */
  kind?: 'order' | 'read';
  /** order rows only: the Kiwoom TRs (api-id) the preview without confirm sends, exactly. An allow-list: any other TR fails the preview test */
  previewTrs?: readonly string[];
  requests: Req[];
}

const ORDER = { code: '005930', qty: 1, type: 'market', confirm: true };
const AMEND = { orderNo: '0000123', code: '005930', confirm: true };
const RESERVATION_CANCEL = { seq: '1', registeredDate: '20261210', orderDate: '20261211', kind: '1', confirm: true };

/** One row per /api route. A route added to src/app.ts without a row here fails the first test. */
const TABLE: Row[] = [
  { method: 'GET', route: '/api/me', feature: null, validates: 'nothing', requests: [{ path: '/api/me', op: 'accountNumbers' }] },
  { method: 'GET', route: '/api/stocks/search', feature: 'search', validates: 'info; q', requests: [{ path: '/api/stocks/search?q=abc', op: 'searchStocks' }] },
  { method: 'GET', route: '/api/stocks/:code', feature: 'stock', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930', op: 'stockInfo' }] },
  { method: 'GET', route: '/api/stocks/:code/chart', feature: 'chart', validates: 'info; 6-digit code; period and unit against the chart table', requests: [{ path: '/api/stocks/005930/chart?period=day', op: 'stockChart' }] },
  { method: 'GET', route: '/api/stocks/:code/orderbook', feature: 'orderbook', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/orderbook', op: 'orderbook' }] },
  { method: 'GET', route: '/api/stocks/:code/profile', feature: 'profile', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/profile', op: 'stockProfile' }] },
  { method: 'GET', route: '/api/stocks/:code/investors', feature: 'investors', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/investors', op: 'stockInvestors' }] },
  { method: 'GET', route: '/api/stocks/:code/investors/total', feature: 'investors-total', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/investors/total', op: 'stockInvestorsTotal' }] },
  { method: 'GET', route: '/api/stocks/:code/strength', feature: 'strength', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/strength', op: 'strength' }] },
  { method: 'GET', route: '/api/stocks/:code/after-hours', feature: 'after-hours', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/after-hours', op: 'afterHours' }] },
  { method: 'GET', route: '/api/stocks/:code/short', feature: 'short', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/short', op: 'shortSelling' }] },
  { method: 'GET', route: '/api/stocks/:code/credit', feature: 'credit', validates: 'info; 6-digit code', requests: [{ path: '/api/stocks/005930/credit', op: 'credit' }] },
  { method: 'GET', route: '/api/market/investors', feature: 'market-investors', validates: 'info', requests: [{ path: '/api/market/investors', op: 'marketInvestors' }] },
  { method: 'GET', route: '/api/rankings/:kind', feature: 'rank', validates: 'info; kind against the rank table', requests: [{ path: '/api/rankings/volume', op: 'rankings' }] },
  { method: 'GET', route: '/api/themes', feature: 'themes', validates: 'info', requests: [{ path: '/api/themes', op: 'themes' }] },
  { method: 'GET', route: '/api/themes/:code', feature: 'themes', validates: 'info', requests: [{ path: '/api/themes/100', op: 'theme' }] },
  { method: 'GET', route: '/api/sectors', feature: 'sectors', validates: 'info', requests: [{ path: '/api/sectors', op: 'sectors' }] },
  { method: 'GET', route: '/api/sectors/investors', feature: 'sector-investors', validates: 'info', requests: [{ path: '/api/sectors/investors', op: 'sectorInvestors' }] },
  { method: 'GET', route: '/api/sectors/:code/stocks', feature: 'sectors', validates: 'info', requests: [{ path: '/api/sectors/001/stocks', op: 'sectorStocks' }] },
  { method: 'GET', route: '/api/etf/:code', feature: 'etf', validates: 'info; 6-digit code', requests: [{ path: '/api/etf/069500', op: 'etf' }] },
  { method: 'GET', route: '/api/etfs', feature: 'etf', validates: 'info', requests: [{ path: '/api/etfs', op: 'etfList' }] },
  { method: 'GET', route: '/api/news', feature: 'news', validates: 'info', requests: [{ path: '/api/news', op: 'news' }] },
  { method: 'GET', route: '/api/news/:id', feature: 'news', validates: 'info', requests: [{ path: '/api/news/123', op: 'newsDetail' }] },
  { method: 'GET', route: '/api/index/:code', feature: 'index', validates: 'info; code against the index table', requests: [{ path: '/api/index/001', op: 'indexInfo' }] },
  { method: 'GET', route: '/api/index/:code/chart', feature: 'index-chart', validates: 'info; code against the index table; period and unit against the index-chart table', requests: [{ path: '/api/index/001/chart?period=day', op: 'indexChart' }] },
  { method: 'GET', route: '/api/balance', feature: 'balance', validates: 'balance', requests: [{ path: '/api/balance', op: 'balance' }] },
  { method: 'GET', route: '/api/cash', feature: 'cash', validates: 'balance', requests: [{ path: '/api/cash', op: 'cash' }] },
  { method: 'GET', route: '/api/history', feature: 'history', validates: 'balance', requests: [{ path: '/api/history', op: 'history' }] },
  { method: 'GET', route: '/api/pnl', feature: 'pnl', validates: 'balance; optional code', requests: [{ path: '/api/pnl', op: 'realizedPnl' }] },
  { method: 'GET', route: '/api/pnl/today', feature: 'pnl', validates: 'balance; 6-digit code', requests: [{ path: '/api/pnl/today?code=005930', op: 'todayPnl' }] },
  { method: 'GET', route: '/api/journal', feature: 'journal', validates: 'balance', requests: [{ path: '/api/journal', op: 'journal' }] },
  { method: 'GET', route: '/api/orders/open', feature: 'orders', validates: 'balance, buy or sell', requests: [{ path: '/api/orders/open', op: 'openOrders' }] },
  {
    method: 'GET', route: '/api/orders/filled', feature: 'orders', validates: 'balance, buy or sell; optional date (today or none: filledOrders, a past date: fillsOn)',
    requests: [{ path: '/api/orders/filled', op: 'filledOrders' }, { path: '/api/orders/filled?date=20200101', op: 'fillsOn' }],
  },
  { method: 'GET', route: '/api/orders/available', feature: 'available', validates: 'code, side, price are parsed first; then the side permission', requests: [{ path: '/api/orders/available?code=005930&side=buy&price=1000', op: 'available' }] },
  { method: 'POST', route: '/api/orders/buy', feature: 'order', validates: 'buy; body parsed (code, qty, type)', kind: 'order', previewTrs: [], requests: [{ path: '/api/orders/buy', op: 'beginOrder', body: ORDER }] },
  { method: 'POST', route: '/api/orders/sell', feature: 'order', validates: 'sell; body parsed (code, qty, type)', kind: 'order', previewTrs: [], requests: [{ path: '/api/orders/sell', op: 'beginOrder', body: ORDER }] },
  { method: 'POST', route: '/api/orders/cancel', feature: 'amend', validates: 'buy or sell; the broker reads the body in the operation', kind: 'order', previewTrs: [], requests: [{ path: '/api/orders/cancel', op: 'amendOrder', body: AMEND }] },
  { method: 'POST', route: '/api/orders/modify', feature: 'amend', validates: 'buy or sell; the broker reads the body in the operation', kind: 'order', previewTrs: [], requests: [{ path: '/api/orders/modify', op: 'amendOrder', body: { ...AMEND, price: 1000 } }] },
  { method: 'GET', route: '/api/reservations', feature: 'reservations', validates: 'balance, buy or sell; optional dates', requests: [{ path: '/api/reservations', op: 'reservations' }] },
  { method: 'POST', route: '/api/reservations/buy', feature: 'reservations', validates: 'buy; the broker reads the body in the operation', kind: 'order', previewTrs: [], requests: [{ path: '/api/reservations/buy', op: 'placeReservation', body: ORDER }] },
  { method: 'POST', route: '/api/reservations/sell', feature: 'reservations', validates: 'sell; the broker reads the body in the operation', kind: 'order', previewTrs: [], requests: [{ path: '/api/reservations/sell', op: 'placeReservation', body: ORDER }] },
  { method: 'POST', route: '/api/reservations/cancel', feature: 'reservations', validates: 'buy or sell; the broker reads the body in the operation', kind: 'order', previewTrs: ['kt03318'], requests: [{ path: '/api/reservations/cancel', op: 'cancelReservation', body: RESERVATION_CANCEL }] },
  { method: 'GET', route: '/api/orders/:orderNo', feature: 'orders', validates: 'balance, buy or sell', requests: [{ path: '/api/orders/0000123?code=005930', op: 'orderStatus' }] },
  { method: 'GET', route: '/api/conditions', feature: 'conditions', validates: 'condition', requests: [{ path: '/api/conditions', op: 'conditionList' }] },
  { method: 'POST', route: '/api/conditions/:seq/search', feature: 'conditions', validates: 'condition', kind: 'read', requests: [{ path: '/api/conditions/1/search', op: 'conditionSearch', body: {} }] },
  { method: 'GET', route: '/api/probe/realtime', feature: 'probe', validates: 'info', requests: [{ path: '/api/probe/realtime', op: 'realtimeProbe' }] },
];

const GATED = TABLE.filter((row) => row.feature !== null);

/** A user with every permission (or the given ones) whose key is already bound, so no request reaches Kiwoom before the one under test. */
function setup(change: (kiwoom: Broker<any>) => Broker<any>, permissions: Permission[] = [...PERMISSIONS]) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const kiwoom = kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), fillCheckWaitsMs: [0], slowTrGapMs: 0, probeWaitMs: 1 });
  const brokers: Brokers = { kiwoom: change(kiwoom.kiwoom!) };
  const app = createApp({
    store, brokers, orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: 'a', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent(), keyPin: keyFingerprint(APP_KEY) });
  const headers = { authorization: `Bearer ${token}.${APP_KEY}.SECRET-1`, 'content-type': 'application/json' };
  const send = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    app.request(path, method === 'GET' ? { headers } : { method, headers, body: JSON.stringify(body) });
  return { app, fake, send, orderLog };
}

const allOff = Object.fromEntries(Object.keys(FEATURES).map((f) => [f, false])) as FeatureTable;

test('every /api route has a row in the gating table', () => {
  const { app } = setup((k) => k);
  // the two `use('*')` entries (notice, authentication) are middleware, not routes
  const registered = new Set(
    app.routes
      .filter((r) => (r.path === '/api' || r.path.startsWith('/api/')) && !(r.method === 'ALL' && r.path === '/api/*'))
      .map((r) => `${r.method} ${r.path}`),
  );
  const rows = new Set(TABLE.map((row) => `${row.method} ${row.route}`));
  assert.equal(rows.size, TABLE.length, 'two rows for the same route');
  assert.deepEqual([...registered].filter((r) => !rows.has(r)), [], 'registered in src/app.ts but has no row in the gating table: gate it with opOf and add a row');
  assert.deepEqual([...rows].filter((r) => !registered.has(r)), [], 'a row in the gating table for a route that is not registered');
});

test('only GET /api/me is ungated, and no extra middleware can hide from the route list', () => {
  // a feature: null row lets a route through the gating tests without a gate
  assert.deepEqual(TABLE.filter((row) => row.feature === null).map((row) => `${row.method} ${row.route}`), ['GET /api/me']);
  const { app } = setup((k) => k);
  // the first test skips `ALL /api/*`: exactly the notice and authentication `use('*')`. A third (or an `all('*')`) could answer a path that has no row
  assert.equal(app.routes.filter((r) => r.method === 'ALL' && r.path === '/api/*').length, 2, 'a new use(\'*\') or all(\'*\') under /api');
  // a root-level wildcard is not under /api, so the first test never sees it, but it runs for /api requests too
  assert.deepEqual(app.routes.filter((r) => r.path === '/*' || r.path === '*').map((r) => `${r.method} ${r.path}`), [], 'a root-level wildcard route or use');
});

test('with every feature off, every /api route except /me answers 501 NOT_SUPPORTED without a broker call', async () => {
  const { send, fake, orderLog } = setup((k) => ({ ...k, features: allOff }));
  for (const row of GATED) {
    for (const { path, body } of row.requests) {
      const r = await send(row.method, path, body);
      const json: any = await r.json();
      assert.equal(r.status, 501, `${row.method} ${path} -> ${r.status} ${JSON.stringify(json)}`);
      const { error, ...rest } = json;
      assert.equal(typeof error, 'string', path);
      assert.deepEqual(rest, { code: 'NOT_SUPPORTED', broker: 'kiwoom', feature: row.feature }, path);
      assert.ok(Object.hasOwn(FEATURES, json.feature), path);
    }
  }
  assert.equal(fake.calls.length, 0, 'no Kiwoom request of any kind');
  assert.equal(orderLog.recent(10).length, 0);
});

test('with no operations at all, every /api route except /me answers 501 and /me answers accounts null', async () => {
  const { send, fake, orderLog } = setup((k) => ({ ...k, ops: {} }));
  for (const row of GATED) {
    for (const { path, body } of row.requests) {
      const r = await send(row.method, path, body);
      const json: any = await r.json();
      assert.equal(r.status, 501, `${row.method} ${path} -> ${r.status} ${JSON.stringify(json)}`);
      assert.equal(json.code, 'NOT_SUPPORTED', path);
      assert.equal(json.feature, row.feature, path);
    }
  }
  const me = await send('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(((await me.json()) as any).accounts, null);
  assert.equal(fake.calls.length, 0, 'no Kiwoom request of any kind');
  assert.equal(orderLog.recent(10).length, 0);
});

test('the feature each route reports owns the operation the route calls', async () => {
  for (const row of GATED) {
    const feature = row.feature!;
    assert.ok(FEATURE_OPS[feature].length > 0, `${feature} owns no operation`);
    for (const { path, body, op } of row.requests) {
      assert.ok(FEATURE_OPS[feature].includes(op), `${row.method} ${row.route}: ${op} is not an operation of ${feature}`);
      // every feature on, only this route's operation missing: the route names its own feature
      const { send, fake } = setup((k) => {
        const ops: Partial<Ops<any>> = { ...k.ops };
        delete ops[op];
        return { ...k, ops };
      });
      const r = await send(row.method, path, body);
      const json: any = await r.json();
      assert.equal(r.status, 501, `${row.method} ${path} without ${op} -> ${r.status} ${JSON.stringify(json)}`);
      assert.equal(json.feature, feature, path);
      assert.equal(fake.calls.length, 0, path);
    }
  }
});

test('every POST route is marked order or read, and only the condition search is read', () => {
  const { app } = setup((k) => k);
  const posts = app.routes.filter((r) => r.method === 'POST' && r.path.startsWith('/api/')).map((r) => r.path).sort();
  const marked = TABLE.filter((row) => row.kind !== undefined).map((row) => row.route).sort();
  assert.deepEqual(posts, marked, 'a POST route without order or read');
  assert.deepEqual(TABLE.filter((row) => row.kind !== undefined && row.method !== 'POST').map((row) => row.route), [], 'only POST rows are marked');
  assert.deepEqual(TABLE.filter((row) => row.kind === 'read').map((row) => row.route), ['/api/conditions/:seq/search']);
});

/** Kiwoom order TRs: buy, sell, modify, cancel, reservation buy, reservation sell, reservation cancel */
const ORDER_TRS = ['kt10000', 'kt10001', 'kt10002', 'kt10003', 'kt03311', 'kt03312', 'kt03313'];

test('every order-type route answers a preview without confirm: nothing is sent or logged', async () => {
  const { send, fake, orderLog } = setup((k) => k);
  const orders = TABLE.filter((row) => row.kind === 'order');
  assert.equal(orders.length, 7);
  // the allow-lists themselves never let an order TR through
  for (const row of orders) {
    assert.ok(row.previewTrs, `${row.route} has a preview allow-list`);
    assert.deepEqual(row.previewTrs.filter((tr) => ORDER_TRS.includes(tr)), [], `${row.route} allows an order TR in its preview`);
  }
  assert.deepEqual(TABLE.filter((row) => row.previewTrs !== undefined && row.kind !== 'order').map((row) => row.route), [], 'only order rows carry a preview allow-list');
  for (const row of orders) {
    for (const { path, body } of row.requests) {
      const { confirm: _confirm, ...unconfirmed } = body as Record<string, unknown>;
      const before = fake.apiCalls().length;
      const r = await send('POST', path, unconfirmed);
      const json: any = await r.json();
      assert.equal(r.status, 200, `${path} -> ${r.status} ${JSON.stringify(json)}`);
      assert.equal(json.preview, true, path);
      const trs = fake.apiCalls().slice(before).map((c) => c.headers['api-id']);
      assert.deepEqual(trs.filter((tr) => !row.previewTrs!.includes(tr!)), [], `${path} sent a TR outside its preview allow-list`);
      assert.deepEqual([...new Set(trs)], row.previewTrs, `${path}: the preview sends exactly the TRs of its allow-list`);
    }
  }
  // the reservation-cancel preview looks the reservation up (kt03318): the TR ids above are read from the request the fake received
  assert.ok(fake.apiCalls().some((c) => c.headers['api-id'] === 'kt03318'));
  assert.equal(orderLog.recent(10).length, 0);
});

// ── the feature check runs before the permission check ────────────────
// A feature the user's broker lacks answers 501 whatever the user's permissions; a feature it has still needs the permission (403)

const TOSS_PARTS = [Buffer.from('made-up-client', 'utf8').toString('base64url'), Buffer.from('made-up-secret', 'utf8').toString('base64url')];

/** A Toss user with these permissions whose key is already bound. The fake Toss fetch records every request and answers none */
function tossSetup(permissions: Permission[]) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-gate-toss-'));
  const store = new Store(join(dir, 'users.json'));
  const sent: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    sent.push(input instanceof Request ? input.url : String(input));
    return new Response(null, { status: 418 });
  };
  const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch }) });
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: { toss }, orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: 't', mode: 'real', permissions, broker: 'toss' });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: tossConsent(), keyPin: toss.fingerprint(toss.parseCreds(TOSS_PARTS)) });
  const headers = { authorization: `Bearer ${[token, ...TOSS_PARTS].join('.')}`, 'content-type': 'application/json' };
  const send = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    app.request(path, method === 'GET' ? { headers } : { method, headers, body: JSON.stringify(body) });
  return { toss, send, sent, orderLog };
}

interface Case {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  feature: Feature;
  /** every Toss permission except what the route checks */
  permissions: Permission[];
  /** the 403 the route answers without the permission */
  denied: string;
}

const NO_CONDITION = "이 계정에는 'condition' 권한이 없습니다.";
const NO_INFO = "이 계정에는 'info' 권한이 없습니다.";
const NO_BALANCE = "이 계정에는 'balance' 권한이 없습니다.";
const NO_BUY = "이 계정에는 'buy' 권한이 없습니다.";
const NO_ORDER_VIEW = "이 계정에는 'balance', 'buy', 'sell' 권한 중 하나가 필요합니다.";
const NO_BUY_OR_SELL = "이 계정에는 'buy', 'sell' 권한 중 하나가 필요합니다.";

/** Routes whose feature Toss lacks: the conditions, and some of each permission group */
const TOSS_LACKS: Case[] = [
  { method: 'GET', path: '/api/conditions', feature: 'conditions', permissions: ['info', 'balance', 'buy', 'sell'], denied: NO_CONDITION },
  { method: 'POST', path: '/api/conditions/1/search', body: {}, feature: 'conditions', permissions: ['info', 'balance', 'buy', 'sell'], denied: NO_CONDITION },
  { method: 'GET', path: '/api/stocks/005930/investors', feature: 'investors', permissions: ['balance', 'buy', 'sell'], denied: NO_INFO },
  { method: 'GET', path: '/api/cash', feature: 'cash', permissions: ['info', 'buy', 'sell'], denied: NO_BALANCE },
  { method: 'GET', path: '/api/reservations', feature: 'reservations', permissions: ['info'], denied: NO_ORDER_VIEW },
  { method: 'POST', path: '/api/reservations/buy', body: ORDER, feature: 'reservations', permissions: ['info', 'balance', 'sell'], denied: NO_BUY },
  { method: 'POST', path: '/api/reservations/cancel', body: RESERVATION_CANCEL, feature: 'reservations', permissions: ['info', 'balance'], denied: NO_BUY_OR_SELL },
];

/** Routes whose feature Toss has: one of each permission group */
const TOSS_HAS: Case[] = [
  { method: 'GET', path: '/api/stocks/005930', feature: 'stock', permissions: ['balance', 'buy', 'sell'], denied: NO_INFO },
  { method: 'GET', path: '/api/balance', feature: 'balance', permissions: ['info', 'buy', 'sell'], denied: NO_BALANCE },
  { method: 'GET', path: '/api/orders/open', feature: 'orders', permissions: ['info'], denied: NO_ORDER_VIEW },
  { method: 'POST', path: '/api/orders/buy', body: ORDER, feature: 'order', permissions: ['info', 'balance', 'sell'], denied: NO_BUY },
];

test('with every feature off and no permissions, every /api route except /me answers 501, not 403', async () => {
  const { send, fake, orderLog } = setup((k) => ({ ...k, features: allOff }), []);
  for (const row of GATED) {
    for (const { path, body } of row.requests) {
      const r = await send(row.method, path, body);
      const json: any = await r.json();
      assert.equal(r.status, 501, `${row.method} ${path} -> ${r.status} ${JSON.stringify(json)}`);
      assert.equal(json.code, 'NOT_SUPPORTED', path);
      assert.equal(json.feature, row.feature, path);
    }
  }
  assert.equal(fake.calls.length, 0, 'no Kiwoom request of any kind');
  assert.equal(orderLog.recent(10).length, 0);
});

test('a Toss user without the permission gets 501 NOT_SUPPORTED, not 403, on a route whose feature Toss lacks, and nothing is sent to Toss', async () => {
  for (const c of TOSS_LACKS) {
    const { toss, send, sent, orderLog } = tossSetup(c.permissions);
    assert.equal(toss.features[c.feature], false, c.feature);
    const r = await send(c.method, c.path, c.body);
    const json: any = await r.json();
    assert.equal(r.status, 501, `${c.method} ${c.path} -> ${r.status} ${JSON.stringify(json)}`);
    const { error, ...rest } = json;
    assert.equal(typeof error, 'string', c.path);
    assert.deepEqual(rest, { code: 'NOT_SUPPORTED', broker: 'toss', feature: c.feature }, c.path);
    assert.deepEqual(sent, [], c.path);
    assert.equal(orderLog.recent(10).length, 0, c.path);
  }
});

test('a Toss user with no permissions gets 501 on every route whose feature Toss lacks and the permission 403 on every other, with nothing sent', async () => {
  const { toss, send, sent } = tossSetup([]);
  const lacking: string[] = [];
  for (const row of GATED) {
    for (const { path, body } of row.requests) {
      const r = await send(row.method, path, body);
      const json: any = await r.json();
      if (toss.features[row.feature!] === false) {
        lacking.push(`${row.method} ${path}`);
        assert.equal(r.status, 501, `${row.method} ${path} -> ${r.status} ${JSON.stringify(json)}`);
        assert.equal(json.feature, row.feature, path);
      } else {
        assert.equal(r.status, 403, `${row.method} ${path} -> ${r.status} ${JSON.stringify(json)}`);
        assert.match(json.error, /^이 계정에는 '.+' 권한(이 없습니다| 중 하나가 필요합니다)\.$/, path);
      }
    }
  }
  // the named routes above are among them
  for (const c of TOSS_LACKS) assert.ok(lacking.includes(`${c.method} ${c.path}`), c.path);
  assert.deepEqual(sent, []);
});

test('a Toss user without the permission still gets the 403 on a route whose feature Toss has, and nothing is sent to Toss', async () => {
  for (const c of TOSS_HAS) {
    const { toss, send, sent } = tossSetup(c.permissions);
    assert.notEqual(toss.features[c.feature], false, c.feature);
    const r = await send(c.method, c.path, c.body);
    assert.equal(r.status, 403, c.path);
    assert.deepEqual(await r.json(), { error: c.denied }, c.path);
    assert.deepEqual(sent, [], c.path);
  }
});

test('a Kiwoom user without the permission still gets the same 403 on the routes Toss lacks, and nothing is sent to Kiwoom', async () => {
  for (const c of TOSS_LACKS) {
    const { send, fake } = setup((k) => k, c.permissions);
    const r = await send(c.method, c.path, c.body);
    assert.equal(r.status, 403, c.path);
    assert.deepEqual(await r.json(), { error: c.denied }, c.path);
    assert.equal(fake.calls.length, 0, c.path);
  }
});
