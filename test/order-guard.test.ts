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
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { KIWOOM_ONBOARDING } from '../src/brokers/kiwoom/onboarding.ts';
import { currentConsent, ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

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
/** 주문 미리보기·결과 끝에 공통 코드가 붙이는 증권사 칸 */
const TOSS_KEYS = { broker: 'toss', brokerName: '토스증권' } as const;
const DUPLICATE = '같은 예약을 10초 안에 다시 보내서 막았습니다. 토스에는 보내지 않았습니다.';

interface Script {
  /** 취소·정정·예약·예약 취소의 send */
  send?: () => Promise<Sent<object>>;
  /** 만든 PreparedOrder 에 마지막으로 덮어쓸 칸 */
  override?: Partial<PreparedOrder>;
  /** 증권사가 PreparedOrder 를 만들기 전에 받은 본문을 고쳐 쓴다 */
  editBody?: (body: Record<string, unknown>) => void;
  /** 매수·매도: beginOrder 가 세션을 돌려주기 전에 (증권사 기다림 중) */
  begin?: () => void;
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
    ...KIWOOM_ONBOARDING,
    parseCreds: ([key]) => ({ key: key! }),
    fingerprint: (creds) => `toss:${creds.key}`,
    prove: async () => {},
    dropUser: () => {},
    features: { ...off, order: true, amend: true, reservations: true },
    ops: {
      beginOrder: async () => {
        count.begin += 1;
        script.begin?.();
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
  store.updateUser(user.id, { consent: { ...currentConsent(), broker: 'toss' }, keyPin: t.broker.fingerprint(t.broker.parseCreds(['KEY-1', 'SECRET-1'])) });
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
  assert.deepEqual(body, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '아직 보내지 않았습니다.', ...TOSS_KEYS });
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
  const direct = await runPrepared(t.broker, { user, creds: { key: 'KEY-1' } }, p, false, tools, () => {});
  assert.deepEqual(direct, { status: 200, body: { preview: true, order: { action: 'cancel' }, message: '미리보기', ...TOSS_KEYS } });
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
  /** 사용자가 그대로라는 확인 (라우트가 주는 것 대신) */
  const same = () => {};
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
  assert.equal((await runPrepared(t.broker, { user: a, creds }, reserve(), true, tools, same)).status, 200);
  assert.equal((await runPrepared(t.broker, { user: b, creds }, reserve(), true, tools, same)).status, 200, 'another user');
  assert.equal((await runPrepared(other, { user: a, creds }, reserve(), true, tools, same)).status, 200, 'another broker');
  assert.equal((await runPrepared(t.broker, { user: a, creds }, reserve(), true, tools, same)).status, 409, 'same user and broker');
  assert.equal(sends, 3);

  // 매수·매도(placeOrder)도 같다
  const buy = { code: '005930', qty: 1, type: 'market' as const, price: null, confirm: true, waitSec: 0, confirmHighValue: false };
  assert.equal((await placeOrder(t.broker, { user: a, creds }, 'buy', buy, tools, same)).status, 200);
  assert.equal((await placeOrder(t.broker, { user: b, creds }, 'buy', buy, tools, same)).status, 200, 'another user');
  assert.equal((await placeOrder(other, { user: a, creds }, 'buy', buy, tools, same)).status, 200, 'another broker');
  assert.equal((await placeOrder(t.broker, { user: a, creds }, 'buy', buy, tools, same)).status, 409, 'same user and broker');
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
  assert.deepEqual(Object.keys(preview), ['preview', 'order', 'message', 'broker', 'brokerName']);
  assert.deepEqual(preview, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '미리보기', ...TOSS_KEYS });

  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(Object.keys(body), ['ok', 'outcome', 'orderNo', 'message', 'order', 'broker', 'brokerName']);
  assert.deepEqual(body, { ok: true, outcome: 'accepted', orderNo: 'T-1', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' }, ...TOSS_KEYS });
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
  assert.deepEqual(preview, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '미리보기', ...TOSS_KEYS });

  const r = await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(Object.keys(body), ['ok', 'outcome', 'orderNo', 'message', 'order', 'broker', 'brokerName']);
  assert.deepEqual(body, { ok: true, outcome: 'accepted', orderNo: 'T-1', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' }, ...TOSS_KEYS });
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

test('(2) a broker error whose refused cannot be read is unknown: sent once, answered 500, one unknown line', async () => {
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
  assert.equal(r.status, 500);
  const body: any = await r.json();
  assert.equal(body.outcome, 'unknown');
  assert.equal(body.error, UNKNOWN);
  assert.equal(t.count.send, 1);
  assert.deepEqual(lines(orderLog), [['unknown', null, '거절인지 알 수 없습니다']]);
});

test('(3) an error whose message is not text is unknown with a fixed message: sent once, answered 500, one unknown line', async () => {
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
    assert.equal(r.status, 500, error.name);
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
  assert.deepEqual(await r.json(), { ok: true, outcome: 'accepted', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' }, ...TOSS_KEYS });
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

test('a refused modify is logged rejected and answered 422', async () => {
  const t = toss({
    send: async () => {
      throw new TossError('정정할 수 없는 주문입니다', true);
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/orders/modify', { orderNo: 'A-1', code: '005930', price: 70000, confirm: true });
  assert.equal(r.status, 422);
  const body: any = await r.json();
  assert.equal(body.outcome, 'rejected');
  assert.equal(body.error, '정정할 수 없는 주문입니다');
  assert.equal(t.count.send, 1);
  assert.equal(orderLog.recent(1)[0].outcome, 'rejected');
});

test('an unknown result on a reservation is logged unknown, answered 500 and not sent again', async () => {
  const t = toss({
    send: async () => {
      throw new Error('연결이 끊겼습니다');
    },
  });
  const { post, orderLog } = setup(t);
  const r = await post('/api/reservations/buy', RESERVE);
  assert.equal(r.status, 500);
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
  assert.equal(r.status, 500);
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
  assert.equal(unknown.status, 500);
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
  assert.equal(r.status, 500);
  const body: any = await r.json();
  assert.ok(body.error.startsWith('토스 응답을 받지 못해'), body.error);
  assert.equal(orderLog.recent(1)[0].broker, 'toss');
  const again = await post('/api/orders/buy', BUY);
  assert.equal(again.status, 409);
  const repeated: any = await again.json();
  assert.ok(repeated.error.includes('토스에는 보내지 않았습니다'), repeated.error);
  assert.equal(t.count.orderSend, 1);
});

test('order previews and results carry broker and brokerName from the port, after their other keys', async () => {
  const t = toss();
  const { post } = setup(t);
  const read = async (path: string, body: unknown) => {
    const r = await post(path, body);
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const tail = (b: Record<string, unknown>) => Object.keys(b).slice(-2);
  const { confirm: _confirm, ...preview } = BUY;
  const cases: [string, unknown, number, string[]][] = [
    ['/api/orders/buy', preview, 200, ['preview', 'order', 'typeName', 'message', 'broker', 'brokerName']],
    ['/api/orders/buy', BUY, 200, ['ok', 'outcome', 'orderNo', 'message', 'order', 'fill', 'broker', 'brokerName']],
    ['/api/orders/cancel', { orderNo: 'A-1', code: '005930' }, 200, ['preview', 'order', 'message', 'broker', 'brokerName']],
    ['/api/orders/cancel', CANCEL, 200, ['ok', 'outcome', 'orderNo', 'message', 'order', 'broker', 'brokerName']],
    ['/api/reservations/cancel', CANCEL_RESERVATION, 200, ['preview', 'order', 'message', 'broker', 'brokerName']],
  ];
  for (const [path, body, status, keys] of cases) {
    const r = await read(path, body);
    assert.equal(r.status, status, path);
    assert.deepEqual(Object.keys(r.body), keys, path);
    assert.deepEqual([r.body.broker, r.body.brokerName], ['toss', '토스증권'], path);
  }

  // 거절·알 수 없음도 끝에 같은 두 칸
  const refused = toss({ orderSend: async () => { throw new TossError('주문가능금액이 부족합니다', true); } });
  const rej = await setup(refused).post('/api/orders/buy', BUY);
  const rejBody = (await rej.json()) as Record<string, unknown>;
  assert.deepEqual([rej.status, Object.keys(rejBody)], [422, ['ok', 'outcome', 'error', 'order', 'broker', 'brokerName']]);
  const lost = toss({ send: async () => { throw new Error('연결이 끊겼습니다'); } });
  const unk = await setup(lost).post('/api/orders/cancel', CANCEL);
  const unkBody = (await unk.json()) as Record<string, unknown>;
  assert.deepEqual([unk.status, unkBody.outcome, tail(unkBody), unkBody.broker, unkBody.brokerName], [500, 'unknown', ['broker', 'brokerName'], 'toss', '토스증권']);

  // 같은 주문 막기(409)는 결과가 아니라 그대로
  const again = await post('/api/orders/buy', BUY);
  assert.equal(again.status, 409);
  assert.deepEqual(Object.keys((await again.json()) as object), ['ok', 'error', 'order']);
});

test('a broker op cannot overwrite broker or brokerName through its preview or its reply', async () => {
  const t = toss({
    override: { preview: () => ({ broker: 'kiwoom', brokerName: '키움증권', message: '미리보기' }) },
    send: async () => ({ log: { orderNo: 'T-1' }, reply: { orderNo: 'T-1', broker: 'kiwoom', brokerName: '키움증권' }, message: '접수했습니다' }),
  });
  const { post } = setup(t);
  const preview: any = await (await post('/api/orders/cancel', { orderNo: 'A-1', code: '005930' })).json();
  assert.deepEqual(preview, { preview: true, order: { action: 'cancel', orderNo: 'A-1' }, message: '미리보기', broker: 'toss', brokerName: '토스증권' });
  const r = await post('/api/orders/cancel', CANCEL);
  assert.deepEqual(await r.json(), {
    ok: true, outcome: 'accepted', orderNo: 'T-1', message: '접수했습니다', order: { action: 'cancel', orderNo: 'A-1' }, broker: 'toss', brokerName: '토스증권',
  });
});

test('a buy or sell preview of a broker without mock trading says every order is real; one with mock keeps the old text', async () => {
  const BASE = '아직 주문하지 않았습니다. 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.';
  const t = toss();
  const { post } = setup(t);
  const { confirm: _confirm, ...preview } = BUY;
  const real: any = await (await post('/api/orders/sell', preview)).json();
  assert.equal(real.message, `${BASE} 토스에는 모의투자가 없어 모든 주문이 실제 주문입니다.`);
  const both = setup({ broker: { ...t.broker, modes: ['mock', 'real'] } });
  const mock: any = await (await both.post('/api/orders/sell', preview)).json();
  assert.equal(mock.message, BASE);
  assert.equal(t.count.orderSend, 0);
});

test('confirmHighValue is read like confirm: only true is true, a non-boolean is 400, and it reaches the broker op', async () => {
  const seen: unknown[] = [];
  const t = toss();
  const broker: Broker<{ key: string }> = {
    ...t.broker,
    ops: { ...t.broker.ops, beginOrder: async (ctx, side, order) => { seen.push(order.confirmHighValue); return t.broker.ops.beginOrder!(ctx, side, order); } },
  };
  const { post } = setup({ broker });
  for (const [extra, want] of [[{}, false], [{ confirmHighValue: false }, false], [{ confirmHighValue: true }, true]] as const) {
    assert.equal((await post('/api/orders/buy', { ...BUY, qty: seen.length + 1, ...extra })).status, 200, JSON.stringify(extra));
    assert.equal(seen.at(-1), want, JSON.stringify(extra));
  }
  for (const bad of ['true', 1, null]) {
    const r = await post('/api/orders/buy', { ...BUY, qty: 9, confirmHighValue: bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.deepEqual(await r.json(), { error: 'confirmHighValue 는 true 또는 false 입니다.' });
  }
  assert.equal(t.count.orderSend, 3);
});

test('Kiwoom order previews and results carry broker kiwoom and 키움증권 after their other keys; confirmHighValue is accepted and ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-guard-kiwoom-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), fillCheckWaitsMs: [0] }), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: 'k', mode: 'mock', permissions: ['buy', 'sell'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent(), keyPin: keyFingerprint('KIWOOM-APP-KEY') });
  const post = async (path: string, body: unknown) => {
    const r = await app.request(path, {
      method: 'POST', headers: { authorization: `Bearer ${token}.KIWOOM-APP-KEY.KIWOOM-SECRET`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as any };
  };
  const brokerKeys = { broker: 'kiwoom', brokerName: '키움증권' };
  const order = { side: 'buy', code: '005930', qty: 1, type: 'market', price: null, mode: 'mock' };

  assert.deepEqual(await post('/api/orders/buy', { code: '005930', qty: 1, type: 'market' }), {
    status: 200,
    body: {
      preview: true, order, typeName: '시장가',
      message: '아직 주문하지 않았습니다. 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.', ...brokerKeys,
    },
  });
  fake.reply('/api/dostk/ordr', { body: { return_code: 0, return_msg: '매수주문이 완료되었습니다', ord_no: '0000123' } });
  const accepted = await post('/api/orders/buy', { code: '005930', qty: 1, type: 'market', confirm: true, confirmHighValue: true });
  assert.equal(accepted.status, 200);
  assert.deepEqual(Object.keys(accepted.body), ['ok', 'outcome', 'orderNo', 'message', 'order', 'fill', 'broker', 'brokerName']);
  assert.deepEqual(
    [accepted.body.ok, accepted.body.outcome, accepted.body.orderNo, accepted.body.message, accepted.body.order, accepted.body.broker, accepted.body.brokerName],
    [true, 'accepted', '0000123', '매수주문이 완료되었습니다', order, 'kiwoom', '키움증권'],
  );
  const ordr = fake.apiCalls().filter((c) => c.headers['api-id'] === 'kt10000');
  assert.deepEqual(ordr.map((c) => c.body), [{ dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: '1', ord_uv: '', trde_tp: '3' }], 'confirmHighValue is not sent to Kiwoom');

  fake.reply('/api/dostk/ordr', { body: { return_code: 20, return_msg: '주문가능금액이 부족합니다' } });
  const refused = await post('/api/orders/sell', { code: '005930', qty: 2, type: 'market', confirm: true });
  assert.equal(refused.status, 422);
  assert.deepEqual(Object.keys(refused.body), ['ok', 'outcome', 'error', 'order', 'broker', 'brokerName']);

  const cancel = { orderNo: '0000123', code: '005930' };
  assert.deepEqual(await post('/api/orders/cancel', cancel), {
    status: 200,
    body: {
      preview: true, order: { action: 'cancel', orderNo: '0000123', code: '005930', qty: 0, price: null, mode: 'mock' },
      message: '아직 취소하지 않았습니다 (qty 0 = 남은 수량 전부). 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.', ...brokerKeys,
    },
  });
  fake.reply('/api/dostk/ordr', { body: { return_code: 0, return_msg: '취소주문이 완료되었습니다', ord_no: '0000124' } });
  assert.deepEqual(await post('/api/orders/cancel', { ...cancel, confirm: true }), {
    status: 200,
    body: {
      ok: true, outcome: 'accepted', orderNo: '0000124', message: '취소주문이 완료되었습니다',
      order: { action: 'cancel', orderNo: '0000123', code: '005930', qty: 0, price: null, mode: 'mock' }, ...brokerKeys,
    },
  });
  // 기록 줄에는 broker 만 (brokerName 은 답에만)
  assert.ok(orderLog.recent(10).every((e) => e.broker === 'kiwoom' && !('brokerName' in e)));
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

// ── 보내기 직전에 사용자를 다시 본다 (증권사를 기다리는 사이 정지·증권사 변경) ──────────

const ORDER_KINDS = [
  { name: 'buy', path: '/api/orders/buy', body: BUY },
  { name: 'sell', path: '/api/orders/sell', body: BUY },
  { name: 'cancel', path: '/api/orders/cancel', body: { orderNo: 'A-1', code: '005930', confirm: true } },
  { name: 'modify', path: '/api/orders/modify', body: { orderNo: 'A-1', code: '005930', confirm: true } },
  { name: 'reserve', path: '/api/reservations/buy', body: RESERVE },
  { name: 'reserve-cancel', path: '/api/reservations/cancel', body: { seq: '7', confirm: true } },
] as const;

/** 증권사 기능을 기다리는 사이 change 를 하고, 보낼 차례에 그 요청이 어떻게 끝나는지 */
async function changedDuringOp(kind: (typeof ORDER_KINDS)[number], change: (s: ReturnType<typeof setup>) => void) {
  let s!: ReturnType<typeof setup>;
  const hook = () => change(s);
  const t = toss(kind.name === 'buy' || kind.name === 'sell' ? { begin: hook } : { editBody: hook });
  s = setup(t);
  const r = await s.post(kind.path, kind.body);
  return { r, t, s };
}

test('an order whose user is suspended while the broker op is awaited is not sent and not logged, and gets the suspended answer a new request would get (403)', async () => {
  for (const kind of ORDER_KINDS) {
    const { r, t, s } = await changedDuringOp(kind, (x) => x.store.updateUser(x.user.id, { status: 'suspended' }));
    assert.equal(r.status, 403, kind.name);
    assert.deepEqual(await r.json(), { error: '사용이 정지된 계정입니다. 운영자에게 문의하세요.' }, kind.name);
    assert.equal(t.count.orderSend + t.count.send, 0, `${kind.name}: nothing sent`);
    assert.equal(s.orderLog.recent(10).length, 0, `${kind.name}: no log line`);
    if (kind.name === 'buy' || kind.name === 'sell') assert.equal(t.count.close, 1, `${kind.name}: the session is closed`);
  }
});

test('an order whose user is switched to another broker while the broker op is awaited is not sent and not logged, and gets the dead-token answer (401)', async () => {
  for (const kind of ORDER_KINDS) {
    const { r, t, s } = await changedDuringOp(kind, (x) => x.store.switchBroker(x.user.id, 'kiwoom', 'real', ['buy', 'sell']));
    assert.equal(r.status, 401, kind.name);
    assert.deepEqual(await r.json(), { error: '접속 토큰이 없거나 올바르지 않습니다.' }, kind.name);
    assert.equal(t.count.orderSend + t.count.send, 0, `${kind.name}: nothing sent`);
    assert.equal(s.orderLog.recent(10).length, 0, `${kind.name}: no log line`);
  }
});

test('an order whose access token is reissued while the broker op is awaited is not sent and not logged (401)', async () => {
  for (const kind of ORDER_KINDS) {
    const { r, t, s } = await changedDuringOp(kind, (x) => x.store.issueToken(x.user.id));
    assert.equal(r.status, 401, kind.name);
    assert.deepEqual(await r.json(), { error: '접속 토큰이 없거나 올바르지 않습니다.' }, kind.name);
    assert.equal(t.count.orderSend + t.count.send, 0, `${kind.name}: nothing sent`);
    assert.equal(s.orderLog.recent(10).length, 0, `${kind.name}: no log line`);
  }
});

test('a prepared order blocked because its user changed records no duplicate key, and a changed user gets 401/403 rather than the 409 duplicate answer', async () => {
  // 정지된 사이 막힌 예약: 다시 사용 중이 되어 같은 예약을 곧바로 보내면 409 가 아니라 보낸다
  let suspendOnce = true;
  let s!: ReturnType<typeof setup>;
  const t = toss({
    editBody: () => {
      if (!suspendOnce) return;
      suspendOnce = false;
      s.store.updateUser(s.user.id, { status: 'suspended' });
    },
  });
  s = setup(t);
  assert.equal((await s.post('/api/reservations/buy', RESERVE)).status, 403);
  s.store.updateUser(s.user.id, { status: 'active' });
  const retry = await s.post('/api/reservations/buy', RESERVE);
  assert.equal(retry.status, 200, 'the blocked order left no duplicate key');
  assert.equal(t.count.send, 1);

  // 같은 예약을 한 번 보낸 뒤, 다음 같은 예약을 기다리는 사이 정지·재발급되면 409 가 아니라 새 요청의 답
  for (const [change, status] of [
    [(x: ReturnType<typeof setup>) => x.store.updateUser(x.user.id, { status: 'suspended' }), 403],
    [(x: ReturnType<typeof setup>) => { x.store.issueToken(x.user.id); }, 401],
  ] as const) {
    let armed = false;
    let s2!: ReturnType<typeof setup>;
    const t2 = toss({ editBody: () => { if (armed) change(s2); } });
    s2 = setup(t2);
    assert.equal((await s2.post('/api/reservations/buy', RESERVE)).status, 200);
    armed = true;
    const r = await s2.post('/api/reservations/buy', RESERVE);
    assert.equal(r.status, status);
    assert.equal(t2.count.send, 1, 'sent once only');
    assert.equal(s2.orderLog.recent(10).length, 1, 'only the first one is logged');
  }
});

test('an order whose access token is reissued right after the key proof, before the request re-reads its user, is not sent (the check uses the token the request authenticated with)', async () => {
  for (const kind of ORDER_KINDS) {
    const t = toss();
    const s = setup(t);
    s.store.updateUser(s.user.id, { keyPin: null }); // 이 요청이 키를 증명하고 묶는다
    const updateUser = s.store.updateUser.bind(s.store);
    s.store.updateUser = ((id, patch) => {
      const u = updateUser(id, patch);
      if (patch.keyPin) s.store.issueToken(id); // 묶은 바로 뒤 (증명 확인 다음, 미들웨어가 다시 읽기 전) 재발급
      return u;
    }) as typeof s.store.updateUser;
    const r = await s.post(kind.path, kind.body);
    assert.equal(r.status, 401, kind.name);
    assert.deepEqual(await r.json(), { error: '접속 토큰이 없거나 올바르지 않습니다.' }, kind.name);
    assert.equal(t.count.orderSend + t.count.send, 0, `${kind.name}: nothing sent`);
    assert.equal(s.orderLog.recent(10).length, 0, `${kind.name}: no log line`);
  }
});
