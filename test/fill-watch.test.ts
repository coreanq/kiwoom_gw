/** 주문 뒤 실시간 00(주문체결)으로 체결을 기다린다 (요청 하나 안에서). 가짜 소켓·가짜 키움으로, 시간은 짧게 줄여서 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { parseFillEvent } from '../src/brokers/kiwoom/fill-watch.ts';
import { SocketTimeout, type Socket } from '../src/brokers/kiwoom/socket.ts';
import { KiwoomError } from '../src/brokers/kiwoom/errors.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

type Msg = Record<string, unknown>;

class FakeSock implements Socket {
  sent: Msg[] = [];
  closed = false;
  private inbox: unknown[] = [];
  private failure: Error | null = null;
  private waiter: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private readonly server: FakeServer;

  constructor(server: FakeServer) {
    this.server = server;
  }

  send(m: unknown): void {
    this.sent.push(m as Msg);
    this.server.onSend(this, m as Msg);
  }

  next(ms: number): Promise<unknown> {
    if (this.inbox.length > 0) return Promise.resolve(this.inbox.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new SocketTimeout());
      }, ms);
      this.waiter = { resolve, reject, timer };
    });
  }

  close(): void {
    this.closed = true;
  }

  push(m: unknown): void {
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      const w = this.waiter;
      this.waiter = null;
      w.resolve(m);
    } else this.inbox.push(m);
  }

  fail(e: Error): void {
    this.failure = e;
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      const w = this.waiter;
      this.waiter = null;
      w.reject(e);
    }
  }

  trnms(): string[] {
    return this.sent.map((m) => String(m.trnm));
  }
}

/**
 * 가짜들의 지연 (늦은 REG 답, 느린 open, 느린 조회·토큰). 시간을 재는 테스트는 이 지연을 길게 잡아 여유를 두므로,
 * 끝난 뒤 clear 로 남은 지연을 지운다 (늦게 끝나는 가짜가 다음 테스트나 프로세스를 붙잡지 않게).
 * flush 는 남은 지연을 지금 끝낸다 (늦게 열린 소켓이 닫히는지 볼 때 기다리지 않게)
 */
class Delays {
  private pending = new Map<NodeJS.Timeout, () => void>();

  after(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.pending.delete(timer);
      fn();
    }, ms);
    this.pending.set(timer, fn);
  }

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => this.after(ms, resolve));
  }

  flush(): void {
    const fns = [...this.pending.values()];
    this.clear();
    for (const fn of fns) fn();
  }

  clear(): void {
    for (const timer of this.pending.keys()) clearTimeout(timer);
    this.pending.clear();
  }
}

class FakeServer {
  sockets: FakeSock[] = [];
  /** REG 응답을 이만큼 늦게 */
  regDelayMs = 0;
  /** open 이 실패 */
  openError: Error | null = null;
  /** open 이 이만큼 늦게 끝남 */
  openDelayMs = 0;
  readonly delays: Delays;

  constructor(delays: Delays) {
    this.delays = delays;
  }

  open = async (): Promise<Socket> => {
    if (this.openError) throw this.openError;
    const s = new FakeSock(this);
    this.sockets.push(s);
    if (this.openDelayMs) await this.delays.wait(this.openDelayMs);
    return s;
  };

  onSend(s: FakeSock, m: Msg): void {
    switch (m.trnm) {
      case 'LOGIN':
        s.push({ trnm: 'LOGIN', return_code: 0, return_msg: '' });
        break;
      case 'REG': {
        const reply = { trnm: 'REG', return_code: 0, return_msg: '' };
        if (this.regDelayMs) this.delays.after(this.regDelayMs, () => s.push(reply));
        else s.push(reply);
        break;
      }
      case 'REMOVE':
        s.push({ trnm: 'REMOVE', return_code: 0, return_msg: '' });
        break;
    }
  }

  get sock(): FakeSock {
    return this.sockets[0];
  }
}

/** 실시간 00 한 프레임 */
const real = (...values: Array<Record<string, string>>) => ({
  trnm: 'REAL',
  data: values.map((v) => ({ type: '00', name: '주문체결', item: '005930', values: v })),
});

const event = (orderNo: string, state: string, orderQty: number, remaining: number, extra: Record<string, string> = {}) => ({
  '9201': '1234567890', '9203': orderNo, '9001': 'A005930', '913': state, '900': String(orderQty), '902': String(remaining),
  '911': String(orderQty - remaining), '910': orderQty - remaining > 0 ? '71000' : '', ...extra,
});

const ok = (body: Record<string, unknown>) => ({ body: { return_code: 0, return_msg: '', ...body } });

const REG = { trnm: 'REG', grp_no: '1', refresh: '1', data: [{ item: [''], type: ['00'] }] };
const REMOVE = { trnm: 'REMOVE', grp_no: '1', data: [{ item: [''], type: ['00'] }] };

/**
 * unpinned: 키가 아직 안 묶인 사용자 (첫 요청의 묶기가 키움 토큰 발급으로 키를 증명한다).
 * secondMs: waitSec 1초의 길이 (기본 10ms). 시간을 재는 테스트는 길게 잡아, 고장 났을 때의 시간이 한도에서 멀게 한다
 */
function setup(opts: { checkWaits?: number[]; budgetMs?: number; pollMs?: number; secondMs?: number; unpinned?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-fill-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const delays = new Delays();
  const server = new FakeServer(delays);
  /** 키움이 주문(kt10000/kt10001)을 받기 직전·답한 직후에 부른다. tokenDelayMs: 토큰 발급(묶기의 키 증명)을 늦춘다 */
  const hooks = { beforeOrder: null as null | (() => void), afterOrder: null as null | (() => void), lookupDelayMs: 0, tokenDelayMs: 0 };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const isOrder = String(input).endsWith('/api/dostk/ordr');
    if (isOrder) hooks.beforeOrder?.();
    if (hooks.tokenDelayMs && String(input).endsWith('/oauth2/token')) await delays.wait(hooks.tokenDelayMs);
    if (hooks.lookupDelayMs && String(input).endsWith('/api/dostk/acnt')) await delays.wait(hooks.lookupDelayMs);
    const res = await fake.fetch(input, init);
    if (isOrder) hooks.afterOrder?.();
    return res;
  };
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store,
    brokers: kiwoomOnly({
      client: new KiwoomClient(ENDPOINTS, fetch, { openSocket: server.open }),
      fillCheckWaitsMs: opts.checkWaits ?? [0],
      fillWaitTiming: { setupMs: 150, secondMs: opts.secondMs ?? 10, pollMs: opts.pollMs ?? 0, ...(opts.budgetMs === undefined ? {} : { budgetMs: opts.budgetMs }) },
    }),
    orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions: ['buy', 'sell'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  // 보통은 키가 이미 묶인 사용자 (처음 묶기는 binding.test.ts)
  if (!opts.unpinned) store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') });
  const post = async (path: string, body: unknown) => {
    const r = await app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}.APPKEY-1.SECRET-1`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as any };
  };
  const ordrCalls = () => fake.apiCalls().filter((c) => c.url.endsWith('/api/dostk/ordr'));
  const apiIds = () => fake.apiCalls().map((c) => c.headers['api-id']);
  return { fake, server, hooks, delays, post, ordrCalls, apiIds, orderLog };
}

// 시간을 재는 테스트의 한도: 정상일 때 걸리는 시간보다 1초 넘게 넉넉하고 (전체 테스트를 함께 돌리면 이벤트 루프가 밀린다),
// 고장 났을 때 걸리는 가장 짧은 시간보다는 확실히 짧게. 그래서 겨루는 쪽(늦은 답·느린 open·느린 조회)을 길게 잡는다

const market = (extra: Record<string, unknown> = {}) => ({ code: '005930', qty: 2, type: 'market', confirm: true, waitSec: 20, ...extra });

/** 소켓은 REG 했으면 REMOVE 하고, 어느 경우든 닫혀 있다 */
function assertClosed(server: FakeServer) {
  for (const s of server.sockets) {
    assert.ok(s.closed, 'socket closed');
    if (s.trnms().includes('REG')) assert.deepEqual(s.sent.at(-1), REMOVE, 'REMOVE sent before closing');
  }
}

// ── 00 필드 읽기 ─────────────────────────────────────────

test('parseFillEvent reads the 00 fields', () => {
  const e = parseFillEvent({ '9203': '0000123', '913': '체결', '900': '2', '902': '0', '911': '2', '910': '71000' });
  assert.equal(e.orderNo, '123');
  assert.equal(e.state, '체결');
  assert.equal(e.orderQty, 2);
  assert.equal(e.filledQty, 2);
  assert.equal(e.remainingQty, 0);
  assert.equal(e.filledPrice, 71000);
  assert.equal(e.reason, '');
});

test('filled quantity comes from order minus remaining', () => {
  const e = parseFillEvent({ '9203': '0000123', '913': '체결', '900': '5', '902': '2', '911': '1', '910': '71000' });
  assert.equal(e.filledQty, 3);
  assert.equal(e.remainingQty, 2);
});

// ── 주문과 함께 ─────────────────────────────────────────

test('realtime fill is reported', async () => {
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123', return_msg: '매수주문이 완료되었습니다' }));
  hooks.afterOrder = () => setTimeout(() => {
    server.sock.push({ trnm: 'PING' });
    server.sock.push(real(event('0000123', '접수', 2, 2)));
    server.sock.push(real(event('0000123', '체결', 2, 0)));
  }, 5);
  const r = await post('/api/orders/buy', market());
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome, 'accepted');
  assert.equal(r.body.orderNo, '0000123');
  assert.equal(r.body.fill.status, 'filled');
  assert.equal(r.body.fill.source, 'realtime');
  assert.equal(r.body.fill.filledQty, 2);
  assert.equal(r.body.fill.remainingQty, 0);
  assert.equal(r.body.fill.filledPrice, 71000);
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000'], 'no polling when realtime answered');
  assert.equal(server.sockets.length, 1);
  assert.deepEqual(server.sock.sent.slice(0, 2), [{ trnm: 'LOGIN', token: server.sock.sent[0].token }, REG]);
  assert.ok(server.sock.sent.some((m) => m.trnm === 'PING'), 'PING is answered while waiting');
  assertClosed(server);
});

test('events for other orders are ignored', async () => {
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  hooks.afterOrder = () => setTimeout(() => server.sock.push(real(event('0000999', '체결', 2, 0))), 5);
  const r = await post('/api/orders/buy', market({ waitSec: 3 }));
  assert.equal(r.status, 200);
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(r.body.fill.status, 'notFound');
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075', 'ka10076']);
  assertClosed(server);
});

test('a fill that arrives before the order reply is not missed', async () => {
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  // 키움이 주문 응답을 주기 전에 실시간 00 이 먼저 온다 (시장가)
  hooks.beforeOrder = () => server.sock.push(real(event('0000123', '접수', 2, 2), event('0000123', '체결', 2, 0)));
  const r = await post('/api/orders/buy', market());
  assert.equal(r.status, 200);
  assert.equal(r.body.fill.status, 'filled');
  assert.equal(r.body.fill.source, 'realtime');
  assert.equal(r.body.fill.filledQty, 2);
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000']);
  assertClosed(server);
});

test('no matching event polls once', async () => {
  const { server, fake, post, ordrCalls, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  fake.reply('/api/dostk/acnt', ok({ oso: [{ ord_no: '0000123', stk_cd: '005930', ord_qty: '2', oso_qty: '2', cntr_qty: '0', io_tp_nm: '+매수' }] }));
  const r = await post('/api/orders/buy', market({ waitSec: 2 }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.fill, { status: 'open', filledQty: 0, remainingQty: 2, filledPrice: null, source: 'poll' });
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075'], 'exactly one orderStatus look');
  assertClosed(server);
});

test('slow setup falls back', async (t) => {
  const { server, fake, post, ordrCalls, delays } = setup();
  t.after(() => delays.clear());
  server.regDelayMs = 3000; // 준비 한도(테스트 150ms, 실제 3초)를 한참 넘김
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const started = Date.now();
  const r = await post('/api/orders/buy', market());
  assert.equal(r.status, 200);
  // 정상: 준비 한도 150ms 뒤 주문·조회. REG 답을 기다리면 3초가 넘는다
  assert.ok(Date.now() - started < 1500, `the order does not wait for the late REG reply, took ${Date.now() - started}ms`);
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(ordrCalls().length, 1);
  assertClosed(server);
});

test('partial fill then timeout', async () => {
  const { server, fake, hooks, post, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  hooks.afterOrder = () => setTimeout(() => server.sock.push(real(event('0000123', '접수', 2, 2), event('0000123', '체결', 2, 1))), 5);
  const r = await post('/api/orders/sell', { code: '005930', qty: 2, type: 'limit', price: 71000, confirm: true, waitSec: 3 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.fill, { status: 'partial', filledQty: 1, remainingQty: 1, filledPrice: 71000, source: 'realtime' });
  assert.deepEqual(apiIds(), ['kt10001']);
  assertClosed(server);
});

test('a rejected order is reported as rejected with the reason', async () => {
  const { server, fake, hooks, post, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  hooks.afterOrder = () => setTimeout(() => server.sock.push(real(event('0000123', '거부', 2, 0, { '919': '주문가능금액 부족', '911': '0' }))), 5);
  const r = await post('/api/orders/buy', market());
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome, 'accepted');
  assert.equal(r.body.fill.status, 'rejected');
  assert.equal(r.body.fill.reason, '주문가능금액 부족');
  assert.equal(r.body.fill.source, 'realtime');
  assert.equal(r.body.fill.filledQty, 0, 'a rejected order filled nothing, whatever 902 says');
  assert.equal(r.body.fill.filledPrice, null);
  assert.deepEqual(apiIds(), ['kt10000']);
  assertClosed(server);
});

test('a cancel event stops the wait and the quantities come from the usual fill check', async () => {
  // 조회 간격은 평소 체결 확인과 같다 (목록이 늦게 나타날 수 있어 한 번에 끝내지 않음)
  // waitSec 45 를 4.5초로 (1초 = 100ms): 마감까지 기다리면 한도를 한참 넘는다
  const { server, fake, hooks, post, apiIds } = setup({ checkWaits: [0, 0], secondMs: 100 });
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const filledRow = { ord_no: '0000123', stk_cd: '005930', ord_qty: '2', cntr_qty: '1', cntr_pric: '71000', oso_qty: '0', io_tp_nm: '+매수' };
  // 첫 조회에는 아직 체결 목록에 없고, 두 번째에 나온다
  fake.reply('/api/dostk/acnt', ok({ oso: [] }), ok({ cntr: [] }), ok({ oso: [] }), ok({ cntr: [filledRow] }));
  // IOC: 1주 체결, 나머지는 자동 취소. 취소 이벤트의 902 가 무엇을 뜻하는지 명세에 없어 수량은 조회로 확인한다
  hooks.afterOrder = () => setTimeout(() => server.sock.push(real(event('0000123', '체결', 2, 1), event('0000123', '취소', 2, 0))), 5);
  const started = Date.now();
  const r = await post('/api/orders/buy', { code: '005930', qty: 2, type: 'best-ioc', confirm: true, waitSec: 45 });
  assert.ok(Date.now() - started < 1500, `stops at the cancel, not at the deadline (4.5 s), took ${Date.now() - started}ms`);
  assert.deepEqual(r.body.fill, { status: 'filled', filledQty: 1, remainingQty: 0, filledPrice: 71000, source: 'poll' });
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075', 'ka10076', 'ka10075', 'ka10076']);
  assertClosed(server);
});

test('the whole wait ends within the budget from the request, whatever waitSec says', async () => {
  // 마지막 조회는 한도 + 조회 간격 한 번 안에서만 한다 (pollMs 0 이면 그 여유가 없어 조회하지 않는다).
  // 조회 간격을 1초로 넉넉히 잡아, 밀린 이벤트 루프에서도 한도 뒤 조회 한 번이 그 안에서 시작한다
  const { server, fake, post, ordrCalls, apiIds } = setup({ budgetMs: 40, pollMs: 1000, secondMs: 100 });
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const started = Date.now();
  const r = await post('/api/orders/buy', market({ waitSec: 45 })); // 4.5초 (테스트 1초 = 100ms) 이지만 한도는 40ms
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075', 'ka10076'], 'one look after the budget');
  assertClosed(server);
});

// 시간은 줄여서: 한도 1600ms, waitSec 45 = 4.5초 (1초 = 100ms), 조회 간격 1초 (한도 뒤 조회 한 번이 그 안에서 시작할 여유).
// 묶기는 첫 요청의 키 증명(토큰 발급)을 늦춰 흉내 낸다. 이 테스트는 한도만큼(1.6초) 걸린다: 1초 넘는 여유를 두면서
// 도착부터 재지 않을 때(묶기 + 한도)와 가르려면 묶기가 1초를 넘어야 하고, 한도는 묶기보다 길어야 하기 때문이다
test('the wait is measured from when the request arrived: binding that took 25 s shortens it, and the order goes out once', async () => {
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup({ budgetMs: 1600, pollMs: 1000, secondMs: 100, unpinned: true });
  hooks.tokenDelayMs = 1500; // 묶기
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const started = Date.now();
  const r = await post('/api/orders/buy', market({ waitSec: 45 }));
  const took = Date.now() - started;
  assert.equal(r.status, 200);
  assert.ok(took >= 1500, `binding really took its time (${took}ms)`);
  // 정상: 도착 + 한도 1600ms 에 조회 한 번. 도착부터 재지 않으면 묶기 1500 + 한도 1600 = 3100ms 를 넘는다
  assert.ok(took < 1600 + 1100, `ends by arrival + the budget (+ one look), took ${took}ms`);
  assert.equal(r.body.outcome, 'accepted');
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(ordrCalls().length, 1, 'the order is sent once');
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075', 'ka10076'], 'one look at the end');
  assertClosed(server);
});

test('when binding used up the whole budget the order still goes out once and the answer comes at once, without a look', async () => {
  // 한도 100ms + 조회 간격 50ms, waitSec 45 = 4.5초 (1초 = 100ms)
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup({ budgetMs: 100, pollMs: 50, secondMs: 100, unpinned: true });
  hooks.tokenDelayMs = 300; // 묶기: 주문이 돌아왔을 때 한도와 조회 간격(150ms)이 이미 지났다
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const started = Date.now();
  const r = await post('/api/orders/buy', market({ waitSec: 45 }));
  const took = Date.now() - started;
  assert.equal(r.status, 200);
  // 정상: 묶기 300ms 뒤 주문하고 바로 답. 한도를 보지 않고 waitSec 만큼 기다리면 300 + 4500ms 를 넘는다
  assert.ok(took < 300 + 1200, `answered at once after the order, took ${took}ms`);
  assert.equal(r.body.outcome, 'accepted');
  assert.equal(r.body.orderNo, '0000123');
  assert.equal(r.body.fill.status, 'unknown', 'not an error: the order is accepted, the fill is just not checked');
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(typeof r.body.fill.error, 'string');
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000'], 'no look past the bound');
  assertClosed(server);
});

test('a slow last look is cut at the budget plus one poll interval', async (t) => {
  const { server, fake, hooks, post, ordrCalls, delays } = setup({ budgetMs: 100, pollMs: 20 });
  t.after(() => delays.clear()); // 끊고 버린 느린 조회
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  hooks.lookupDelayMs = 3000; // 조회 한 번(ka10075+ka10076)이 6초
  const started = Date.now();
  const r = await post('/api/orders/buy', market({ waitSec: 45 }));
  const took = Date.now() - started;
  assert.ok(took < 100 + 20 + 1380, `took ${took}ms`); // 정상: 한도 + 조회 간격 120ms 에 끊는다. 끊지 않으면 6초를 넘는다
  assert.equal(r.status, 200);
  assert.equal(r.body.fill.status, 'unknown');
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(ordrCalls().length, 1);
  assertClosed(server);
});

test('socket failure never blocks or repeats the order', async () => {
  const { server, fake, post, ordrCalls, orderLog } = setup();
  server.openError = new KiwoomError('키움 웹소켓 오류: connect ECONNREFUSED');
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const r = await post('/api/orders/buy', market());
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome, 'accepted');
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(ordrCalls().length, 1);
  assert.equal(orderLog.recent(10).length, 1);
  assert.equal(server.sockets.length, 0);
});

test('a socket that opens after the setup limit is closed and the order goes out once', async (t) => {
  const { server, fake, post, ordrCalls, delays } = setup();
  t.after(() => delays.clear());
  server.openDelayMs = 3000; // 준비 한도(150ms)를 한참 넘김
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  const started = Date.now();
  const r = await post('/api/orders/buy', market());
  // 정상: 준비 한도 150ms 뒤 주문·조회. open 을 기다리면 3초가 넘는다
  assert.ok(Date.now() - started < 1500, `the order does not wait for the slow open, took ${Date.now() - started}ms`);
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(ordrCalls().length, 1);
  delays.flush(); // 느린 open 을 지금 끝낸다 (3초를 기다리지 않고)
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.sockets.length, 1);
  assert.ok(server.sock.closed, 'the late socket is closed when it arrives');
  assert.deepEqual(server.sock.sent, [], 'nothing is sent on it');
});

test('socket closes after sending', async () => {
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  fake.reply('/api/dostk/acnt',
    ok({ oso: [{ ord_no: '0000123', stk_cd: '005930', ord_qty: '2', oso_qty: '2', cntr_qty: '0', io_tp_nm: '+매수' }] }),
    ok({ oso: [] }),
    ok({ cntr: [{ ord_no: '0000123', stk_cd: '005930', ord_qty: '2', cntr_qty: '2', cntr_pric: '71000', oso_qty: '0', io_tp_nm: '+매수' }] }));
  hooks.afterOrder = () => server.sock.fail(new KiwoomError('키움 웹소켓 연결이 끊겼습니다.'));
  const r = await post('/api/orders/buy', market({ waitSec: 5 }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.fill, { status: 'filled', filledQty: 2, remainingQty: 0, filledPrice: 71000, source: 'poll' });
  assert.equal(ordrCalls().length, 1);
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075', 'ka10075', 'ka10076'], 'polls until filled');
  assertClosed(server);
});

test('polling after a lost socket stops at the deadline even when each look is slow', async () => {
  const { server, fake, hooks, post, ordrCalls, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  hooks.afterOrder = () => server.sock.fail(new KiwoomError('키움 웹소켓 연결이 끊겼습니다.'));
  hooks.lookupDelayMs = 20; // 조회 한 번(ka10075+ka10076) 약 40ms, 마감은 50ms 뒤
  const started = Date.now();
  const r = await post('/api/orders/buy', market({ waitSec: 5 }));
  // 조회 한 번에 ka10075 하나. 조회는 40ms 이상 걸리고 마감(50ms)을 넘겨 새로 시작하지 않으니 많아야 2번 (느리면 1번).
  // 마감에서 멈추지 않으면 조회 간격 1ms 로 잡힌 조회를 계속해 3번 이상이 된다
  const looks = apiIds().filter((id) => id === 'ka10075').length;
  assert.ok(looks >= 1 && looks <= 2, `lookups: ${looks}`);
  // 정상: 마감 50ms + 하던 조회 한 번. 마감에서 멈추지 않으면 조회 간격 1ms 로 잡힌 조회 50번 (한 번 40ms 이상) 으로 2초를 넘는다
  assert.ok(Date.now() - started < 1100, `took ${Date.now() - started}ms`);
  assert.equal(r.body.fill.source, 'poll');
  assert.equal(r.body.fill.status, 'notFound');
  assert.equal(ordrCalls().length, 1);
  assertClosed(server);
});

test('a rejected (422) or unknown (500) order with a wait closes the socket and answers as before', async () => {
  const rejected = setup();
  rejected.fake.reply('/api/dostk/ordr', { status: 200, body: { return_code: 20, return_msg: '[2000](RC4007:매수증거금이 부족합니다.)' } });
  const a = await rejected.post('/api/orders/buy', market());
  assert.equal(a.status, 422);
  assert.equal(a.body.outcome, 'rejected');
  assert.equal(a.body.fill, undefined);
  assert.equal(rejected.ordrCalls().length, 1);
  assert.deepEqual(rejected.apiIds(), ['kt10000']);
  assertClosed(rejected.server);
  assert.equal(rejected.server.sockets.length, 1);

  const unknown = setup();
  unknown.fake.reply('/api/dostk/ordr', new Error('The operation was aborted due to timeout'));
  const b = await unknown.post('/api/orders/buy', market());
  assert.equal(b.status, 500);
  assert.equal(b.body.outcome, 'unknown');
  assert.equal(b.body.fill, undefined);
  assert.equal(unknown.ordrCalls().length, 1);
  assertClosed(unknown.server);
});

test('waitSec 0 keeps today\'s behaviour', async () => {
  const { server, fake, post, apiIds } = setup();
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }), ok({ ord_no: '0000124' }));
  for (const body of [market({ waitSec: 0 }), { code: '005930', qty: 1, type: 'market', confirm: true }]) {
    const r = await post('/api/orders/buy', body);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.fill, { status: 'notFound', filledQty: null, remainingQty: null, filledPrice: null }, 'no source field');
  }
  assert.equal(server.sockets.length, 0, 'no socket opened');
  assert.deepEqual(apiIds(), ['kt10000', 'ka10075', 'ka10076', 'kt10000', 'ka10075', 'ka10076']);
});

test('waitSec 46 is refused', async () => {
  const { server, fake, post } = setup();
  for (const waitSec of [46, -1, 1.5, '20', null, true]) {
    const r = await post('/api/orders/buy', market({ waitSec }));
    assert.equal(r.status, 400, JSON.stringify(waitSec));
    assert.equal(r.body.error, 'waitSec 는 0~45 초입니다.');
  }
  assert.equal(fake.calls.length, 0);
  assert.equal(server.sockets.length, 0);
});
