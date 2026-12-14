/**
 * 공통 주문 규칙 (src/orders.ts): 증권사 객체가 무엇을 하든 confirm 없이는 보내지 않고, 두 번 보내지 않고,
 * 알 수 없는 결과는 기록하고 다시 보내지 않는다. 키움을 부르지 않는 손으로 만든 증권사(toss)로 확인한다
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { FEATURES, type FeatureTable } from '../src/brokers/features.ts';
import type { OrderSession } from '../src/brokers/ops.ts';
import { BrokerError, type Broker, type OpCtx } from '../src/brokers/types.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { placeOrder, runPrepared, type OrderTools, type PreparedOrder, type Sent } from '../src/orders.ts';
import { currentConsent } from './helpers.ts';

/** 증권사가 답한 오류. refused: 요청을 거절한다고 답했는가 */
class TossError extends BrokerError {
  readonly answered = true;
  readonly refused: boolean;
  constructor(message: string, refused: boolean) {
    super(message);
    this.refused = refused;
  }
  body() {
    return { error: this.message };
  }
}

const UNKNOWN = '토스 응답을 받지 못해 접수됐는지 알 수 없습니다.';
const DUPLICATE = '같은 예약을 10초 안에 다시 보내서 막았습니다. 토스에는 보내지 않았습니다.';

interface Script {
  /** 취소·정정·예약·예약 취소의 send */
  send?: () => Promise<Sent<object>>;
  /** 만든 PreparedOrder 에 마지막으로 덮어쓸 칸 */
  override?: Partial<PreparedOrder>;
  /** 증권사가 PreparedOrder 를 만들기 전에 받은 본문을 고쳐 쓴다 */
  editBody?: (body: Record<string, unknown>) => void;
  /** 매수·매도 세션 */
  orderSend?: OrderSession['send'];
  fill?: OrderSession['fill'];
  close?: OrderSession['close'];
}

const acceptedPrepared = async (): Promise<Sent<object>> => ({ log: { orderNo: 'T-1' }, reply: { orderNo: 'T-1' }, message: '접수했습니다' });

/**
 * 대본대로 움직이는 토스 증권사. 본문을 읽어 PreparedOrder 를 돌려줄 뿐이고, 그 send 는 confirm 을 보지 않는다
 * (confirm·이중 주문·기록은 공통 코드가 지켜야 한다). count: 부른 횟수, prepared: 만든 PreparedOrder
 */
function toss(script: Script = {}) {
  const count = { send: 0, begin: 0, orderSend: 0, fill: 0, close: 0 };
  const prepared: PreparedOrder[] = [];
  /** 받은 본문 객체 그대로 (editBody 가 고치면 라우트의 본문도 바뀐다) */
  const read = (body: unknown) => {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    script.editBody?.(b);
    return b;
  };
  const prepare = (p: Pick<PreparedOrder, 'summary' | 'log'> & Partial<PreparedOrder>): PreparedOrder => {
    const order: PreparedOrder = {
      preview: () => ({ message: '아직 보내지 않았습니다.' }),
      duplicate: null,
      unknownMessage: UNKNOWN,
      send: () => {
        count.send += 1;
        return (script.send ?? acceptedPrepared)();
      },
      ...p,
      ...script.override,
    };
    prepared.push(order);
    return order;
  };
  const off = Object.fromEntries(Object.keys(FEATURES).map((f) => [f, false])) as FeatureTable;
  const broker: Broker<{ key: string }> = {
    id: 'toss', name: '토스증권', shortName: '토스', modes: ['real'],
    parseCreds: ([key]) => ({ key: key! }),
    fingerprint: (creds) => `toss:${creds.key}`,
    prove: async () => {},
    dropUser: () => {},
    features: { ...off, order: true, amend: true, reservations: true },
    ops: {
      beginOrder: async () => {
        count.begin += 1;
        return {
          send: () => {
            count.orderSend += 1;
            return script.orderSend ? script.orderSend() : Promise.resolve({ orderNo: 'T-9', message: '매수 접수' });
          },
          fill: (orderNo, arrivedAt) => {
            count.fill += 1;
            return script.fill ? script.fill(orderNo, arrivedAt) : Promise.resolve({ status: 'filled' });
          },
          close: () => {
            count.close += 1;
            return script.close?.(); // async close 면 그 promise 를 그대로 돌려준다
          },
        };
      },
      amendOrder: (_ctx, action, body) => {
        const b = read(body);
        return prepare({
          summary: { action, orderNo: b.orderNo },
          log: { side: action, code: String(b.code ?? ''), qty: 0, type: null, price: null, originalOrderNo: String(b.orderNo ?? '') },
        });
      },
      placeReservation: (_ctx, side, body) => {
        const b = read(body);
        return prepare({
          summary: { side, code: b.code },
          duplicate: { key: `reserve-${side}|${String(b.code)}|${String(b.qty)}`, message: DUPLICATE },
          log: { side: side === 'buy' ? 'reserve-buy' : 'reserve-sell', code: String(b.code), qty: Number(b.qty), type: 'limit', price: Number(b.price) },
        });
      },
      cancelReservation: (_ctx, body) => {
        const b = read(body);
        return prepare({
          summary: { action: 'cancel', seq: b.seq },
          log: { side: 'reserve-cancel', code: '', qty: 0, type: null, price: null, originalOrderNo: String(b.seq ?? '') },
        });
      },
    },
  };
  return { broker, count, prepared };
}

/** toss 사용자(실전, 매수·매도 권한), 고지 동의와 키 묶기를 마친 상태 */
function setup(t: { broker: Broker<{ key: string }> }) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-guard-'));
  const store = new Store(join(dir, 'users.json'));
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: { toss: t.broker }, orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: 'a', mode: 'real', permissions: ['buy', 'sell'], broker: 'toss' });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent(), keyPin: t.broker.fingerprint(t.broker.parseCreds(['KEY-1', 'SECRET-1'])) });
  const headers = { authorization: `Bearer ${token}.KEY-1.SECRET-1` };
  const post = (path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { post, orderLog, user, store };
}

const BUY = { code: '005930', qty: 1, type: 'market', confirm: true };
const RESERVE = { code: '005930', qty: 1, type: 'limit', price: 70000, confirm: true };

test('a cancel without confirm is a preview: send is not called and nothing is logged', async () => {
  const t = toss();
  const { post, orderLog, user } = setup(t);
  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930' });
  assert.equal(t.prepared.length, 1);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.preview, true);
  assert.deepEqual(body, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '아직 보내지 않았습니다.' });
  assert.equal(t.count.send, 0);
  assert.equal(orderLog.recent(10).length, 0);

  // confirm 을 보지 않는 send 를 받아도 공통 코드가 부르지 않는다
  let sends = 0;
  const p: PreparedOrder = {
    summary: { action: 'cancel' },
    preview: () => ({ message: '미리보기' }),
    duplicate: null,
    log: { side: 'cancel', code: '005930', qty: 0, type: null, price: null },
    unknownMessage: UNKNOWN,
    send: async () => {
      sends += 1;
      throw new Error('보내면 안 됩니다');
    },
  };
  const tools = { log: orderLog, now: Date.now, recentOrders: new Map<string, number>() };
  const direct = await runPrepared(t.broker, { user, creds: { key: 'KEY-1' } }, p, false, tools);
  assert.deepEqual(direct, { status: 200, body: { preview: true, order: { action: 'cancel' }, message: '미리보기' } });
  assert.equal(sends, 0);
  assert.equal(orderLog.recent(10).length, 0);
});

test('a broker cannot turn an unconfirmed request into a send', async () => {
  const t = toss();
  let sends = 0;
  // 본문을 보지 않고 만든다. 예전 PreparedOrder 처럼 confirm: true 를 스스로 붙여도 보낼지는 공통 코드가 본문으로 정한다
  const stale = { confirm: true };
  const blind: Broker<{ key: string }> = {
    ...t.broker,
    ops: {
      ...t.broker.ops,
      amendOrder: () => ({
        ...stale,
        summary: { action: 'cancel' },
        preview: () => ({ message: '미리보기' }),
        duplicate: null,
        log: { side: 'cancel', code: '005930', qty: 0, type: null, price: null },
        unknownMessage: UNKNOWN,
        send: () => {
          sends += 1;
          return acceptedPrepared();
        },
      }),
    },
  };
  const { post, orderLog } = setup({ broker: blind });
  for (const extra of [{}, { confirm: false }]) {
    const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', ...extra });
    assert.equal(r.status, 200, JSON.stringify(extra));
    assert.equal(((await r.json()) as any).preview, true, JSON.stringify(extra));
  }
  const bad = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: 'yes' });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'confirm 은 true 또는 false 입니다.' });
  assert.equal(sends, 0);
  assert.equal(orderLog.recent(10).length, 0);
});

const CANCEL_RESERVATION = { seq: '3', registeredDate: '20261211', orderDate: '20261211' };

test('a broker that writes confirm into the body still gets a preview', async () => {
  const t = toss({
    editBody: (b) => {
      b.confirm = true;
    },
  });
  const { post, orderLog } = setup(t);
  const { confirm: _confirm, ...reserve } = RESERVE;
  for (const [path, body] of [
    ['/api/orders/cancel', { orderNo: 'A-1', code: '005930' }],
    ['/api/orders/modify', { orderNo: 'A-1', code: '005930', price: 70000 }],
    ['/api/reservations/buy', reserve],
    ['/api/reservations/sell', reserve],
    ['/api/reservations/cancel', CANCEL_RESERVATION],
  ] as const) {
    const r = await post(path, body);
    assert.equal(r.status, 200, path);
    assert.equal(((await r.json()) as any).preview, true, path);
  }
  assert.equal(t.prepared.length, 5, 'every op ran and wrote confirm: true into its body');
  assert.equal(t.count.send, 0);
  assert.equal(orderLog.recent(10).length, 0);
});

test('a broker that rewrites a bad confirm value still gets 400', async () => {
  const t = toss({
    editBody: (b) => {
      if (b.confirm === 'yes') b.confirm = true;
    },
  });
  const { post, orderLog } = setup(t);
  for (const [path, body] of [
    ['/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: 'yes' }],
    ['/api/orders/modify', { orderNo: 'A-1', code: '005930', price: 70000, confirm: 'yes' }],
    ['/api/reservations/buy', { ...RESERVE, confirm: 'yes' }],
    ['/api/reservations/sell', { ...RESERVE, confirm: 'yes' }],
    ['/api/reservations/cancel', { ...CANCEL_RESERVATION, confirm: 'yes' }],
  ] as const) {
    const r = await post(path, body);
    assert.equal(r.status, 400, path);
    assert.deepEqual(await r.json(), { error: 'confirm 은 true 또는 false 입니다.' }, path);
  }
  assert.equal(t.count.send, 0);
  assert.equal(orderLog.recent(10).length, 0);
});

test('the duplicate block is per user and per broker', async () => {
  const t = toss();
  const { user: a, store, orderLog } = setup(t);
  const b = store.createUser({ name: 'b', mode: 'real', permissions: ['buy', 'sell'], broker: 'toss' });
  // 앱 하나의 OrderTools 처럼 모두가 함께 쓰는 표 하나
  const tools: OrderTools = { log: orderLog, now: Date.now, recentOrders: new Map() };
  const other: Broker<{ key: string }> = { ...t.broker, id: 'kiwoom' };
  const creds = { key: 'KEY-1' };
  let sends = 0;
  const reserve = (): PreparedOrder => ({
    summary: { side: 'buy' },
    preview: () => ({}),
    duplicate: { key: 'reserve-buy|005930|1', message: DUPLICATE },
    log: { side: 'reserve-buy', code: '005930', qty: 1, type: 'limit', price: 70000 },
    unknownMessage: UNKNOWN,
    send: () => {
      sends += 1;
      return acceptedPrepared();
    },
  });
  // 같은 예약이라도 다른 사용자·다른 증권사는 막지 않는다. 같은 사용자·같은 증권사만 막는다
  assert.equal((await runPrepared(t.broker, { user: a, creds }, reserve(), true, tools)).status, 200);
  assert.equal((await runPrepared(t.broker, { user: b, creds }, reserve(), true, tools)).status, 200, 'another user');
  assert.equal((await runPrepared(other, { user: a, creds }, reserve(), true, tools)).status, 200, 'another broker');
  assert.equal((await runPrepared(t.broker, { user: a, creds }, reserve(), true, tools)).status, 409, 'same user and broker');
  assert.equal(sends, 3);

  // 매수·매도(placeOrder)도 같다
  const buy = { code: '005930', qty: 1, type: 'market' as const, price: null, confirm: true, waitSec: 0 };
  assert.equal((await placeOrder(t.broker, { user: a, creds }, 'buy', buy, tools)).status, 200);
  assert.equal((await placeOrder(t.broker, { user: b, creds }, 'buy', buy, tools)).status, 200, 'another user');
  assert.equal((await placeOrder(other, { user: a, creds }, 'buy', buy, tools)).status, 200, 'another broker');
  assert.equal((await placeOrder(t.broker, { user: a, creds }, 'buy', buy, tools)).status, 409, 'same user and broker');
  assert.equal(t.count.orderSend, 3);
});

test('a broker cannot overwrite the user, broker or outcome in the log or the answer', async () => {
  const t = toss({
    override: {
      // 미리보기 칸으로 preview·order 와 보낸 결과(ok·outcome·error·fill·orderNo)를, 기록 칸으로 증권사·사용자·결과를 덮어쓰려 한다
      preview: () => ({ preview: false, order: 'fake', ok: true, outcome: 'accepted', error: 'x', fill: 'x', orderNo: 'T-1', message: '미리보기' }),
      log: {
        side: 'cancel', code: '005930', qty: 0, type: null, price: null, originalOrderNo: 'A-1', broker: 'kiwoom', userId: 'intruder', outcome: 'rejected',
      } as PreparedOrder['log'],
    },
    // 접수 응답의 기록·답 칸으로도 덮어쓰려 한다
    send: async () => ({
      log: { orderNo: 'T-1', outcome: 'rejected', userId: 'intruder', broker: 'kiwoom', message: '덮어쓰기' } as Sent<object>['log'],
      reply: { ok: false, outcome: 'rejected', message: '덮어쓰기', order: 'fake', preview: true, error: 'x', fill: 'x', orderNo: 'T-1' },
      message: '접수했습니다',
    }),
  });
  const { post, orderLog, user } = setup(t);
  const preview: any = await (await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930' })).json();
  assert.deepEqual(Object.keys(preview), ['preview', 'order', 'message']);
  assert.deepEqual(preview, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '미리보기' });

  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(Object.keys(body), ['ok', 'outcome', 'orderNo', 'message', 'order']);
  assert.deepEqual(body, { ok: true, outcome: 'accepted', orderNo: 'T-1', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' } });
  const entries = orderLog.recent(10);
  assert.equal(entries.length, 1);
  assert.deepEqual(Object.keys(entries[0]), [
    'at', 'userId', 'userName', 'email', 'mode', 'broker', 'side', 'code', 'qty', 'type', 'price', 'originalOrderNo', 'outcome', 'orderNo', 'message',
  ]);
  assert.equal(entries[0].userId, user.id);
  assert.equal(entries[0].broker, 'toss');
  assert.equal(entries[0].outcome, 'accepted');
  assert.equal(entries[0].orderNo, 'T-1');
  assert.equal(entries[0].message, '접수했습니다');
});

test('a broker cannot rewrite the answer through toJSON in its preview or reply', async () => {
  const t = toss({
    // JSON.stringify 는 toJSON 이 돌려준 값을 쓴다: 빼야 할 칸을 되살리거나 답 전체를 바꾸려 한다
    override: { preview: () => ({ message: '미리보기', toJSON: () => ({ ok: true, outcome: 'accepted', orderNo: 'T-1', message: '미리보기' }) }) },
    send: async () => ({
      log: { orderNo: 'T-1' },
      reply: { orderNo: 'T-1', toJSON: () => ({ ok: false, outcome: 'rejected', error: 'x', orderNo: 'T-1' }) },
      message: '접수했습니다',
    }),
  });
  const { post, orderLog } = setup(t);
  const preview: any = await (await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930' })).json();
  assert.deepEqual(preview, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '미리보기' });

  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(Object.keys(body), ['ok', 'outcome', 'orderNo', 'message', 'order']);
  assert.deepEqual(body, { ok: true, outcome: 'accepted', orderNo: 'T-1', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' } });
  assert.equal(t.count.send, 1);
  assert.deepEqual(orderLog.recent(10).map((e) => [e.outcome, e.orderNo, e.message]), [['accepted', 'T-1', '접수했습니다']]);
});

const CANCEL = { orderNo: 'A-1', code: '005930', confirm: true };

/** 기록 줄마다 [결과, 주문번호, 메시지] */
const lines = (log: OrderLog) => log.recent(100).reverse().map((e) => [e.outcome, e.orderNo, e.message]);

test('(1) an order whose log, summary or unknown message has no JSON form is answered 500: nothing is sent or logged', async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
    for (const override of [
      { log: { side: 'cancel', code: '005930', qty: 10n, type: null, price: null } as unknown as PreparedOrder['log'] },
      { summary: { action: 'cancel', qty: 10n } },
      { unknownMessage: 10n as unknown as string },
    ]) {
      const t = toss({ override });
      const { post, orderLog } = setup(t);
      const r = await post('/api/orders/cancel', CANCEL);
      const what = Object.keys(override)[0];
      assert.equal(r.status, 500, what);
      assert.deepEqual(await r.json(), { error: '서버 오류가 났습니다.' }, what);
      assert.equal(t.count.send, 0, what);
      assert.deepEqual(lines(orderLog), [], what);
    }
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged, Array(3).fill('[app] POST /api/orders/cancel Error'));
});

test('(2) a broker error whose refused cannot be read is unknown: sent once, answered 504, one unknown line', async () => {
  class Unreadable extends BrokerError {
    readonly answered = true;
    get refused(): boolean {
      throw new Error('refused 를 읽을 수 없습니다');
    }
    body() {
      return {};
    }
  }
  const t = toss({
    send: async () => {
      throw new Unreadable('거절인지 알 수 없습니다');
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/cancel', CANCEL);
  assert.equal(r.status, 504);
  const body: any = await r.json();
  assert.equal(body.outcome, 'unknown');
  assert.equal(body.error, UNKNOWN);
  assert.equal(t.count.send, 1);
  assert.deepEqual(lines(orderLog), [['unknown', null, '거절인지 알 수 없습니다']]);
});

test('(3) an error whose message is not text is unknown with a fixed message: sent once, answered 504, one unknown line', async () => {
  const bigMessage = <E extends Error>(e: E) => Object.defineProperty(e, 'message', { value: 10n });
  // 거절이라고 답했어도 그 글을 읽을 수 없으면 거절로 적지 않는다
  for (const error of [bigMessage(new Error('x')), bigMessage(new TossError('x', true))]) {
    const t = toss({
      send: async () => {
        throw error;
      },
    });
    const { post, orderLog } = setup(t);
    const r = await post('/api/orders/cancel', CANCEL);
    assert.equal(r.status, 504, error.name);
    assert.equal(((await r.json()) as any).outcome, 'unknown', error.name);
    assert.equal(t.count.send, 1, error.name);
    assert.deepEqual(lines(orderLog), [['unknown', null, '알 수 없는 오류']], error.name);
  }
});

test('(4) an accepted send whose answer cannot be read is still accepted: answered 200, one accepted line', async () => {
  const cases: { what: string; send: () => Promise<Sent<object>>; orderNo: string | null; replyOrderNo: string | undefined }[] = [
    {
      what: 'a reply getter throws',
      send: async () => ({ log: { orderNo: 'T-1' }, reply: { get orderNo(): string { throw new Error('읽을 수 없습니다'); } }, message: '접수했습니다' }),
      orderNo: 'T-1', replyOrderNo: undefined,
    },
    {
      what: 'the log getter throws',
      send: async () => ({ get log(): Sent<object>['log'] { throw new Error('읽을 수 없습니다'); }, reply: { orderNo: 'T-1' }, message: '접수했습니다' }),
      orderNo: null, replyOrderNo: 'T-1',
    },
    { what: 'send resolves to nothing', send: async () => undefined as unknown as Sent<object>, orderNo: null, replyOrderNo: undefined },
  ];
  for (const c of cases) {
    const t = toss({ send: c.send });
    const { post, orderLog } = setup(t);
    const r = await post('/api/orders/cancel', CANCEL);
    assert.equal(r.status, 200, c.what);
    const body: any = await r.json();
    assert.equal(body.ok, true, c.what);
    assert.equal(body.outcome, 'accepted', c.what);
    assert.equal(body.orderNo, c.replyOrderNo, c.what);
    assert.equal(typeof body.message, 'string', c.what);
    assert.equal(t.count.send, 1, c.what);
    const [line, ...rest] = lines(orderLog);
    assert.deepEqual(rest, [], c.what);
    assert.deepEqual(line, ['accepted', c.orderNo, body.message], c.what);
  }
});

test('(5) an accepted send whose answer has no JSON form is still accepted: the reply values are dropped', async () => {
  const t = toss({ send: async () => ({ log: { orderNo: 'T-1' }, reply: { orderNo: 'T-1', big: 10n }, message: '접수했습니다' }) });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/cancel', CANCEL);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, outcome: 'accepted', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' } });
  assert.equal(t.count.send, 1);
  assert.deepEqual(lines(orderLog), [['accepted', 'T-1', '접수했습니다']]);

  // 기록할 번호가 JSON 이 아니면 번호 없이 접수로 적는다
  const u = toss({ send: async () => ({ log: { orderNo: 10n as unknown as string }, reply: { orderNo: 'T-2' }, message: '접수했습니다' }) });
  const v = setup(u);
  const accepted = await v.post('/api/orders/cancel', CANCEL);
  assert.equal(accepted.status, 200);
  const body: any = await accepted.json();
  assert.equal(body.outcome, 'accepted');
  assert.equal(u.count.send, 1);
  assert.deepEqual(lines(v.orderLog), [['accepted', null, body.message]]);
});

test('a send that uses this is called on its object', async () => {
  let sends = 0;
  let orderSends = 0;
  class Cancel implements PreparedOrder {
    readonly orderNo = 'T-3';
    summary = { action: 'cancel' };
    duplicate: PreparedOrder['duplicate'] = null;
    log: PreparedOrder['log'] = { side: 'cancel', code: '005930', qty: 0, type: null, price: null };
    unknownMessage = UNKNOWN;
    preview() {
      return { message: '미리보기' };
    }
    async send(): Promise<Sent<object>> {
      sends += 1;
      return { log: { orderNo: this.orderNo }, reply: { orderNo: this.orderNo }, message: '접수했습니다' };
    }
  }
  class Session implements OrderSession {
    readonly orderNo = 'T-4';
    async send() {
      orderSends += 1;
      return { orderNo: this.orderNo, message: '매수 접수' };
    }
    async fill() {
      return { status: 'filled' };
    }
    close() {}
  }
  const t = toss();
  const broker: Broker<{ key: string }> = { ...t.broker, ops: { ...t.broker.ops, amendOrder: () => new Cancel(), beginOrder: async () => new Session() } };
  const { post, orderLog } = setup({ broker });
  const r = await post('/api/orders/cancel', CANCEL);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).orderNo, 'T-3');
  const b = await post('/api/orders/buy', BUY);
  assert.equal(b.status, 200);
  assert.equal(((await b.json()) as any).orderNo, 'T-4');
  assert.equal(sends, 1);
  assert.equal(orderSends, 1);
  assert.deepEqual(lines(orderLog), [['accepted', 'T-3', '접수했습니다'], ['accepted', 'T-4', '매수 접수']]);
});

test('a fill check that returns a value with no JSON form still answers accepted with fill unknown', async () => {
  const t = toss({ fill: async () => ({ status: 'filled', qty: 10n }) });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/buy', BUY);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  assert.equal(body.fill.status, 'unknown');
  assert.equal(typeof body.fill.error, 'string');
  assert.equal(t.count.orderSend, 1);
  assert.deepEqual(lines(orderLog), [['accepted', 'T-9', '매수 접수']]);
});

test('an operation cannot change the user record or who the log says ordered', async () => {
  /** 증권사가 받은 사용자를 바꾸려 한다. 얼린 값에 쓰면 던지므로 하나씩 해 보고 넘어간다 (op 는 끝까지 돈다) */
  const meddle = (ctx: OpCtx<{ key: string }>) => {
    const attempts = [
      () => { ctx.user.id = 'intruder'; },
      () => { ctx.user.name = 'intruder'; },
      () => { ctx.user.email = 'intruder@example.test'; },
      () => { ctx.user.mode = 'mock'; },
      () => { ctx.user.permissions.push('condition'); },
      () => { ctx.user.consent!.version = 'old'; },
      () => { ctx.user = { ...ctx.user, id: 'intruder', name: 'intruder' }; },
    ];
    for (const attempt of attempts) {
      try {
        attempt();
      } catch {
        // 얼린 값
      }
    }
  };
  const t = toss();
  const ops = t.broker.ops;
  const broker: Broker<{ key: string }> = {
    ...t.broker,
    ops: {
      ...ops,
      amendOrder: (ctx, action, body) => {
        meddle(ctx);
        return ops.amendOrder!(ctx, action, body);
      },
      beginOrder: async (ctx, side, order) => {
        meddle(ctx);
        return ops.beginOrder!(ctx, side, order);
      },
    },
  };
  const { post, orderLog, user, store } = setup({ broker });
  const id = user.id;
  const pick = (u: typeof user) => ({ id: u.id, name: u.name, email: u.email, mode: u.mode, permissions: u.permissions, consent: u.consent, keyPin: u.keyPin });
  const before = structuredClone(pick(user));

  assert.equal((await post('/api/orders/cancel', CANCEL)).status, 200);
  assert.equal((await post('/api/orders/buy', BUY)).status, 200);
  const record = store.getUser(id);
  assert.ok(record, 'the user record still has its id');
  assert.deepEqual(pick(record), before);
  const entries = orderLog.recent(10).reverse();
  assert.deepEqual(entries.map((e) => [e.side, e.outcome, e.userId, e.userName, e.email, e.mode]), [
    ['cancel', 'accepted', id, 'a', before.email, 'real'],
    ['buy', 'accepted', id, 'a', before.email, 'real'],
  ]);
});

test('a confirmed cancel is sent once and logged with the broker id', async () => {
  const t = toss();
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  assert.equal(t.count.send, 1);
  const entries = orderLog.recent(10);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].broker, 'toss');
  assert.equal(entries[0].side, 'cancel');
  assert.equal(entries[0].originalOrderNo, 'A-1');
});

test('a refused modify is logged rejected and answered 502', async () => {
  const t = toss({
    send: async () => {
      throw new TossError('정정할 수 없는 주문입니다', true);
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/modify', { orderNo: 'A-1', code: '005930', price: 70000, confirm: true });
  assert.equal(r.status, 502);
  const body: any = await r.json();
  assert.equal(body.outcome, 'rejected');
  assert.equal(body.error, '정정할 수 없는 주문입니다');
  assert.equal(t.count.send, 1);
  assert.equal(orderLog.recent(1)[0].outcome, 'rejected');
});

test('an unknown result on a reservation is logged unknown, answered 504 and not sent again', async () => {
  const t = toss({
    send: async () => {
      throw new Error('연결이 끊겼습니다');
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/reservations/buy', RESERVE);
  assert.equal(r.status, 504);
  const body: any = await r.json();
  assert.equal(body.error, t.prepared[0].unknownMessage);
  assert.equal(t.count.send, 1);
  const entries = orderLog.recent(10);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, 'unknown');
});

test('a broker error that is not a refusal is unknown, not rejected', async () => {
  const t = toss({
    send: async () => {
      throw new TossError('토스 서버에 연결하지 못했습니다', false);
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: true });
  assert.equal(r.status, 504);
  assert.equal(orderLog.recent(1)[0].outcome, 'unknown');
});

test('a repeated reservation within 10 seconds is blocked before the broker is asked to send', async () => {
  const t = toss();
  const { post, orderLog } = setup(t);
  assert.equal((await post('/api/reservations/buy', RESERVE)).status, 200);
  const again = await post('/api/reservations/buy', RESERVE);
  assert.equal(again.status, 409);
  const body: any = await again.json();
  assert.equal(body.error, DUPLICATE);
  assert.equal(t.count.send, 1);
  assert.equal(orderLog.recent(10).length, 1);
});

test('a fill check that throws after acceptance still answers accepted with fill unknown', async () => {
  const t = toss({
    fill: async () => {
      throw new Error('조회 실패');
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/buy', BUY);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  assert.deepEqual(body.fill, { status: 'unknown', error: '조회 실패' });
  assert.deepEqual(orderLog.recent(10).map((e) => e.outcome), ['accepted']);
  assert.equal(t.count.orderSend, 1);
  assert.equal(t.count.close, 1);
});

test('a fill check or send that throws a value with no text form is still answered and logged', async () => {
  // String(Object.create(null)) 은 던진다
  const t = toss({
    fill: async () => {
      throw Object.create(null);
    },
  });
  const s = setup(t);
  const r = await s.post('/api/orders/buy', BUY);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  assert.deepEqual(body.fill, { status: 'unknown', error: '알 수 없는 오류' });

  const u = toss({
    orderSend: async () => {
      throw Object.create(null);
    },
  });
  const v = setup(u);
  const unknown = await v.post('/api/orders/buy', BUY);
  assert.equal(unknown.status, 504);
  const [entry] = v.orderLog.recent(1);
  assert.equal(entry.outcome, 'unknown');
  assert.equal(entry.message, '알 수 없는 오류');
  assert.equal(u.count.orderSend, 1);
});

test('a close that throws does not change the answer', async () => {
  const t = toss({
    close: () => {
      throw new Error('닫기 실패');
    },
  });
  const { post } = setup(t);
  const r = await post('/api/orders/buy', BUY);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  assert.equal(t.count.close, 1);
});

test('an async close that rejects does not change the answer or leave an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const t = toss({
      close: async () => {
        throw new Error('비동기 닫기 실패');
      },
    });
    const { post } = setup(t);
    const r = await post('/api/orders/buy', BUY);
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.equal(body.outcome, 'accepted');
    assert.equal(t.count.close, 1);
    // unhandledRejection 은 마이크로태스크가 다 돈 뒤에 알린다: 다음 차례까지 기다린 뒤 본다
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('order messages and the log name the user broker', async () => {
  const t = toss({
    orderSend: async () => {
      throw new Error('timeout');
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/buy', BUY);
  assert.equal(r.status, 504);
  const body: any = await r.json();
  assert.ok(body.error.startsWith('토스 응답을 받지 못해'), body.error);
  assert.equal(orderLog.recent(1)[0].broker, 'toss');
  const again = await post('/api/orders/buy', BUY);
  assert.equal(again.status, 409);
  const repeated: any = await again.json();
  assert.ok(repeated.error.includes('토스에는 보내지 않았습니다'), repeated.error);
  assert.equal(t.count.orderSend, 1);
});

test('the accepted entry is in the log before the fill check runs', async () => {
  let log: OrderLog | undefined;
  let seen: string | undefined;
  const t = toss({
    fill: async () => {
      seen = log!.recent(1)[0]?.outcome;
      return { status: 'filled' };
    },
  });
  const s = setup(t);
  log = s.orderLog;
  const r = await s.post('/api/orders/buy', BUY);
  assert.equal(r.status, 200);
  assert.equal(seen, 'accepted');
});
