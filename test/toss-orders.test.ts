/**
 * 토스 주문 (src/brokers/toss/orders.ts): 매수·매도·정정·취소와 체결 확인. 모두 createApp → src/orders.ts → 진짜 TossClient → 가짜 fetch.
 * 토스에는 모의투자가 없어 이 코드가 보내는 주문은 모두 실제 주문이다: 한 번만 보내고, 모르면 "알 수 없음" 이다.
 * 가짜 fetch 의 답은 토스 명세(test/fixtures/toss-spec.json)의 예시로 만든다. 키·토큰은 지어낸 값이다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { TOSS_GAPS_MS, TossClient, type TossGroup } from '../src/brokers/toss/client.ts';
import { tossBroker, type TossBrokerDeps, type TossCreds } from '../src/brokers/toss/index.ts';
import type { User } from '../src/store.ts';
import { InputError, type OrderInput } from '../src/input.ts';
import { Store } from '../src/store.ts';
import { tossConsent } from './helpers.ts';
import { resolveRef, tossSpec } from './toss-spec-helper.ts';

const REST = 'https://toss.test';
const NO_GAPS = Object.fromEntries(Object.keys(TOSS_GAPS_MS).map((g) => [g, 0])) as Record<TossGroup, number>;
const CREDS: TossCreds = { clientId: 'made-up-client', clientSecret: 'made-up-secret', accountSeq: null };
const ONE_ACCOUNT = [{ accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' }];
const ORDERS = '/api/v1/orders';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOT_SENT = '토스에 주문을 보내지 않았습니다';
const UNKNOWN_ORDER = '토스 응답을 받지 못해 주문 접수 여부를 알 수 없습니다. 잔고나 주문 내역을 먼저 확인하고, 다시 주문할지 사용자에게 물어보세요.';
const UNKNOWN_AMEND = '토스 응답을 받지 못해 취소·정정이 접수됐는지 알 수 없습니다. 다시 보내지 말고, order-status 나 orders 로 원래 주문 상태를 먼저 확인한 뒤 사용자에게 물어보세요.';
const REAL = '토스에는 모의투자가 없어 모든 주문이 실제 주문입니다.';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const deref = (o: any): any => (o && typeof o.$ref === 'string' ? deref(resolveRef(o.$ref)) : o);

/** 명세의 응답 예시 본문 (이름이 없으면 example 하나) */
function example(method: 'get' | 'post', path: string, status: string, name?: string): any {
  const content = deref(tossSpec.doc.paths[path][method].responses[status]).content['application/json'];
  return structuredClone(name ? content.examples[name].value : content.example);
}

/** 명세의 주문 접수 답: orderId, clientOrderId */
const CREATED = example('post', ORDERS, '200');
const CREATED_ID: string = CREATED.result.orderId;
/** 명세의 정정·취소 답: 새 orderId */
const MODIFIED_ID: string = example('post', `${ORDERS}/{orderId}/modify`, '200').result.orderId;
const CANCELED_ID: string = example('post', `${ORDERS}/{orderId}/cancel`, '200').result.orderId;

/** 토스 주문 하나 (국내 지정가 매수 10주 대기). over 로 칸을 바꾸고, execution 은 따로 바꾼다 */
function order(over: Record<string, unknown> = {}, execution: Record<string, unknown> = {}) {
  return {
    orderId: CREATED_ID, symbol: '005930', side: 'BUY', orderType: 'LIMIT', timeInForce: 'DAY', status: 'PENDING',
    price: '70000', quantity: '10', orderAmount: null, currency: 'KRW', orderedAt: '2026-03-28T09:30:00+09:00', canceledAt: null,
    ...over,
    execution: {
      filledQuantity: '0', averageFilledPrice: null, filledAmount: null, commission: null, tax: null, filledAt: null, settlementDate: null,
      ...execution,
    },
  };
}

const filled = (id = CREATED_ID) => ({ body: { result: order({ orderId: id, status: 'FILLED' }, { filledQuantity: '10', averageFilledPrice: '70000' }) } });
const pending = (id = CREATED_ID) => ({ body: { result: order({ orderId: id }) } });
const page = (orders: unknown[]) => ({ body: { result: { orders, nextCursor: null, hasNext: false } } });

/** status/body 로 만든 답, raw 는 본문 글자 그대로, hang 은 끊길 때까지 답하지 않음 */
type Reply = { status?: number; body?: unknown; raw?: string; delayMs?: number } | 'hang' | Error;

interface Sent {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  raw: string;
}

/**
 * 가짜 토스. 줄 세운 답이 없으면 토큰은 tok-<번호>, 계좌 목록은 accounts, 그 밖에는 418.
 * 줄 이름: "POST /api/v1/orders", "GET /api/v1/orders/<id>", 주문 목록은 "GET /api/v1/orders?status=OPEN"
 */
class FakeToss {
  sent: Sent[] = [];
  accounts: unknown[] = ONE_ACCOUNT;
  issued = 0;
  private readonly queues = new Map<string, Reply[]>();

  reply(key: string, ...replies: Reply[]): void {
    this.queues.set(key, [...(this.queues.get(key) ?? []), ...replies]);
  }

  /** 주문을 보내는 POST 들 (path 를 주면 그 경로만) */
  posts(path?: string): Sent[] {
    return this.sent.filter((s) => s.method === 'POST' && s.path !== '/oauth2/token' && (path === undefined || s.path === path));
  }

  gets(path: string): Sent[] {
    return this.sent.filter((s) => s.method === 'GET' && s.path === path);
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const s: Sent = {
      method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(new Headers(init?.headers).entries()), raw: init?.body ? String(init.body) : '',
    };
    this.sent.push(s);
    const status = url.searchParams.get('status');
    const keyed = status === null ? undefined : this.queues.get(`${method} ${url.pathname}?status=${status}`);
    const r = (keyed && keyed.length > 0 ? keyed : this.queues.get(`${method} ${url.pathname}`))?.shift();
    if (r === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
      });
    }
    if (r instanceof Error) throw r;
    if (r) {
      if (r.delayMs) await sleep(r.delayMs);
      return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/oauth2/token') {
      this.issued += 1;
      return Response.json({ access_token: `tok-${this.issued}`, token_type: 'Bearer', expires_in: 86_400 });
    }
    if (url.pathname === '/api/v1/accounts') return Response.json({ result: this.accounts });
    return Response.json({ error: { requestId: 'r', code: 'no-reply', message: `준비된 답 없음 ${method} ${url.pathname}` } }, { status: 418 });
  };
}

interface Options {
  timeoutMs?: number;
  orderWaitMs?: number;
  fillCheckWaitsMs?: number[];
  fillWaitTiming?: TossBrokerDeps['fillWaitTiming'];
}

/** 토스 사용자(매수·매도 권한, 키 묶임·고지 동의 끝)와 앱. 키를 이미 묶어 두어 첫 토큰은 주문 요청이 받는다 */
function setup(opts: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-toss-orders-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeToss();
  const client = new TossClient({ rest: REST, fetch: fake.fetch, gapsMs: NO_GAPS, timeoutMs: opts.timeoutMs, orderWaitMs: opts.orderWaitMs });
  const toss = tossBroker({ client, fillCheckWaitsMs: opts.fillCheckWaitsMs ?? [0], fillWaitTiming: opts.fillWaitTiming });
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: { toss }, orderLog, admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '토스사용자', mode: 'real', permissions: ['buy', 'sell'], broker: 'toss' });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: tossConsent(), keyPin: toss.fingerprint(CREDS) });
  const b64 = (v: string) => Buffer.from(v, 'utf8').toString('base64url');
  const authorization = `Bearer ${[token, b64(CREDS.clientId), b64(CREDS.clientSecret)].join('.')}`;
  const post = async (path: string, body: unknown) => {
    const r = await app.request(path, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  /** 기록 줄, 오래된 것부터 */
  const lines = () => orderLog.recent(100).reverse();
  return { fake, post, lines, toss, client };
}

const BUY = { code: '005930', qty: 10, type: 'market', confirm: true };

// ── 보내는 본문 ─────────────────────────────────────────

test('a confirmed buy or sell posts one order body built from the request, market and limit, with a fresh UUID clientOrderId and the account header', async () => {
  const s = setup();
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ['buy', { code: '005930', qty: 10, type: 'market' }, { symbol: '005930', side: 'BUY', orderType: 'MARKET', quantity: '10' }],
    ['buy', { code: '005930', qty: 3, type: 'limit', price: 70000 }, { symbol: '005930', side: 'BUY', orderType: 'LIMIT', quantity: '3', price: '70000' }],
    ['sell', { code: '000660', qty: 2, type: 'market' }, { symbol: '000660', side: 'SELL', orderType: 'MARKET', quantity: '2' }],
    ['sell', { code: '000660', qty: 1, type: 'limit', price: 181000 }, { symbol: '000660', side: 'SELL', orderType: 'LIMIT', quantity: '1', price: '181000' }],
  ];
  for (const [side, body, want] of cases) {
    s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
    const r = await s.post(`/api/orders/${side}`, { ...body, confirm: true });
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(r.body.outcome, 'accepted');
    const sent = s.fake.posts().at(-1)!;
    const { clientOrderId, ...rest } = JSON.parse(sent.raw);
    assert.deepEqual(rest, want, JSON.stringify(body));
    assert.match(clientOrderId, UUID);
    assert.equal(clientOrderId.length, 36, 'Toss takes at most 36 characters');
    assert.equal(sent.path, ORDERS);
    assert.deepEqual([sent.headers['x-tossinvest-account'], sent.headers['content-type'], sent.headers.authorization], ['1', 'application/json', 'Bearer tok-1']);
  }
  assert.equal(s.fake.posts().length, 4);
  assert.equal(new Set(s.fake.posts().map((p) => JSON.parse(p.raw).clientOrderId)).size, 4, 'every confirmed request has its own clientOrderId');
  assert.ok(s.lines().every((e) => e.broker === 'toss' && e.outcome === 'accepted' && e.orderNo === CREATED_ID));
});

test('the same order confirmed twice (after the 10-second block) gets two clientOrderIds; the one token-retry repeat keeps the same body and clientOrderId', async () => {
  const s = setup();
  s.fake.reply(`POST ${ORDERS}`, { status: 401, body: example('post', ORDERS, '401', 'tokenRevoked') }, { body: CREATED });
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
  const r = await s.post('/api/orders/buy', BUY);
  assert.equal(r.status, 200);
  const [first, repeat] = s.fake.posts();
  assert.equal(s.fake.posts().length, 2, 'one repeat after the token-retry 401');
  assert.equal(repeat.raw, first.raw, 'the repeat carries the identical body');
  assert.deepEqual([first.headers.authorization, repeat.headers.authorization], ['Bearer tok-1', 'Bearer tok-2']);
  assert.deepEqual(s.lines().map((e) => [e.outcome, e.orderNo]), [['accepted', CREATED_ID]], 'one log line');

  // 같은 내용의 다른 확인 요청 (10초 막기를 넘긴 뒤 라고 보고, 다른 앱에서): 새 clientOrderId
  const t = setup();
  t.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  t.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
  await t.post('/api/orders/buy', BUY);
  assert.notEqual(JSON.parse(t.fake.posts()[0].raw).clientOrderId, JSON.parse(first.raw).clientOrderId);
});

test('confirmHighValueOrder is sent only when the request has confirmHighValue: true', async () => {
  const s = setup();
  for (const [extra, qty] of [[{}, 1], [{ confirmHighValue: false }, 2], [{ confirmHighValue: true }, 3]] as const) {
    s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
    assert.equal((await s.post('/api/orders/buy', { ...BUY, qty, ...extra })).status, 200);
  }
  assert.deepEqual(s.fake.posts().map((p) => JSON.parse(p.raw).confirmHighValueOrder), [undefined, undefined, true]);
  assert.ok(!('confirmHighValueOrder' in JSON.parse(s.fake.posts()[0].raw)));
});

test('Toss asking for the high-value confirmation is a refusal that tells the agent to confirm with the user and send again with --confirm-high-value', async () => {
  const s = setup();
  s.fake.reply(`POST ${ORDERS}`, { status: 400, body: example('post', ORDERS, '400', 'confirmHighValueRequired') });
  const r = await s.post('/api/orders/buy', { code: '005930', qty: 1500, type: 'limit', price: 70000, confirm: true });
  assert.equal(r.status, 422);
  assert.equal(r.body.outcome, 'rejected');
  assert.ok(r.body.error.includes('1억원'), r.body.error);
  assert.ok(r.body.error.includes('사용자에게'), r.body.error);
  assert.ok(r.body.error.includes('--confirm-high-value'), r.body.error);
  assert.ok(r.body.error.includes('"confirmHighValue": true'), r.body.error);
  assert.equal(s.fake.posts().length, 1);
  assert.deepEqual(s.lines().map((e) => [e.outcome, e.message]), [['rejected', r.body.error]]);
});

// ── 미리보기 ─────────────────────────────────────────

test('without confirm nothing is posted for buy, sell, cancel or modify, and every preview says the order would be real', async () => {
  const s = setup();
  const { confirm: _c, ...buy } = BUY;
  for (const side of ['buy', 'sell']) {
    const r = await s.post(`/api/orders/${side}`, buy);
    assert.equal(r.status, 200);
    assert.equal(r.body.preview, true);
    assert.ok(r.body.message.includes(REAL), r.body.message);
    assert.deepEqual([r.body.broker, r.body.brokerName], ['toss', '토스증권']);
  }
  assert.deepEqual(s.fake.sent, [], 'a buy or sell preview calls nothing at all');
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending());
  const cancel = await s.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930' });
  const modify = await s.post('/api/orders/modify', { orderNo: CREATED_ID, code: '005930', qty: 10, price: 71000 });
  for (const r of [cancel, modify]) {
    assert.equal(r.status, 200);
    assert.equal(r.body.preview, true);
    assert.ok(r.body.message.includes(REAL), r.body.message);
  }
  assert.equal(s.fake.posts().length, 0, 'no POST at all');
  assert.deepEqual(s.lines(), []);
});

// ── 거절과 알 수 없음 ─────────────────────────────────────

test('a Toss 4xx answer with its envelope is a refusal: 422, one rejected line, one POST', async () => {
  for (const [status, name] of [['400', 'invalidTickSize'], ['422', 'insufficientBuyingPower'], ['409', 'oppositePendingOrderExists']]) {
    const s = setup();
    s.fake.reply(`POST ${ORDERS}`, { status: Number(status), body: example('post', ORDERS, status, name) });
    const r = await s.post('/api/orders/buy', { code: '005930', qty: 1, type: 'limit', price: 70050, confirm: true });
    assert.equal(r.status, 422, name);
    assert.equal(r.body.outcome, 'rejected', name);
    assert.ok(r.body.error.startsWith('토스 오류: '), r.body.error);
    assert.equal(r.body.fill, undefined);
    assert.equal(s.fake.posts().length, 1, name);
    assert.deepEqual(s.lines().map((e) => [e.outcome, e.broker, e.orderNo]), [['rejected', 'toss', null]], name);
    assert.equal(s.fake.gets(`${ORDERS}/${CREATED_ID}`).length, 0, 'no fill check after a refusal');
  }
});

test('a 5xx, a timeout, a 409 request-in-progress, an unreadable 2xx and a 2xx without an orderId are unknown: 500, one unknown line, one POST, no resend', async () => {
  const cases: [string, Reply][] = [
    ['5xx', { status: 500, body: example('post', ORDERS, '500', 'internalError') }],
    ['maintenance', { status: 500, body: example('post', ORDERS, '500', 'maintenance') }],
    ['timeout', 'hang'],
    ['network', new TypeError('fetch failed: connect ECONNRESET 10.0.0.1:443')],
    ['409 request-in-progress', { status: 409, body: example('post', ORDERS, '409', 'requestInProgress') }],
    ['unreadable 2xx', { status: 200, raw: '<html>gateway</html>' }],
    ['2xx without orderId', { status: 200, body: { result: { clientOrderId: 'x' } } }],
  ];
  for (const [name, reply] of cases) {
    const s = setup({ timeoutMs: 30 });
    s.fake.reply(`POST ${ORDERS}`, reply);
    const r = await s.post('/api/orders/buy', BUY);
    assert.equal(r.status, 500, name);
    assert.deepEqual([r.body.ok, r.body.outcome, r.body.error, r.body.broker], [false, 'unknown', UNKNOWN_ORDER, 'toss'], name);
    assert.equal(s.fake.posts().length, 1, `${name}: one POST`);
    const [line, ...more] = s.lines();
    assert.deepEqual(more, [], name);
    assert.deepEqual([line.outcome, line.broker, line.orderNo], ['unknown', 'toss', null], name);
    assert.ok(!line.message.includes('ECONNRESET') && !line.message.includes('10.0.0.1'), `${name}: no raw fetch error: ${line.message}`);
    // 같은 주문을 다시 보내도 10초 안이면 막힌다 (보내지 않는다)
    const again = await s.post('/api/orders/buy', BUY);
    assert.equal(again.status, 409, name);
    assert.equal(s.fake.posts().length, 1, `${name}: still one POST`);
  }
});

test('a 408 with the Toss envelope on a buy, cancel or modify POST is unknown, not a refusal: 500, one unknown line, one POST, no token reissue, no resend', async () => {
  // 명세에 408 은 없다: 토스 오류 모양만 맞춘 지어낸 답 (요청 시간 초과는 주문이 접수되지 않았다는 증거가 아니다)
  const timeout408: Reply = { status: 408, body: { error: { requestId: 'req-made-up-408', code: 'request-timeout', message: '지어낸 요청 시간 초과' } } };
  const s = setup();
  s.fake.reply(`POST ${ORDERS}`, timeout408);
  const r = await s.post('/api/orders/buy', BUY);
  assert.equal(r.status, 500);
  assert.deepEqual([r.body.ok, r.body.outcome, r.body.error, r.body.broker], [false, 'unknown', UNKNOWN_ORDER, 'toss']);
  assert.equal(s.fake.posts().length, 1, 'one POST');
  assert.equal(s.fake.issued, 1, 'no token reissue');
  const [line, ...more] = s.lines();
  assert.deepEqual(more, []);
  assert.deepEqual([line.outcome, line.broker, line.orderNo], ['unknown', 'toss', null]);
  const again = await s.post('/api/orders/buy', BUY);
  assert.equal(again.status, 409, 'the same order inside 10 seconds is blocked');
  assert.equal(s.fake.posts().length, 1, 'still one POST');
  for (const [action, extra] of [['cancel', {}], ['modify', { qty: 10, price: 71000 }]] as const) {
    const a = setup();
    a.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending());
    a.fake.reply(`POST ${ORDERS}/${CREATED_ID}/${action}`, timeout408);
    const ar = await a.post(`/api/orders/${action}`, { orderNo: CREATED_ID, code: '005930', ...extra, confirm: true });
    assert.deepEqual([ar.status, ar.body.outcome, ar.body.error], [500, 'unknown', UNKNOWN_AMEND], action);
    assert.equal(a.fake.posts().length, 1, `${action}: one POST`);
    assert.equal(a.fake.issued, 1, `${action}: no token reissue`);
    assert.deepEqual(a.lines().map((e) => [e.side, e.outcome, e.orderNo, e.originalOrderNo]), [[action, 'unknown', null, CREATED_ID]], action);
  }
});

test('"not sent" is answered only when no order request left: token or account failure is a 422 refusal saying so, with no POST', async () => {
  const cases: [string, (fake: FakeToss) => void, string][] = [
    ['token 5xx', (f) => f.reply('POST /oauth2/token', { status: 500, body: { error: { requestId: 'r', code: 'internal-error', message: '처리 중 문제' } } }), '토큰을 받지 못함'],
    ['token timeout', (f) => f.reply('POST /oauth2/token', 'hang'), '토큰을 받지 못함'],
    ['several accounts', (f) => {
      f.accounts = [...ONE_ACCOUNT, { accountNo: '222-22-222222', accountSeq: 2, accountType: 'BROKERAGE' }];
    }, '주문할 계좌를 정하지 못함'],
  ];
  for (const [name, arrange, why] of cases) {
    const s = setup({ timeoutMs: 30 });
    arrange(s.fake);
    const r = await s.post('/api/orders/buy', BUY);
    assert.equal(r.status, 422, name);
    assert.equal(r.body.outcome, 'rejected', name);
    assert.ok(r.body.error.startsWith(`${NOT_SENT} (${why}). 접수된 주문은 없습니다.`), `${name}: ${r.body.error}`);
    assert.ok(!r.body.error.includes('222-22') && !r.body.error.includes('111-11'), 'no account number');
    assert.equal(s.fake.posts().length, 0, name);
    assert.deepEqual(s.lines().map((e) => e.outcome), ['rejected'], name);
  }
  const several = setup();
  several.fake.accounts = [...ONE_ACCOUNT, { accountNo: '222-22-222222', accountSeq: 2, accountType: 'BROKERAGE' }];
  assert.ok((await several.post('/api/orders/buy', BUY)).body.error.includes('통합 키를 다시 만들'));
});

test('an order queued past the 3-second cap behind the user\'s earlier order call is not sent: 422 not sent, no POST, and the next order goes out', async () => {
  const s = setup({ orderWaitMs: 40 });
  s.fake.reply(`POST ${ORDERS}`, { delayMs: 200, body: CREATED }, { body: CREATED });
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled(), filled());
  const first = s.post('/api/orders/buy', BUY);
  for (let i = 0; i < 200 && s.fake.posts().length === 0; i += 1) await sleep(2);
  assert.equal(s.fake.posts().length, 1);
  const queued = await s.post('/api/orders/sell', { ...BUY, qty: 1 });
  assert.equal(queued.status, 422);
  assert.equal(queued.body.outcome, 'rejected');
  assert.ok(queued.body.error.startsWith(`${NOT_SENT} (앞선 주문 요청이 밀려 제때 보내지 못함). 접수된 주문은 없습니다.`), queued.body.error);
  assert.equal((await first).status, 200);
  await sleep(20);
  assert.equal(s.fake.posts().length, 1, 'the request that gave up never goes out');
  const next = await s.post('/api/orders/sell', { ...BUY, qty: 2 });
  assert.equal(next.status, 200);
  assert.equal(s.fake.posts().length, 2);
  assert.deepEqual(s.lines().map((e) => [e.side, e.outcome]), [['sell', 'rejected'], ['buy', 'accepted'], ['sell', 'accepted']]);
});

test('the cap cannot fire after the order request is written: a slow answer is accepted, a hang is unknown with one POST', async () => {
  const slow = setup({ orderWaitMs: 10 });
  slow.fake.reply(`POST ${ORDERS}`, { delayMs: 60, body: CREATED });
  slow.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
  assert.equal((await slow.post('/api/orders/buy', BUY)).status, 200);

  const hang = setup({ orderWaitMs: 10, timeoutMs: 60 });
  hang.fake.reply(`POST ${ORDERS}`, 'hang');
  const r = await hang.post('/api/orders/buy', BUY);
  assert.deepEqual([r.status, r.body.outcome, r.body.error], [500, 'unknown', UNKNOWN_ORDER]);
  assert.equal(hang.fake.posts().length, 1);
  assert.ok(!hang.lines()[0].message.includes(NOT_SENT), hang.lines()[0].message);
});

test('after a token-retry 401, a reissue that fails is unknown, not "not sent": one POST went out', async () => {
  const s = setup();
  s.fake.reply('POST /oauth2/token', { body: { access_token: 'tok-1', token_type: 'Bearer', expires_in: 86_400 } }, { status: 500, body: {} });
  s.fake.reply(`POST ${ORDERS}`, { status: 401, body: example('post', ORDERS, '401', 'expiredToken') });
  const r = await s.post('/api/orders/buy', BUY);
  assert.deepEqual([r.status, r.body.outcome], [500, 'unknown']);
  assert.equal(s.fake.posts().length, 1);
  assert.ok(!s.lines()[0].message.includes(NOT_SENT), s.lines()[0].message);
});

// ── 체결 확인 ─────────────────────────────────────────

const FILL_FIELDS = ['status', 'filledQty', 'remainingQty', 'filledPrice', 'source', 'brokerStatus'];

test('the fill check polls the order until it is filled, rejected or canceled, and answers the Kiwoom fill shape plus brokerStatus', async () => {
  const cases: [string, Reply, Record<string, unknown>][] = [
    ['FILLED', filled(), { status: 'filled', filledQty: 10, remainingQty: 0, filledPrice: 70000, source: 'poll', brokerStatus: 'FILLED' }],
    ['REJECTED', { body: { result: order({ status: 'REJECTED' }) } }, { status: 'rejected', filledQty: 0, remainingQty: 0, filledPrice: null, source: 'poll', brokerStatus: 'REJECTED' }],
    ['CANCELED', { body: { result: order({ status: 'CANCELED' }, { filledQuantity: '4', averageFilledPrice: '70000' }) } },
      { status: 'canceled', filledQty: 4, remainingQty: 0, filledPrice: 70000, source: 'poll', brokerStatus: 'CANCELED' }],
  ];
  for (const [name, last, fill] of cases) {
    const s = setup({ fillCheckWaitsMs: [0, 0, 0, 0] });
    s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), last, pending());
    const r = await s.post('/api/orders/buy', BUY);
    assert.equal(r.status, 200, name);
    assert.deepEqual(r.body.fill, fill, name);
    assert.deepEqual(Object.keys(r.body.fill), FILL_FIELDS, name);
    assert.equal(s.fake.gets(`${ORDERS}/${CREATED_ID}`).length, 2, `${name}: stops at the second look`);
  }
});

test('a partly filled order that is still working is polled to the end and answered partial with what is left', async () => {
  const s = setup({ fillCheckWaitsMs: [0, 0] });
  const partial = order({ status: 'PARTIAL_FILLED' }, { filledQuantity: '3', averageFilledPrice: '70100' });
  s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, { body: { result: partial } }, { body: { result: partial } });
  s.fake.reply(`GET ${ORDERS}?status=OPEN`, page([partial]), page([partial]));
  const r = await s.post('/api/orders/buy', BUY);
  assert.deepEqual(r.body.fill, { status: 'partial', filledQty: 3, remainingQty: 7, filledPrice: 70100, source: 'poll', brokerStatus: 'PARTIAL_FILLED' });
  assert.equal(s.fake.gets(`${ORDERS}/${CREATED_ID}`).length, 2);
});

test('an ended, partly filled order (gone from the open list, still PARTIAL_FILLED when read again) stops the wait with 0 left', async () => {
  const s = setup({ fillCheckWaitsMs: [0, 0, 0] });
  const partial = order({ status: 'PARTIAL_FILLED' }, { filledQuantity: '3', averageFilledPrice: '70100' });
  s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, { body: { result: partial } }, { body: { result: partial } });
  s.fake.reply(`GET ${ORDERS}?status=OPEN`, page([]));
  const r = await s.post('/api/orders/buy', BUY);
  assert.deepEqual(r.body.fill, { status: 'partial', filledQty: 3, remainingQty: 0, filledPrice: 70100, source: 'poll', brokerStatus: 'PARTIAL_FILLED' });
  assert.equal(s.fake.gets(`${ORDERS}/${CREATED_ID}`).length, 2, 'one look and its one re-read, then no more polls');
});

test('a fill lookup that fails leaves the order accepted with the fill unknown, and nothing is resent', async () => {
  for (const [name, reply] of [['5xx', { status: 500, body: example('get', `${ORDERS}/{orderId}`, '500') }], ['timeout', 'hang']] as [string, Reply][]) {
    const s = setup({ timeoutMs: 30, fillCheckWaitsMs: [0, 0] });
    s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, reply);
    const r = await s.post('/api/orders/buy', BUY);
    assert.equal(r.status, 200, name);
    assert.deepEqual([r.body.ok, r.body.outcome, r.body.orderNo], [true, 'accepted', CREATED_ID], name);
    assert.equal(r.body.fill.status, 'unknown', name);
    assert.equal(typeof r.body.fill.error, 'string', name);
    assert.equal(s.fake.posts().length, 1, name);
    assert.deepEqual(s.lines().map((e) => [e.outcome, e.orderNo]), [['accepted', CREATED_ID]], name);
  }
});

test('with waitSec the fill check polls every pollMs until waitSec, and never past 40 seconds after the request arrived', async () => {
  // waitSec 5 x 100ms = 500ms, 200ms 마다: 200ms·400ms 에 보고 600ms 는 넘어 멈춘다
  const s = setup({ fillWaitTiming: { secondMs: 100, pollMs: 200, budgetMs: 10_000 } });
  s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending(), pending(), pending());
  const r = await s.post('/api/orders/buy', { ...BUY, waitSec: 5 });
  assert.deepEqual(r.body.fill, { status: 'open', filledQty: 0, remainingQty: 10, filledPrice: null, source: 'poll', brokerStatus: 'PENDING' });
  assert.equal(s.fake.gets(`${ORDERS}/${CREATED_ID}`).length, 2);

  // 한도(여기서는 500ms)가 waitSec(45 x 100ms)보다 먼저 온다
  const b = setup({ fillWaitTiming: { secondMs: 100, pollMs: 200, budgetMs: 500 } });
  b.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  b.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending(), pending(), pending());
  const started = Date.now();
  await b.post('/api/orders/buy', { ...BUY, waitSec: 45 });
  assert.equal(b.fake.gets(`${ORDERS}/${CREATED_ID}`).length, 2);
  assert.ok(Date.now() - started < 2000, 'stopped at the budget');

  // waitSec 가 조회 간격보다 짧아도 한 번은 본다 (waitSec 안에서)
  const short = setup({ fillWaitTiming: { secondMs: 20, pollMs: 100, budgetMs: 10_000 } });
  short.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  short.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
  assert.equal((await short.post('/api/orders/buy', { ...BUY, waitSec: 1 })).body.fill.status, 'filled');
});

test('a fill look still running at budget + pollMs after arrival is abandoned: the answer comes from the last look, or unknown, and stays accepted', async () => {
  // 100ms·200ms 에 보고, 200ms 의 조회가 끝나지 않으면 300 + 100 = 400ms 에 그만둔다 (조회 시간 제한 1.5초보다 먼저)
  const timing = { secondMs: 100, pollMs: 100, budgetMs: 300 };
  const s = setup({ timeoutMs: 1500, fillWaitTiming: timing });
  s.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), 'hang');
  const started = Date.now();
  const r = await s.post('/api/orders/buy', { ...BUY, waitSec: 3 });
  assert.ok(Date.now() - started < 1200, `cut before the lookup timeout: ${Date.now() - started}ms`);
  assert.deepEqual([r.status, r.body.outcome], [200, 'accepted']);
  assert.deepEqual(r.body.fill, { status: 'open', filledQty: 0, remainingQty: 10, filledPrice: null, source: 'poll', brokerStatus: 'PENDING' });

  // 첫 조회부터 끝나지 않으면 알 수 없음 (주문은 접수)
  const t = setup({ timeoutMs: 1500, fillWaitTiming: timing });
  t.fake.reply(`POST ${ORDERS}`, { body: CREATED });
  t.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, 'hang');
  const u = await t.post('/api/orders/buy', { ...BUY, waitSec: 3 });
  assert.deepEqual([u.status, u.body.outcome, u.body.fill], [200, 'accepted', {
    status: 'unknown', error: '요청 시간 안에 체결을 확인하지 못했습니다. 주문은 접수됐으니 order-status 로 다시 확인하세요.',
  }]);
  assert.equal(s.fake.posts().length + t.fake.posts().length, 2);
});

// ── 취소·정정 ─────────────────────────────────────────

test('a confirmed cancel looks the order up, posts one cancel with no quantity, and answers the new and the original order number; the new one is never polled', async () => {
  const s = setup();
  const cancel = { orderNo: CREATED_ID, code: '005930' };
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending());
  s.fake.reply(`POST ${ORDERS}/${CREATED_ID}/cancel`, { body: example('post', `${ORDERS}/{orderId}/cancel`, '200') });
  const preview = await s.post('/api/orders/cancel', cancel);
  assert.deepEqual(preview.body.order, {
    action: 'cancel', orderNo: CREATED_ID, code: '005930', qty: 0, price: null, mode: 'real',
    target: { status: 'open', brokerStatus: 'PENDING', orderQty: 10, filledQty: 0, remainingQty: 10, filledPrice: null },
  });
  assert.ok(preview.body.message.includes('남은 수량 전부(10주)'), preview.body.message);

  const r = await s.post('/api/orders/cancel', { ...cancel, confirm: true });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ['ok', 'outcome', 'orderNo', 'originalOrderNo', 'message', 'order', 'broker', 'brokerName']);
  assert.deepEqual([r.body.outcome, r.body.orderNo, r.body.originalOrderNo], ['accepted', CANCELED_ID, CREATED_ID]);
  // 결과는 새 번호가 아니라 원래 주문번호로 order-status 에서 확인하라고 알린다
  assert.equal(r.body.message, `토스가 취소 요청을 접수했습니다. 결과는 새 번호(orderNo)가 아니라 원래 주문번호 ${CREATED_ID}(originalOrderNo)로 order-status 에서 확인하세요.`);
  assert.equal(s.lines()[0].message, r.body.message);
  const posts = s.fake.posts();
  assert.deepEqual(posts.map((p) => [p.path, JSON.parse(p.raw), p.headers['x-tossinvest-account']]), [[`${ORDERS}/${CREATED_ID}/cancel`, {}, '1']]);
  assert.equal(s.fake.gets(`${ORDERS}/${CANCELED_ID}`).length, 0, 'the cancel request\'s new id is not polled as an order');
  assert.deepEqual(s.lines().map((e) => [e.side, e.broker, e.outcome, e.orderNo, e.originalOrderNo, e.qty]), [['cancel', 'toss', 'accepted', CANCELED_ID, CREATED_ID, 0]]);
});

test('a cancel qty equal to what is left is a full cancel; a smaller or larger one, or any qty when what is left is unknown, is 400 with no POST', async () => {
  const s = setup();
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending(), pending());
  s.fake.reply(`POST ${ORDERS}/${CREATED_ID}/cancel`, { body: example('post', `${ORDERS}/{orderId}/cancel`, '200') });
  const partial = await s.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', qty: 3, confirm: true });
  assert.equal(partial.status, 400);
  assert.ok(partial.body.error.startsWith('토스증권은 주문의 일부만 취소할 수 없습니다'), partial.body.error);
  assert.ok(partial.body.error.includes('10주'), partial.body.error);
  const larger = await s.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', qty: 11, confirm: true });
  assert.equal(larger.status, 400);
  assert.ok(larger.body.error.startsWith('qty(11주)가 남은 수량(10주)보다 많습니다'), larger.body.error);
  assert.equal(s.fake.posts().length, 0, 'never a full cancel instead');
  assert.equal((await s.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', qty: 10, confirm: true })).status, 200);
  assert.equal(s.fake.posts().length, 1);

  // 부분 체결인데 진행 중 목록을 읽지 못해 남은 수량을 모른다
  const u = setup();
  const working = order({ status: 'PARTIAL_FILLED' }, { filledQuantity: '3', averageFilledPrice: '70100' });
  u.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, { body: { result: working } });
  u.fake.reply(`GET ${ORDERS}?status=OPEN`, { status: 500, body: example('get', `${ORDERS}/{orderId}`, '500') });
  const unknown = await u.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', qty: 7, confirm: true });
  assert.equal(unknown.status, 400);
  assert.ok(unknown.body.error.startsWith('토스증권은 주문의 일부만 취소할 수 없습니다'), unknown.body.error);
  assert.equal(u.fake.posts().length, 0);
  assert.deepEqual(u.lines(), []);
});

test('a confirmed modify posts one LIMIT modify with quantity and price as strings and answers both order numbers', async () => {
  const s = setup();
  const body = { orderNo: CREATED_ID, code: '005930', qty: 5, price: 71000 };
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending());
  s.fake.reply(`POST ${ORDERS}/${CREATED_ID}/modify`, { body: example('post', `${ORDERS}/{orderId}/modify`, '200') });
  const preview = await s.post('/api/orders/modify', body);
  assert.equal(preview.status, 200);
  assert.ok(preview.body.message.includes('71000원') && preview.body.message.includes('5주'), preview.body.message);
  assert.ok(preview.body.message.includes('지정가 71000원, 정정 후 주문 수량 5주로 정정합니다.'), preview.body.message);
  const r = await s.post('/api/orders/modify', { ...body, confirm: true });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.outcome, r.body.orderNo, r.body.originalOrderNo], ['accepted', MODIFIED_ID, CREATED_ID]);
  // 정정이 받아들여졌는지는 원래 번호로, 받아들여진 뒤에는 새 번호가 살아 있는 주문이다 (미리보기의 REPLACED 안내와 같은 뜻)
  assert.equal(r.body.message, `토스가 정정 요청을 접수했습니다. 정정이 받아들여졌는지는 원래 주문번호 ${CREATED_ID}(originalOrderNo)로 order-status 에서 확인하세요 `
    + `(받아들여지면 REPLACED 로 바뀌고, 토스가 거부하면 원래 상태로 돌아갑니다). 받아들여진 뒤의 체결 확인·order-status·취소는 새 주문번호 ${MODIFIED_ID}(orderNo)로 하세요.`);
  assert.equal(s.lines()[0].message, r.body.message);
  assert.deepEqual(s.fake.posts().map((p) => [p.path, JSON.parse(p.raw)]), [[`${ORDERS}/${CREATED_ID}/modify`, { orderType: 'LIMIT', quantity: '5', price: '71000' }]]);
  assert.equal(s.fake.gets(`${ORDERS}/${MODIFIED_ID}`).length, 0);
  assert.deepEqual(s.lines().map((e) => [e.side, e.broker, e.outcome, e.orderNo, e.originalOrderNo, e.qty, e.price]), [['modify', 'toss', 'accepted', MODIFIED_ID, CREATED_ID, 5, 71000]]);
});

test('a modify refused by Toss is rejected and a modify without an answer is unknown, each with one POST', async () => {
  const path = `${ORDERS}/{orderId}/modify`;
  const refused = setup();
  refused.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending());
  refused.fake.reply(`POST ${ORDERS}/${CREATED_ID}/modify`, { status: 409, body: example('post', path, '409', 'alreadyFilled') });
  const r = await refused.post('/api/orders/modify', { orderNo: CREATED_ID, code: '005930', qty: 10, price: 71000, confirm: true });
  assert.deepEqual([r.status, r.body.outcome, r.body.error], [422, 'rejected', '토스 오류: 이미 체결된 주문입니다.']);
  assert.equal(refused.fake.posts().length, 1);

  const lost = setup();
  lost.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending());
  lost.fake.reply(`POST ${ORDERS}/${CREATED_ID}/modify`, { status: 500, body: example('post', path, '500') });
  const u = await lost.post('/api/orders/modify', { orderNo: CREATED_ID, code: '005930', qty: 10, price: 71000, confirm: true });
  assert.deepEqual([u.status, u.body.outcome, u.body.error], [500, 'unknown', UNKNOWN_AMEND]);
  assert.equal(lost.fake.posts().length, 1);
  assert.deepEqual(lost.lines().map((e) => [e.side, e.outcome]), [['modify', 'unknown']]);
});

test('a missing order, another stock\'s order and an ended order are refused in the preview stage (400) with nothing posted', async () => {
  const s = setup();
  s.fake.reply(`GET ${ORDERS}/missing`, { status: 404, body: example('get', `${ORDERS}/{orderId}`, '404') });
  const missing = await s.post('/api/orders/cancel', { orderNo: 'missing', code: '005930', confirm: true });
  assert.equal(missing.status, 400);
  assert.ok(missing.body.error.includes('찾지 못했습니다'), missing.body.error);

  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending());
  const other = await s.post('/api/orders/modify', { orderNo: CREATED_ID, code: '000660', qty: 1, price: 70000, confirm: true });
  assert.equal(other.status, 400);
  assert.ok(other.body.error.includes('찾지 못했습니다'), other.body.error);

  for (const status of ['FILLED', 'CANCELED', 'REJECTED', 'REPLACED']) {
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, { body: { result: order({ status }, { filledQuantity: status === 'FILLED' ? '10' : '0' }) } });
    const r = await s.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', confirm: true });
    assert.equal(r.status, 400, status);
    assert.ok(r.body.error.includes(status), r.body.error);
  }
  assert.equal(s.fake.posts().length, 0);
  assert.deepEqual(s.lines(), []);
});

test('a confirmed cancel or modify whose order lookup fails answers 503 with nothing posted and nothing logged', async () => {
  for (const [name, reply] of [['5xx', { status: 500, body: example('get', `${ORDERS}/{orderId}`, '500') }], ['timeout', 'hang']] as [string, Reply][]) {
    for (const [action, body] of [['cancel', { orderNo: CREATED_ID, code: '005930' }], ['modify', { orderNo: CREATED_ID, code: '005930', qty: 10, price: 71000 }]] as const) {
      const s = setup({ timeoutMs: 30 });
      s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, reply);
      const r = await s.post(`/api/orders/${action}`, { ...body, confirm: true });
      assert.equal(r.status, 503, `${name} ${action}`);
      assert.equal(r.body.outcome, undefined, `${name} ${action}`);
      assert.equal(s.fake.posts().length, 0, `${name} ${action}`);
      assert.deepEqual(s.lines(), [], `${name} ${action}`);
    }
  }
});

test('a high-value refusal when confirmHighValue was already sent is a plain Toss refusal without the --confirm-high-value hint, on a buy and on a modify', async () => {
  const s = setup();
  s.fake.reply(`POST ${ORDERS}`, { status: 400, body: example('post', ORDERS, '400', 'confirmHighValueRequired') });
  const buy = await s.post('/api/orders/buy', { code: '005930', qty: 1500, type: 'limit', price: 70000, confirm: true, confirmHighValue: true });
  assert.deepEqual([buy.status, buy.body.outcome], [422, 'rejected']);
  assert.equal(buy.body.error, '토스 오류: 1억원 이상 주문은 확인이 필요합니다. (항목: confirmHighValueOrder)');
  assert.equal(JSON.parse(s.fake.posts()[0].raw).confirmHighValueOrder, true);

  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending());
  s.fake.reply(`POST ${ORDERS}/${CREATED_ID}/modify`, { status: 400, body: example('post', `${ORDERS}/{orderId}/modify`, '400', 'confirmHighValueRequired') });
  const modify = await s.post('/api/orders/modify', { orderNo: CREATED_ID, code: '005930', qty: 10, price: 15_000_000, confirm: true, confirmHighValue: true });
  assert.deepEqual([modify.status, modify.body.outcome], [422, 'rejected']);
  assert.equal(modify.body.error, '토스 오류: 1억원 이상 주문은 확인이 필요합니다. (항목: confirmHighValueOrder)');
  assert.equal(JSON.parse(s.fake.posts()[1].raw).confirmHighValueOrder, true);
  assert.equal(s.fake.posts().length, 2);
});

test('a modify sends confirmHighValueOrder only with confirmHighValue: true, and its high-value refusal has the same hint as a buy; a cancel never sends it', async () => {
  const s = setup();
  const modifyPath = `${ORDERS}/${CREATED_ID}/modify`;
  const body = { orderNo: CREATED_ID, code: '005930', qty: 10, price: 71000, confirm: true };
  s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending(), pending(), pending(), pending());
  s.fake.reply(`POST ${modifyPath}`, { body: example('post', `${ORDERS}/{orderId}/modify`, '200') }, { body: example('post', `${ORDERS}/{orderId}/modify`, '200') });
  assert.equal((await s.post('/api/orders/modify', body)).status, 200);
  assert.equal((await s.post('/api/orders/modify', { ...body, confirmHighValue: true })).status, 200);
  assert.deepEqual(s.fake.posts(modifyPath).map((p) => JSON.parse(p.raw)), [
    { orderType: 'LIMIT', quantity: '10', price: '71000' },
    { orderType: 'LIMIT', quantity: '10', price: '71000', confirmHighValueOrder: true },
  ]);
  // 확인 표시 없이 1억원 이상 정정: 매수·매도와 같은 안내
  s.fake.reply(`POST ${modifyPath}`, { status: 400, body: example('post', `${ORDERS}/{orderId}/modify`, '400', 'confirmHighValueRequired') });
  const refused = await s.post('/api/orders/modify', { ...body, price: 15_000_000 });
  s.fake.reply(`POST ${ORDERS}`, { status: 400, body: example('post', ORDERS, '400', 'confirmHighValueRequired') });
  const buy = await s.post('/api/orders/buy', { code: '005930', qty: 1500, type: 'limit', price: 70000, confirm: true });
  assert.deepEqual([refused.status, refused.body.outcome], [422, 'rejected']);
  assert.equal(refused.body.error, buy.body.error);
  assert.ok(refused.body.error.includes('--confirm-high-value'), refused.body.error);
  // 정정의 confirmHighValue 도 confirm 처럼 읽는다 (boolean 이 아니면 아무것도 부르기 전에 400)
  const before = s.fake.sent.length;
  const bad = await s.post('/api/orders/modify', { ...body, confirmHighValue: 'true' });
  assert.deepEqual([bad.status, bad.body.error], [400, 'confirmHighValue 는 true 또는 false 입니다.']);
  assert.equal(s.fake.sent.length, before);
  // 취소는 보내지 않는다
  s.fake.reply(`POST ${ORDERS}/${CREATED_ID}/cancel`, { body: example('post', `${ORDERS}/{orderId}/cancel`, '200') });
  assert.equal((await s.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', confirm: true, confirmHighValue: true })).status, 200);
  assert.deepEqual(JSON.parse(s.fake.posts(`${ORDERS}/${CREATED_ID}/cancel`)[0].raw), {});
});

test('a modify of an order with any filled quantity, or whose filled quantity cannot be read, is refused at the preview stage with nothing sent', async () => {
  const cases: [string, ReturnType<typeof order>][] = [
    ['partial', order({ status: 'PARTIAL_FILLED' }, { filledQuantity: '3', averageFilledPrice: '70100' })],
    ['pending replace, partly filled', order({ status: 'PENDING_REPLACE' }, { filledQuantity: '2', averageFilledPrice: '70000' })],
    ['filled quantity unreadable', order({ status: 'PENDING' }, { filledQuantity: 'x' })],
    ['PARTIAL_FILLED that claims 0 filled', order({ status: 'PARTIAL_FILLED' }, { filledQuantity: '0' })],
    ['negative filled quantity', order({ status: 'PENDING' }, { filledQuantity: '-1' })],
  ];
  for (const [name, target] of cases) {
    const s = setup();
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, { body: { result: target } }, { body: { result: target } });
    s.fake.reply(`GET ${ORDERS}?status=OPEN`, page([target]));
    for (const confirm of [false, true]) {
      const r = await s.post('/api/orders/modify', { orderNo: CREATED_ID, code: '005930', qty: 5, price: 71000, confirm });
      assert.equal(r.status, 400, `${name} confirm ${confirm}`);
      assert.ok(r.body.error.startsWith('토스증권에서는 일부 체결된 주문(또는 체결 수량을 확인하지 못한 주문)을 중계 서버로 정정할 수 없습니다.'), r.body.error);
      assert.ok(r.body.error.includes('남은 수량을 취소한 뒤 새로 주문하세요'), r.body.error);
    }
    assert.equal(s.fake.posts().length, 0, name);
    assert.deepEqual(s.lines(), [], name);
  }
  // 같은 주문의 취소는 된다
  const c = setup();
  const working = cases[0][1];
  c.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, { body: { result: working } });
  c.fake.reply(`GET ${ORDERS}?status=OPEN`, page([working]));
  c.fake.reply(`POST ${ORDERS}/${CREATED_ID}/cancel`, { body: example('post', `${ORDERS}/{orderId}/cancel`, '200') });
  assert.equal((await c.post('/api/orders/cancel', { orderNo: CREATED_ID, code: '005930', confirm: true })).status, 200);
});

test('a cancel or modify request that cannot leave in time behind the user\'s earlier order call is "not sent": 422, the original order unchanged, no POST', async () => {
  for (const [action, word, extra] of [['cancel', '취소', {}], ['modify', '정정', { qty: 10, price: 71000 }]] as const) {
    const s = setup({ orderWaitMs: 40 });
    s.fake.reply(`POST ${ORDERS}`, { delayMs: 200, body: CREATED });
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, filled());
    s.fake.reply(`GET ${ORDERS}/ord-target`, pending('ord-target'));
    const buy = s.post('/api/orders/buy', BUY);
    for (let i = 0; i < 200 && s.fake.posts().length === 0; i += 1) await sleep(2);
    const r = await s.post(`/api/orders/${action}`, { orderNo: 'ord-target', code: '005930', ...extra, confirm: true });
    assert.deepEqual([r.status, r.body.outcome], [422, 'rejected'], action);
    assert.equal(r.body.error, `토스에 ${word} 요청을 보내지 않았습니다 (앞선 주문 요청이 밀려 제때 보내지 못함). 원래 주문은 ${word}되지 않고 그대로입니다.`);
    assert.equal((await buy).status, 200);
    await sleep(20);
    assert.equal(s.fake.posts(`${ORDERS}/ord-target/${action}`).length, 0, action);
    assert.deepEqual(s.lines().map((e) => [e.side, e.outcome]), [[action, 'rejected'], ['buy', 'accepted']], action);
  }
});

test('a cancel without an answer is unknown, and a 409 request-in-progress on a cancel or a modify is unknown: 500, one POST, one unknown line', async () => {
  const inProgress = example('post', ORDERS, '409', 'requestInProgress');
  const cases: [string, string, Record<string, unknown>, Reply][] = [
    ['cancel 5xx', 'cancel', {}, { status: 500, body: example('post', `${ORDERS}/{orderId}/cancel`, '500') }],
    ['cancel timeout', 'cancel', {}, 'hang'],
    ['cancel 409 request-in-progress', 'cancel', {}, { status: 409, body: inProgress }],
    ['modify 409 request-in-progress', 'modify', { qty: 10, price: 71000 }, { status: 409, body: inProgress }],
  ];
  for (const [name, action, extra, reply] of cases) {
    const s = setup({ timeoutMs: 30 });
    s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, pending());
    s.fake.reply(`POST ${ORDERS}/${CREATED_ID}/${action}`, reply);
    const r = await s.post(`/api/orders/${action}`, { orderNo: CREATED_ID, code: '005930', ...extra, confirm: true });
    assert.deepEqual([r.status, r.body.outcome, r.body.error], [500, 'unknown', UNKNOWN_AMEND], name);
    assert.equal(s.fake.posts().length, 1, name);
    assert.deepEqual(s.lines().map((e) => [e.side, e.outcome, e.orderNo, e.originalOrderNo]), [[action, 'unknown', null, CREATED_ID]], name);
  }
});

test('a 4xx without the Toss error envelope on the order POST is unknown, not a refusal', async () => {
  for (const reply of [{ status: 400, raw: '<html>Bad Request</html>' }, { status: 403, body: { message: 'Forbidden' } }, { status: 404, body: {} }] as Reply[]) {
    const s = setup();
    s.fake.reply(`POST ${ORDERS}`, reply);
    const r = await s.post('/api/orders/buy', BUY);
    assert.deepEqual([r.status, r.body.outcome, r.body.error], [500, 'unknown', UNKNOWN_ORDER], JSON.stringify(reply));
    assert.equal(s.fake.posts().length, 1);
    assert.deepEqual(s.lines().map((e) => e.outcome), ['unknown']);
  }
});

test('a second token 401 after the one repeat is a refusal with exactly two POSTs (both unauthenticated, never a third)', async () => {
  const s = setup();
  s.fake.reply(`POST ${ORDERS}`, { status: 401, body: example('post', ORDERS, '401', 'tokenRevoked') }, { status: 401, body: example('post', ORDERS, '401', 'expiredToken') });
  const r = await s.post('/api/orders/buy', BUY);
  assert.deepEqual([r.status, r.body.outcome], [422, 'rejected']);
  assert.ok(r.body.error.startsWith('토스 오류: '), r.body.error);
  const posts = s.fake.posts();
  assert.equal(posts.length, 2, 'the one repeat, never a third POST');
  assert.equal(posts[1].raw, posts[0].raw);
  assert.deepEqual(posts.map((p) => p.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  assert.deepEqual(s.lines().map((e) => e.outcome), ['rejected']);
});

test('the number of a refused cancel or modify request record is refused, and its copied fill is never shown as a fill', async () => {
  for (const status of ['CANCEL_REJECTED', 'REPLACE_REJECTED']) {
    const s = setup();
    s.fake.reply(`GET ${ORDERS}/ord-request`, { body: { result: order({ orderId: 'ord-request', status }, { filledQuantity: '10', averageFilledPrice: '70000' }) } });
    const r = await s.post('/api/orders/cancel', { orderNo: 'ord-request', code: '005930' });
    assert.equal(r.status, 400, status);
    assert.ok(r.body.error.includes('원래 주문번호'), r.body.error);
    assert.ok(!r.body.error.includes('10주') && !r.body.error.includes('70000'), r.body.error);
    assert.equal(r.body.order, undefined);
    assert.equal(s.fake.posts().length, 0);
  }
});

test('amend bodies are read before any call: bad id, code, qty or price is 400 with no request', async () => {
  const s = setup();
  const bad: [string, Record<string, unknown>, string][] = [
    ['cancel', { orderNo: '../holdings', code: '005930' }, '주문번호'],
    ['cancel', { orderNo: CREATED_ID, code: '5930' }, '종목코드'],
    ['cancel', { orderNo: CREATED_ID, code: '005930', qty: -1 }, 'qty'],
    ['cancel', { orderNo: CREATED_ID, code: '005930', qty: 1.5 }, 'qty'],
    ['cancel', { orderNo: CREATED_ID, code: '005930', price: 70000 }, 'price'],
    ['modify', { orderNo: CREATED_ID, code: '005930', price: 70000 }, 'qty'],
    ['modify', { orderNo: CREATED_ID, code: '005930', qty: 0, price: 70000 }, 'qty'],
    ['modify', { orderNo: CREATED_ID, code: '005930', qty: 1 }, 'price'],
    ['modify', { orderNo: CREATED_ID, code: '005930', qty: 1, price: 70000, confirm: 'yes' }, 'confirm'],
  ];
  for (const [action, body, word] of bad) {
    const r = await s.post(`/api/orders/${action}`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.body.error.includes(word), `${JSON.stringify(body)}: ${r.body.error}`);
  }
  assert.deepEqual(s.fake.sent, []);
});

// ── 주문 유형, 기능 표 ─────────────────────────────────────

test('an order type outside the Toss table never reaches the op, and the op refuses it too', async () => {
  const s = setup();
  const r = await s.post('/api/orders/buy', { code: '005930', qty: 1, type: 'best', confirm: true });
  assert.equal(r.status, 400);
  assert.deepEqual([r.body.code, r.body.allowed], ['NOT_SUPPORTED', ['market', 'limit']]);
  const ctx = { user: { id: 'u1', mode: 'real' } as unknown as User, creds: CREDS };
  const best: OrderInput = { code: '005930', qty: 1, type: 'best', price: null, confirm: true, waitSec: 0, confirmHighValue: false };
  await assert.rejects(async () => s.toss.ops.beginOrder!(ctx, 'buy', best), (e: unknown) => e instanceof InputError && e.message.includes('market'));
  assert.deepEqual(s.fake.sent, []);
  assert.deepEqual(s.lines(), []);
});

test('the Toss feature table turns on market and limit orders and amend, and keeps reservations off', () => {
  const { toss } = setup();
  assert.deepEqual(toss.features.order, ['market', 'limit']);
  assert.equal(toss.features.amend, true);
  assert.equal(toss.features.reservations, false);
  for (const op of ['placeReservation', 'cancelReservation', 'reservations'] as const) assert.equal(toss.ops[op], undefined, op);
});

// ── 결과 표 (보고서의 "what the agent gets") ─────────────────────────

test('what the agent gets for each outcome of a confirmed Toss order: HTTP status, outcome, log line, number of POSTs', async () => {
  const rows: [string, (f: FakeToss) => void, number, string, string, number][] = [
    ['accepted', (f) => { f.reply(`POST ${ORDERS}`, { body: CREATED }); f.reply(`GET ${ORDERS}/${CREATED_ID}`, filled()); }, 200, 'accepted', 'accepted', 1],
    ['refused by Toss', (f) => f.reply(`POST ${ORDERS}`, { status: 422, body: example('post', ORDERS, '422', 'insufficientBuyingPower') }), 422, 'rejected', 'rejected', 1],
    ['high-value confirmation required', (f) => f.reply(`POST ${ORDERS}`, { status: 400, body: example('post', ORDERS, '400', 'confirmHighValueRequired') }), 422, 'rejected', 'rejected', 1],
    ['not sent', (f) => f.reply('POST /oauth2/token', { status: 500, body: {} }), 422, 'rejected', 'rejected', 0],
    ['409 request-in-progress', (f) => f.reply(`POST ${ORDERS}`, { status: 409, body: example('post', ORDERS, '409', 'requestInProgress') }), 500, 'unknown', 'unknown', 1],
    ['timeout', (f) => f.reply(`POST ${ORDERS}`, 'hang'), 500, 'unknown', 'unknown', 1],
    ['5xx', (f) => f.reply(`POST ${ORDERS}`, { status: 500, body: example('post', ORDERS, '500', 'internalError') }), 500, 'unknown', 'unknown', 1],
    ['unreadable 2xx', (f) => f.reply(`POST ${ORDERS}`, { status: 200, raw: 'not json' }), 500, 'unknown', 'unknown', 1],
  ];
  for (const [name, arrange, status, outcome, logged, posts] of rows) {
    const s = setup({ timeoutMs: 30 });
    arrange(s.fake);
    const r = await s.post('/api/orders/buy', BUY);
    assert.deepEqual([r.status, r.body.outcome, s.lines().map((e) => e.outcome), s.fake.posts().length], [status, outcome, [logged], posts], name);
  }
});

test('what the agent gets for each outcome of a confirmed Toss cancel or modify: HTTP status, outcome, log line, number of POSTs', async () => {
  const filledTarget = { body: { result: order({ status: 'FILLED' }, { filledQuantity: '10', averageFilledPrice: '70000' }) } };
  for (const [action, extra] of [['cancel', {}], ['modify', { qty: 10, price: 71000 }]] as const) {
    const path = `${ORDERS}/{orderId}/${action}`;
    const post = `POST ${ORDERS}/${CREATED_ID}/${action}`;
    const rows: [string, Reply, Reply | null, number, string | undefined, string[], number][] = [
      ['accepted', pending(), { body: example('post', path, '200') }, 200, 'accepted', ['accepted'], 1],
      ['refused by Toss', pending(), { status: 409, body: example('post', path, '409', 'alreadyFilled') }, 422, 'rejected', ['rejected'], 1],
      ['409 request-in-progress', pending(), { status: 409, body: example('post', ORDERS, '409', 'requestInProgress') }, 500, 'unknown', ['unknown'], 1],
      ['timeout', pending(), 'hang', 500, 'unknown', ['unknown'], 1],
      ['5xx', pending(), { status: 500, body: example('post', path, '500') }, 500, 'unknown', ['unknown'], 1],
      ['unreadable 2xx', pending(), { status: 200, raw: 'not json' }, 500, 'unknown', ['unknown'], 1],
      ['order lookup fails', { status: 500, body: example('get', `${ORDERS}/{orderId}`, '500') }, null, 503, undefined, [], 0],
      ['ended order (preview stage)', filledTarget, null, 400, undefined, [], 0],
    ];
    for (const [name, lookup, reply, status, outcome, logged, posts] of rows) {
      const s = setup({ timeoutMs: 30 });
      s.fake.reply(`GET ${ORDERS}/${CREATED_ID}`, lookup);
      if (reply !== null) s.fake.reply(post, reply);
      const r = await s.post(`/api/orders/${action}`, { orderNo: CREATED_ID, code: '005930', ...extra, confirm: true });
      assert.deepEqual([r.status, r.body.outcome, s.lines().map((e) => e.outcome), s.fake.posts().length], [status, outcome, logged, posts], `${action} ${name}`);
    }
  }
});
