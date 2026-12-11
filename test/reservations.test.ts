/** 예약주문: 조회(kt03318·kt03317), 예약 매수·매도(kt03311·kt03312), 예약 취소(kt03313). 주문과 같은 안전장치 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Permission } from '../src/store.ts';
import { KiwoomClient } from '../src/kiwoom/client.ts';
import { OrderLog, type OrderEntry } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { adminPage } from '../src/pages.ts';
import { ENDPOINTS, FakeKiwoom } from './helpers.ts';

function setup(permissions: Permission[] = ['balance', 'buy', 'sell'], clock = { now: Date.UTC(2026, 11, 10, 9, 0) }) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-rsrv-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, client: new KiwoomClient(ENDPOINTS, fake.fetch), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    now: () => clock.now, fillCheckWaitsMs: [0], slowTrGapMs: 0,
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  const headers = { authorization: `Bearer ${token}.APPKEY-1.SECRET-1` };
  const get = (path: string) => app.request(path, { headers });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { fake, get, post, orderLog, clock };
}

const ok = (body: Record<string, unknown>) => ({ body: { return_code: 0, return_msg: '', ...body } });

const pending = {
  rsrv_rgst_dt: '20261210', rgst_seq: '0000003', rsrv_ord_tp: '1', slby_tp: '2', trde_tp: '00', crd_deal_tp: '00', crd_loan_dt: '', stk_cd: 'A005930',
  stk_nm: '삼성전자', orig_ord_qty: '0000000001', orig_ord_uv: '0000299000', strt_dt: '', end_dt: '', accm_cntr_qty: '0000000000', abnd_work_time: '',
  ord_qty: '0000000001', ord_uv: '0000299000', proc_cntn: '미처리', ord_dt: '20261211', rgst_dt: '20261211', trde_tp_nm: '보통', rsrv_ord_tp_nm: '일반',
  slby_tp_nm: '매수', crd_deal_tp_nm: '', dmst_stex_tp: 'KRX',
};

// ── 조회 ─────────────────────────────────────────────

test('reserved lists pending reservations (kt03318) with the values reserve-cancel needs', async () => {
  const { get, fake } = setup(['balance']);
  fake.reply('/api/dostk/ordr', ok({ result_list: [pending] }));
  const r = await get('/api/reservations');
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(body.reservations, [{
    seq: '0000003', registeredDate: '20261211', orderDate: '20261211', requestedDate: '20261210', kind: '1', kindName: '일반', side: 'buy',
    code: '005930', name: '삼성전자', qty: 1, price: 299000, typeName: '보통', filledQty: 0, status: '미처리', orderNo: null,
  }]);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt03318');
  assert.ok(sent.url.endsWith('/api/dostk/ordr'));
  assert.deepEqual(sent.body, { base_dt_tp: '0', qry_tp: '1', rsrv_ord_tp: '0', dmst_stex_tp: 'KRX' });
});

test('reserved for an order date lists every reservation sent that day (kt03317) with its order number', async () => {
  const { get, fake } = setup(['balance']);
  fake.reply('/api/dostk/ordr', ok({ result_list: [{
    rsrv_rgst_dt: '20261210', ord_dt: '20261211', stk_cd: '', rgst_seq: '0000003', rsrv_ord_tp: '1', stk_nm: '삼성전자', ord_no: '0000001', slby_tp: '2',
    trde_tp: '00', orig_ord_qty: '0000000001', accm_cntr_qty: '0000000000', ord_qty: '0000000001', ord_uv: '0000299000', proc_cntn: '장내매수주문이 완료되었습니다.',
    trde_tp_nm: '보통', rsrv_ord_tp_nm: '일반', slby_tp_nm: '매수',
  }] }));
  const body: any = await (await get('/api/reservations?date=20261211')).json();
  assert.deepEqual(body.reservations, [{
    seq: '0000003', registeredDate: null, orderDate: '20261211', requestedDate: '20261210', kind: '1', kindName: '일반', side: 'buy',
    code: '', name: '삼성전자', qty: 1, price: 299000, typeName: '보통', filledQty: 0, status: '장내매수주문이 완료되었습니다.', orderNo: '0000001',
  }]);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt03317');
  assert.deepEqual(sent.body, { ord_dt: '20261211', rsrv_ord_tp: '0', dmst_stex_tp: 'KRX' });
});

test('reserved needs the balance permission', async () => {
  const { get, fake } = setup(['buy', 'sell']);
  assert.equal((await get('/api/reservations')).status, 403);
  assert.equal((await get('/api/reservations?date=2026-12-11')).status, 403);
  assert.equal(fake.calls.length, 0);
  const { get: get2, fake: fake2 } = setup(['balance']);
  assert.equal((await get2('/api/reservations?date=2026-12-11')).status, 400);
  assert.equal(fake2.calls.length, 0);
});

// ── 예약 매수·매도 ─────────────────────────────────────

test('reserve-buy without confirm is only a preview and sends nothing', async () => {
  const { post, fake, orderLog } = setup();
  const r = await post('/api/reservations/buy', { code: '005930', qty: 1, type: 'limit', price: 299000 });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.preview, true);
  assert.deepEqual(body.order, { side: 'buy', code: '005930', qty: 1, type: 'limit', price: 299000, mode: 'mock' });
  assert.match(body.message, /예약/);
  assert.match(body.message, /confirm/);
  assert.equal(fake.calls.length, 0);
  assert.equal(orderLog.recent(10).length, 0);
});

test('confirmed reserve-buy sends kt03311 once (general reservation, limit 00) and records the reservation number', async () => {
  const { post, fake, orderLog } = setup();
  fake.reply('/api/dostk/ordr', ok({ rgst_dt: '20261211', rgst_seq: '0000010', return_msg: '예약주문 입력이 완료되었습니다.' }));
  const r = await post('/api/reservations/buy', { code: '005930', qty: 1, type: 'limit', price: 299000, confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(body, {
    ok: true, outcome: 'accepted', seq: '0000010', registeredDate: '20261211', message: '예약주문 입력이 완료되었습니다.',
    order: { side: 'buy', code: '005930', qty: 1, type: 'limit', price: 299000, mode: 'mock' },
  });
  const sent = fake.apiCalls();
  assert.equal(sent.length, 1, 'no fill check: a reservation is not an order yet');
  assert.equal(sent[0].headers['api-id'], 'kt03311');
  assert.deepEqual(sent[0].body, { rsrv_ord_tp: '1', trde_tp: '00', stk_cd: '005930', ord_qty: '1', ord_uv: '299000', dmst_stex_tp: 'KRX' });
  const [entry] = orderLog.recent(1);
  assert.equal(entry.side, 'reserve-buy');
  assert.equal(entry.outcome, 'accepted');
  assert.equal(entry.orderNo, '0000010');
  assert.equal(entry.registeredDate, '20261211');
  assert.equal(entry.type, 'limit');
});

test('confirmed market reserve-sell sends kt03312 with 03 and no price', async () => {
  const { post, fake, orderLog } = setup(['sell']);
  fake.reply('/api/dostk/ordr', ok({ rgst_dt: '20261211', rgst_seq: '0000012' }));
  const r = await post('/api/reservations/sell', { code: '005930', qty: 2, type: 'market', confirm: true });
  assert.equal(r.status, 200);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt03312');
  assert.deepEqual(sent.body, { rsrv_ord_tp: '1', trde_tp: '03', stk_cd: '005930', ord_qty: '2', dmst_stex_tp: 'KRX' });
  assert.equal(orderLog.recent(1)[0].side, 'reserve-sell');
});

test('reservations report rejected and unknown like orders and are never resent', async () => {
  const { post, fake, orderLog, clock } = setup();
  fake.reply('/api/dostk/ordr', { body: { return_code: 20, return_msg: '[2000:예약주문 가능시간이 아닙니다]' } }, new Error('The operation was aborted due to timeout'));
  const rejected = await post('/api/reservations/buy', { code: '005930', qty: 1, type: 'limit', price: 299000, confirm: true });
  assert.equal(rejected.status, 502);
  assert.equal(((await rejected.json()) as any).outcome, 'rejected');
  clock.now += 60_000;
  const unknown = await post('/api/reservations/sell', { code: '005930', qty: 1, type: 'market', confirm: true });
  assert.equal(unknown.status, 504);
  const body: any = await unknown.json();
  assert.equal(body.outcome, 'unknown');
  assert.match(body.error, /reserved/);
  assert.match(body.error, /다시 보내지/);
  assert.equal(fake.apiCalls().length, 2, 'each sent exactly once');
  assert.deepEqual(orderLog.recent(2).map((e) => [e.side, e.outcome]), [['reserve-sell', 'unknown'], ['reserve-buy', 'rejected']]);
});

test('the same confirmed reservation again within 10 seconds is refused with 409 and not sent', async () => {
  const { post, fake, orderLog, clock } = setup();
  fake.reply('/api/dostk/ordr', ok({ rgst_dt: '20261211', rgst_seq: '0000010' }), ok({ rgst_dt: '20261211', rgst_seq: '0000011' }));
  const order = { code: '005930', qty: 1, type: 'limit', price: 299000, confirm: true };
  assert.equal((await post('/api/reservations/buy', order)).status, 200);
  const again = await post('/api/reservations/buy', order);
  assert.equal(again.status, 409);
  assert.match(((await again.json()) as any).error, /10초/);
  assert.equal(fake.apiCalls().length, 1);
  clock.now += 10_000;
  assert.equal((await post('/api/reservations/buy', order)).status, 200);
  assert.equal(orderLog.recent(10).length, 2);
});

test('reservations take only limit or market, and the usual order checks', async () => {
  const { post, fake } = setup();
  const bad: Array<Record<string, unknown>> = [
    { code: '005930', qty: 1, type: 'best' },
    { code: '005930', qty: 1, type: 'limit-ioc', price: 1000 },
    { code: '005930', qty: 1, type: 'limit' },
    { code: '005930', qty: 0, type: 'market' },
    { code: '5930', qty: 1, type: 'market' },
    { code: '005930', qty: 1, type: 'market', confirm: 'yes' },
  ];
  for (const b of bad) {
    const r = await post('/api/reservations/buy', b);
    assert.equal(r.status, 400, JSON.stringify(b));
  }
  assert.equal(fake.calls.length, 0);
});

test('reserve-buy needs buy, reserve-sell needs sell', async () => {
  const { post, fake } = setup(['balance', 'sell']);
  assert.equal((await post('/api/reservations/buy', { code: '005930', qty: 1, type: 'market' })).status, 403);
  const s = setup(['balance', 'buy']);
  assert.equal((await s.post('/api/reservations/sell', { code: '005930', qty: 1, type: 'market' })).status, 403);
  assert.equal(fake.calls.length + s.fake.calls.length, 0);
});

// ── 예약 취소 ─────────────────────────────────────────

test('reserve-cancel previews, then sends kt03313 once with the values from reserved, and records it', async () => {
  const { post, fake, orderLog } = setup(['sell']);
  const input = { seq: '0000003', registeredDate: '20261211', orderDate: '20261211' };
  const preview: any = await (await post('/api/reservations/cancel', input)).json();
  assert.equal(preview.preview, true);
  assert.deepEqual(preview.order, { action: 'cancel', seq: '0000003', registeredDate: '20261211', orderDate: '20261211', kind: '1', mode: 'mock' });
  assert.equal(fake.calls.length, 0);

  fake.reply('/api/dostk/ordr', ok({ return_msg: '예약주문취소가 완료되었습니다.' }));
  const r = await post('/api/reservations/cancel', { ...input, confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt03313');
  assert.deepEqual(sent.body, { ord_dt: '20261211', rgst_dt: '20261211', rgst_seq: '0000003', rsrv_ord_tp: '1' });
  const [entry] = orderLog.recent(1);
  assert.equal(entry.side, 'reserve-cancel');
  assert.equal(entry.originalOrderNo, '0000003');
  assert.equal(entry.registeredDate, '20261211');
});

test('reserve-cancel checks its input and needs buy or sell', async () => {
  const { post, fake } = setup();
  for (const b of [{}, { seq: 'x', registeredDate: '20261211', orderDate: '20261211' }, { seq: '3', registeredDate: '2026-12-11', orderDate: '20261211' },
    { seq: '3', registeredDate: '20261211', orderDate: '20261211', kind: '9' }]) {
    assert.equal((await post('/api/reservations/cancel', b)).status, 400, JSON.stringify(b));
  }
  assert.equal(fake.calls.length, 0);
  const info = setup(['info', 'balance']);
  assert.equal((await info.post('/api/reservations/cancel', { seq: '3', registeredDate: '20261211', orderDate: '20261211' })).status, 403);
});

// ── 관리 화면 기록 ─────────────────────────────────────

test('the admin order table labels reservations and still shows old entries', () => {
  const base = { at: '2026-12-10T09:00:00.000Z', userId: 'u', userName: '홍길동', mode: 'mock' as const, message: '' };
  const entries: OrderEntry[] = [
    { ...base, side: 'reserve-buy', code: '005930', qty: 1, type: 'limit', price: 299000, outcome: 'accepted', orderNo: '0000010', registeredDate: '20261211' },
    { ...base, side: 'reserve-sell', code: '005930', qty: 2, type: 'market', price: null, outcome: 'unknown', orderNo: null },
    { ...base, side: 'reserve-cancel', code: '', qty: 0, type: null, price: null, outcome: 'accepted', orderNo: null, originalOrderNo: '0000003', registeredDate: '20261211' },
    { ...base, side: 'buy', code: '005930', qty: 1, type: 'market', price: null, outcome: 'accepted', orderNo: '1' },
    { ...base, side: 'cancel', code: '005930', qty: 0, type: null, price: null, outcome: 'accepted', orderNo: '2', originalOrderNo: '1' },
  ];
  const html = adminPage('boss@example.com', [], entries);
  assert.match(html, /예약매수/);
  assert.match(html, /예약매도/);
  assert.match(html, /예약취소/);
  assert.match(html, /예약번호 0000003/);
  assert.match(html, /지정가 299000/);
  assert.match(html, /잔량 전부/);
});
