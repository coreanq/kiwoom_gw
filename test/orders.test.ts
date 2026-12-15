/** 주문 관련 기능: 미체결·체결 조회, 주문 상태, 체결 확인, 주문가능금액, 예수금, 취소·정정, 주문 유형, 이중 주문 막기 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Permission } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

function setup(permissions: Permission[] = ['info', 'balance', 'buy', 'sell'], clock = { now: Date.UTC(2026, 11, 10, 1, 0) }) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-orders-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), now: () => clock.now, fillCheckWaitsMs: [0, 0, 0] }), orderLog,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    now: () => clock.now,
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') }); // 키가 이미 묶인 사용자 (처음 묶기는 binding.test.ts)
  const headers = { authorization: `Bearer ${token}.APPKEY-1.SECRET-1` };
  const get = (path: string) => app.request(path, { headers });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { app, fake, get, post, orderLog, clock, store, user, dir };
}

const ok = (body: Record<string, unknown>, headers?: Record<string, string>) => ({ body: { return_code: 0, return_msg: '', ...body }, headers });

const openRow = (over: Record<string, string> = {}) => ({
  acnt_no: '1234567890', ord_no: '0000069', stk_cd: '005930', ord_stt: '접수', stk_nm: '삼성전자', ord_qty: '10', ord_pric: '75000',
  oso_qty: '7', cntr_tot_amt: '225000', orig_ord_no: '0000000', io_tp_nm: '+매수', trde_tp: '보통', tm: '101530', cntr_pric: '75000', cntr_qty: '3',
  ...over,
});

const fillRow = (over: Record<string, string> = {}) => ({
  ord_no: '0000037', stk_nm: '삼성전자', io_tp_nm: '-매도', ord_pric: '158200', ord_qty: '1', cntr_pric: '158200', cntr_qty: '1', oso_qty: '0',
  ord_stt: '체결', trde_tp: '보통', orig_ord_no: '0000000', ord_tm: '153815', stk_cd: '005930',
  ...over,
});

// ── 미체결·체결 ─────────────────────────────────────────

test('open orders call ka10075 for every stock and come back as readable rows', async () => {
  const { get, fake } = setup(['balance']);
  fake.reply('/api/dostk/acnt', ok({ oso: [openRow()] }));
  const r = await get('/api/orders/open');
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(body.orders, [{
    orderNo: '0000069', code: '005930', name: '삼성전자', side: 'buy', status: '접수', orderQty: 10, orderPrice: 75000,
    filledQty: 3, filledPrice: 75000, remainingQty: 7, time: '101530', originalOrderNo: null,
  }]);
  assert.equal(body.truncated, false);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10075');
  assert.deepEqual(sent.body, { all_stk_tp: '0', trde_tp: '0', stex_tp: '0' });
});

test('today\'s fills call ka10076 for every stock and come back as readable rows', async () => {
  const { get, fake } = setup(['sell']);
  fake.reply('/api/dostk/acnt', ok({ cntr: [fillRow(), fillRow({ ord_no: '0000040', io_tp_nm: '+매수정정', orig_ord_no: '0000038', stk_cd: 'A000660' })] }));
  const body: any = await (await get('/api/orders/filled')).json();
  assert.deepEqual(body.orders[0], {
    orderNo: '0000037', code: '005930', name: '삼성전자', side: 'sell', status: '체결', orderQty: 1, orderPrice: 158200,
    filledQty: 1, filledPrice: 158200, remainingQty: 0, time: '153815', originalOrderNo: null,
  });
  assert.equal(body.orders[1].side, 'buy');
  assert.equal(body.orders[1].code, '000660');
  assert.equal(body.orders[1].originalOrderNo, '0000038');
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10076');
  assert.deepEqual(sent.body, { qry_tp: '0', sell_tp: '0', stex_tp: '0' });
});

test('open orders, fills and order status need balance, buy or sell', async () => {
  const denied = setup(['info', 'condition']);
  for (const path of ['/api/orders/open', '/api/orders/filled', '/api/orders/69?code=005930']) {
    assert.equal((await denied.get(path)).status, 403, path);
  }
  assert.equal(denied.fake.calls.length, 0);
  for (const perm of ['balance', 'buy', 'sell'] as const) {
    const allowed = setup([perm]);
    assert.equal((await allowed.get('/api/orders/open')).status, 200, perm);
  }
});

// ── 주문 상태 ─────────────────────────────────────────

test('order status finds a waiting order in ka10075 for that stock, comparing order numbers without leading zeros', async () => {
  const { get, fake } = setup(['buy']);
  fake.reply('/api/dostk/acnt', ok({ oso: [openRow({ ord_no: '0000070' }), openRow({ oso_qty: '10', cntr_qty: '0', cntr_pric: '0' })] }));
  const r = await get('/api/orders/69?code=005930');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { orderNo: '69', code: '005930', status: 'open', orderQty: 10, filledQty: 0, remainingQty: 10, filledPrice: null });
  const calls = fake.apiCalls();
  assert.equal(calls.length, 1, 'found among open orders, no need to look at fills');
  assert.equal(calls[0].headers['api-id'], 'ka10075');
  assert.deepEqual(calls[0].body, { all_stk_tp: '1', trde_tp: '0', stk_cd: '005930', stex_tp: '0' });
});

test('a partly filled order that is still open is partial', async () => {
  const { get, fake } = setup(['buy']);
  fake.reply('/api/dostk/acnt', ok({ oso: [openRow()] }));
  const body: any = await (await get('/api/orders/0000069?code=005930')).json();
  assert.deepEqual(body, { orderNo: '0000069', code: '005930', status: 'partial', orderQty: 10, filledQty: 3, remainingQty: 7, filledPrice: 75000 });
});

test('an order that is no longer open is looked up in today\'s fills (ka10076, without an order number filter)', async () => {
  const { get, fake } = setup(['buy']);
  fake.reply('/api/dostk/acnt',
    ok({ oso: [openRow({ ord_no: '0000070' })] }),
    ok({ cntr: [fillRow({ ord_no: '0000069', ord_qty: '10', cntr_qty: '10', cntr_pric: '75100', io_tp_nm: '+매수' })] }));
  const body: any = await (await get('/api/orders/0000069?code=005930')).json();
  assert.deepEqual(body, { orderNo: '0000069', code: '005930', status: 'filled', orderQty: 10, filledQty: 10, remainingQty: 0, filledPrice: 75100 });
  const calls = fake.apiCalls();
  assert.deepEqual(calls.map((c) => c.headers['api-id']), ['ka10075', 'ka10076']);
  assert.deepEqual(calls[1].body, { qry_tp: '1', sell_tp: '0', stk_cd: '005930', stex_tp: '0' });
});

test('an order found nowhere, or found in fills with nothing filled, is notFound', async () => {
  const { get, fake } = setup(['buy']);
  fake.reply('/api/dostk/acnt', ok({ oso: [] }), ok({ cntr: [] }), ok({ oso: [] }), ok({ cntr: [fillRow({ ord_no: '0000069', cntr_qty: '0' })] }));
  for (let i = 0; i < 2; i += 1) {
    const body: any = await (await get('/api/orders/0000069?code=005930')).json();
    assert.deepEqual(body, { orderNo: '0000069', code: '005930', status: 'notFound', orderQty: null, filledQty: null, remainingQty: null, filledPrice: null });
  }
});

test('order status needs a numeric order number and a stock code', async () => {
  const { get, fake } = setup(['buy']);
  for (const path of ['/api/orders/abc?code=005930', '/api/orders/69', '/api/orders/69?code=5930', '/api/orders/12345678901?code=005930']) {
    const r = await get(path);
    assert.equal(r.status, 400, path);
    assert.match(((await r.json()) as { error: string }).error, /[가-힣]/);
  }
  assert.equal(fake.calls.length, 0);
});

// ── 예수금 ─────────────────────────────────────────────

test('cash calls kt00001 (estimated) and returns the deposit figures; it needs the balance permission', async () => {
  const { get, fake } = setup(['balance']);
  fake.reply('/api/dostk/acnt', ok({
    entr: '000000000017534', d1_entra: '000000000017450', d2_entra: '000000000012550', ord_alow_amt: '000000000085341', pymn_alow_amt: '000000000085000',
  }));
  const r = await get('/api/cash');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { deposit: 17534, d1Deposit: 17450, d2Deposit: 12550, orderableCash: 85341, withdrawable: 85000 });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt00001');
  assert.deepEqual(sent.body, { qry_tp: '3' });

  const denied = setup(['buy', 'sell']);
  assert.equal((await denied.get('/api/cash')).status, 403);
  assert.equal(denied.fake.calls.length, 0);
});

// ── 주문가능금액 ─────────────────────────────────────────

test('available calls kt00010 with the side and price and returns what can be ordered', async () => {
  const { get, fake } = setup(['buy']);
  fake.reply('/api/dostk/acnt', ok({
    ord_alowa: '000000085341', entr: '000000017534', d2entra: '000000012550', profa_100ord_alowq: '0000000001', wthd_alowa: '000000085000',
  }));
  const r = await get('/api/orders/available?code=005930&side=buy&price=75000');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    code: '005930', side: 'buy', price: 75000, orderableCash: 85341, deposit: 17534, d2Deposit: 12550, orderableQty: 1, withdrawable: 85000,
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt00010');
  assert.deepEqual(sent.body, { stk_cd: '005930', trde_tp: '2', uv: '75000' });
});

test('available needs buy for side=buy and sell for side=sell', async () => {
  const buyer = setup(['buy']);
  assert.equal((await buyer.get('/api/orders/available?code=005930&side=sell&price=75000')).status, 403);
  assert.equal(buyer.fake.calls.length, 0);
  const seller = setup(['sell']);
  assert.equal((await seller.get('/api/orders/available?code=005930&side=sell&price=75000')).status, 200);
  assert.equal(seller.fake.apiCalls()[0].body.trde_tp, '1');
});

// ── 주문 유형 ─────────────────────────────────────────

const ordrCalls = (fake: FakeKiwoom) => fake.apiCalls().filter((c) => c.url.endsWith('/api/dostk/ordr'));

test('more order types: limit-ioc, best and best-ioc send Kiwoom codes 10, 6 and 16', async () => {
  const { post, fake } = setup(['buy']);
  const cases = [
    [{ type: 'limit-ioc', price: 75000 }, '10', '75000'],
    [{ type: 'best' }, '6', ''],
    [{ type: 'best-ioc' }, '16', ''],
  ] as const;
  for (const [i, [extra, code, uv]] of cases.entries()) {
    fake.reply('/api/dostk/ordr', ok({ ord_no: `000010${i}` }));
    const r = await post('/api/orders/buy', { code: '005930', qty: i + 1, ...extra, confirm: true });
    assert.equal(r.status, 200, extra.type);
    assert.deepEqual(ordrCalls(fake)[i].body, { dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: String(i + 1), ord_uv: uv, trde_tp: code });
  }
});

test('price is needed only for limit and limit-ioc', async () => {
  const { post, fake } = setup(['buy']);
  for (const b of [{ type: 'limit-ioc' }, { type: 'best', price: 75000 }, { type: 'best-ioc', price: 75000 }, { type: 'fok' }]) {
    const r = await post('/api/orders/buy', { code: '005930', qty: 1, ...b, confirm: true });
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.match(((await r.json()) as { error: string }).error, /[가-힣]/);
  }
  assert.equal(fake.calls.length, 0);
});

test('the preview names the order type in Korean', async () => {
  const { post, fake } = setup(['buy']);
  for (const [b, name] of [
    [{ type: 'market' }, '시장가'], [{ type: 'limit', price: 75000 }, '지정가'], [{ type: 'limit-ioc', price: 75000 }, '지정가(IOC)'],
    [{ type: 'best' }, '최유리지정가'], [{ type: 'best-ioc' }, '최유리지정가(IOC)'],
  ] as const) {
    const body: any = await (await post('/api/orders/buy', { code: '005930', qty: 1, ...b })).json();
    assert.equal(body.preview, true);
    assert.equal(body.typeName, name);
    assert.equal(body.order.type, b.type);
  }
  assert.equal(fake.calls.length, 0);
});

// ── 이중 주문 막기 ─────────────────────────────────────

test('the same confirmed order again within 10 seconds is refused with 409 and not sent', async () => {
  const { post, fake, clock, orderLog } = setup(['buy']);
  const order = { code: '005930', qty: 1, type: 'limit', price: 75000, confirm: true };
  fake.reply('/api/dostk/ordr', ok({ ord_no: '1' }), ok({ ord_no: '2' }));
  assert.equal((await post('/api/orders/buy', order)).status, 200);
  clock.now += 9_999;
  const again = await post('/api/orders/buy', order);
  assert.equal(again.status, 409);
  const body: any = await again.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /10초/);
  assert.equal(ordrCalls(fake).length, 1);
  assert.equal(orderLog.recent(10).length, 1, 'a refused duplicate is not sent, so not recorded');

  clock.now += 1;
  assert.equal((await post('/api/orders/buy', order)).status, 200, 'allowed again after 10 seconds');
  assert.equal(ordrCalls(fake).length, 2);
});

test('a different side, stock, quantity, type or price is not a duplicate; previews do not count', async () => {
  const { post, fake } = setup(['buy', 'sell']);
  const base = { code: '005930', qty: 1, type: 'market' };
  assert.equal((await post('/api/orders/buy', base)).status, 200, 'preview');
  for (const [side, b] of [
    ['buy', base], ['sell', base], ['buy', { ...base, code: '000660' }], ['buy', { ...base, qty: 2 }],
    ['buy', { ...base, type: 'limit', price: 75000 }], ['buy', { ...base, type: 'limit', price: 75100 }], ['buy', { ...base, type: 'best' }],
  ] as const) {
    fake.reply('/api/dostk/ordr', ok({ ord_no: '1' }));
    assert.equal((await post(`/api/orders/${side}`, { ...b, confirm: true })).status, 200, `${side} ${JSON.stringify(b)}`);
  }
});

test('a timed-out order still blocks the same order for 10 seconds, so it is not sent twice', async () => {
  const { post, fake } = setup(['buy']);
  const order = { code: '005930', qty: 1, type: 'market', confirm: true };
  fake.reply('/api/dostk/ordr', new Error('The operation was aborted due to timeout'));
  assert.equal((await post('/api/orders/buy', order)).status, 500);
  assert.equal((await post('/api/orders/buy', order)).status, 409);
  assert.equal(ordrCalls(fake).length, 1);
});

test('the duplicate guard is per user', async () => {
  const one = setup(['buy']);
  const order = { code: '005930', qty: 1, type: 'market', confirm: true };
  assert.equal((await one.post('/api/orders/buy', order)).status, 200);
  const two = setup(['buy']);
  assert.equal((await two.post('/api/orders/buy', order)).status, 200);
});

// ── 체결 확인 ─────────────────────────────────────────

test('an accepted order is checked for fills and the check stops as soon as it is filled', async () => {
  const { post, fake } = setup(['buy']);
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123', return_msg: '매수주문이 완료되었습니다' }));
  fake.reply('/api/dostk/acnt',
    ok({ oso: [openRow({ ord_no: '0000123', oso_qty: '10', cntr_qty: '0', cntr_pric: '0' })] }),
    ok({ oso: [] }),
    ok({ cntr: [fillRow({ ord_no: '0000123', ord_qty: '10', cntr_qty: '10', cntr_pric: '75100', io_tp_nm: '+매수' })] }));
  const r = await post('/api/orders/buy', { code: '005930', qty: 10, type: 'market', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.outcome, 'accepted');
  assert.deepEqual(body.fill, { status: 'filled', filledQty: 10, remainingQty: 0, filledPrice: 75100 });
  assert.deepEqual(fake.apiCalls().map((c) => c.headers['api-id']), ['kt10000', 'ka10075', 'ka10075', 'ka10076']);
  assert.deepEqual(fake.apiCalls()[1].body, { all_stk_tp: '1', trde_tp: '0', stk_cd: '005930', stex_tp: '0' });
});

test('a fill check that never sees a full fill reports the last state after three looks', async () => {
  const { post, fake } = setup(['sell']);
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  fake.reply('/api/dostk/acnt',
    ok({ oso: [openRow({ ord_no: '0000123', oso_qty: '10', cntr_qty: '0' })] }),
    ok({ oso: [openRow({ ord_no: '0000123', oso_qty: '7', cntr_qty: '3' })] }),
    ok({ oso: [openRow({ ord_no: '0000123', oso_qty: '5', cntr_qty: '5', cntr_pric: '75200' })] }));
  const body: any = await (await post('/api/orders/sell', { code: '005930', qty: 10, type: 'limit', price: 75200, confirm: true })).json();
  assert.deepEqual(body.fill, { status: 'partial', filledQty: 5, remainingQty: 5, filledPrice: 75200 });
  assert.equal(fake.apiCalls().length, 4, 'one order and three looks');
});

test('a failing fill check never fails the order and never sends it again', async () => {
  const { post, fake, orderLog } = setup(['buy']);
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000123' }));
  fake.reply('/api/dostk/acnt', { status: 500, body: { return_code: 1, return_msg: '[1999:예기치 못한 에러]' } });
  const r = await post('/api/orders/buy', { code: '005930', qty: 1, type: 'market', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.outcome, 'accepted');
  assert.equal(body.orderNo, '0000123');
  assert.equal(body.fill.status, 'unknown');
  assert.match(body.fill.error, /키움/);
  assert.equal(ordrCalls(fake).length, 1);
  assert.equal(fake.apiCalls().length, 2, 'stops looking at the first error');
  assert.equal(orderLog.recent(1)[0].outcome, 'accepted');
  assert.equal(orderLog.recent(1)[0].broker, 'kiwoom');
});

test('rejected orders are not checked for fills', async () => {
  const { post, fake } = setup(['buy']);
  fake.reply('/api/dostk/ordr', { body: { return_code: 20, return_msg: '[2000:주문가능금액이 부족합니다]' } });
  const body: any = await (await post('/api/orders/buy', { code: '005930', qty: 1, type: 'market', confirm: true })).json();
  assert.equal(body.outcome, 'rejected');
  assert.equal(body.fill, undefined);
  assert.equal(fake.apiCalls().length, 1);
});

// ── 취소·정정 ─────────────────────────────────────────

test('cancel without confirm is only a preview: nothing sent, nothing recorded', async () => {
  const { post, fake, orderLog } = setup(['buy']);
  const r = await post('/api/orders/cancel', { orderNo: '0000123', code: '005930' });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.preview, true);
  assert.deepEqual(body.order, { action: 'cancel', orderNo: '0000123', code: '005930', qty: 0, price: null, mode: 'mock' });
  assert.match(body.message, /confirm/);
  assert.equal(fake.calls.length, 0);
  assert.equal(orderLog.recent(10).length, 0);
});

test('confirmed cancel sends kt10003 once (qty 0 = everything left) and is recorded with the original order number', async () => {
  const { post, fake, orderLog } = setup(['sell']);
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000124', base_orig_ord_no: '0000123', cncl_qty: '000000000010', return_msg: '매수취소 주문입력이 완료되었습니다' }));
  const r = await post('/api/orders/cancel', { orderNo: '0000123', code: '005930', confirm: true });
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.outcome, 'accepted');
  assert.equal(body.orderNo, '0000124');
  assert.match(body.message, /취소/);
  const calls = fake.apiCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['api-id'], 'kt10003');
  assert.deepEqual(calls[0].body, { dmst_stex_tp: 'KRX', orig_ord_no: '0000123', stk_cd: '005930', cncl_qty: '0' });
  const [entry] = orderLog.recent(1);
  assert.equal(entry.side, 'cancel');
  assert.equal(entry.originalOrderNo, '0000123');
  assert.equal(entry.orderNo, '0000124');
  assert.equal(entry.qty, 0);
  assert.equal(entry.type, null);
  assert.equal(entry.outcome, 'accepted');
  assert.equal(entry.broker, 'kiwoom');
});

test('cancel with a quantity cancels only that many', async () => {
  const { post, fake } = setup(['buy']);
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000124' }));
  await post('/api/orders/cancel', { orderNo: '0000123', code: '005930', qty: 3, confirm: true });
  assert.equal(fake.apiCalls()[0].body.cncl_qty, '3');
});

test('confirmed modify sends kt10002 with the new quantity and price and is recorded', async () => {
  const { post, fake, orderLog } = setup(['buy']);
  fake.reply('/api/dostk/ordr', ok({ ord_no: '0000140', base_orig_ord_no: '0000139', mdfy_qty: '000000000005', return_msg: '매수정정 주문입력이 완료되었습니다' }),
    ok({ ord_no: '0000141' }));
  const preview: any = await (await post('/api/orders/modify', { orderNo: '0000139', code: '005930', qty: 5, price: 74000 })).json();
  assert.deepEqual(preview.order, { action: 'modify', orderNo: '0000139', code: '005930', qty: 5, price: 74000, mode: 'mock' });
  assert.equal(fake.calls.length, 0);

  const r = await post('/api/orders/modify', { orderNo: '0000139', code: '005930', qty: 5, price: 74000, confirm: true });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { orderNo: string }).orderNo, '0000140');
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt10002');
  assert.deepEqual(sent.body, { dmst_stex_tp: 'KRX', orig_ord_no: '0000139', stk_cd: '005930', mdfy_qty: '5', mdfy_uv: '74000' });
  const [entry] = orderLog.recent(1);
  assert.equal(entry.side, 'modify');
  assert.equal(entry.price, 74000);
  assert.equal(entry.originalOrderNo, '0000139');
  assert.equal(entry.broker, 'kiwoom');

  await post('/api/orders/modify', { orderNo: '0000141', code: '005930', price: 74100, confirm: true });
  assert.equal(fake.apiCalls()[1].body.mdfy_qty, '0', 'no qty = everything left');
});

test('cancel and modify report rejected and unknown like orders, and are never resent', async () => {
  const { post, fake, orderLog } = setup(['buy']);
  fake.reply('/api/dostk/ordr', { body: { return_code: 20, return_msg: '[2000:취소가능수량이 없습니다]' } }, new Error('The operation was aborted due to timeout'));
  const rejected = await post('/api/orders/cancel', { orderNo: '0000123', code: '005930', confirm: true });
  assert.equal(rejected.status, 422);
  assert.equal(((await rejected.json()) as { outcome: string }).outcome, 'rejected');
  const unknown = await post('/api/orders/modify', { orderNo: '0000123', code: '005930', price: 74000, confirm: true });
  assert.equal(unknown.status, 500);
  const body: any = await unknown.json();
  assert.equal(body.outcome, 'unknown');
  assert.match(body.error, /다시/);
  assert.equal(fake.apiCalls().length, 2);
  assert.deepEqual(orderLog.recent(2).map((e) => [e.side, e.outcome]), [['modify', 'unknown'], ['cancel', 'rejected']]);
});

test('invalid cancel and modify requests are refused before Kiwoom', async () => {
  const { post, fake } = setup(['buy', 'sell']);
  const bad: Array<[string, Record<string, unknown>]> = [
    ['cancel', { code: '005930' }],
    ['cancel', { orderNo: 'abc', code: '005930' }],
    ['cancel', { orderNo: '0000123', code: '5930' }],
    ['cancel', { orderNo: '0000123', code: '005930', qty: -1 }],
    ['cancel', { orderNo: '0000123', code: '005930', qty: 1.5 }],
    ['cancel', { orderNo: '0000123', code: '005930', price: 75000 }],
    ['cancel', { orderNo: '0000123', code: '005930', confirm: 'yes' }],
    ['modify', { orderNo: '0000123', code: '005930' }],
    ['modify', { orderNo: '0000123', code: '005930', price: 0 }],
  ];
  for (const [action, b] of bad) {
    const r = await post(`/api/orders/${action}`, { ...b, confirm: b.confirm ?? true });
    assert.equal(r.status, 400, `${action} ${JSON.stringify(b)}`);
    assert.match(((await r.json()) as { error: string }).error, /[가-힣]/);
  }
  assert.equal(fake.calls.length, 0);
});

test('cancel and modify need buy or sell', async () => {
  const denied = setup(['info', 'balance']);
  for (const action of ['cancel', 'modify']) {
    assert.equal((await denied.post(`/api/orders/${action}`, { orderNo: '1', code: '005930', price: 1 })).status, 403);
  }
  assert.equal(denied.fake.calls.length, 0);
  const seller = setup(['sell']);
  assert.equal((await seller.post('/api/orders/cancel', { orderNo: '1', code: '005930' })).status, 200);
});

test('the admin order log shows cancels and modifies as 취소 and 정정, and old buy/sell entries still read', async () => {
  const { app, orderLog } = setup();
  const common = { userId: 'u', userName: '홍길동', email: null, mode: 'mock' as const, code: '005930', outcome: 'accepted' as const, message: '' };
  orderLog.append({ ...common, at: '2026-12-09T01:00:00.000Z', side: 'buy', qty: 7, type: 'market', price: null, orderNo: '0000100' });
  orderLog.append({ ...common, at: '2026-12-09T01:01:00.000Z', side: 'buy', qty: 1, type: 'limit-ioc', price: 75000, orderNo: '0000101' });
  orderLog.append({ ...common, at: '2026-12-09T01:02:00.000Z', side: 'cancel', qty: 0, type: null, price: null, orderNo: '0000102', originalOrderNo: '0000101' });
  orderLog.append({ ...common, at: '2026-12-09T01:03:00.000Z', side: 'modify', qty: 5, type: null, price: 74000, orderNo: '0000103', originalOrderNo: '0000100' });
  const html = await (await app.request('/admin', { headers: { 'cf-access-jwt-assertion': 'good' } })).text();
  const rows = html.split('<h2 id="orders">')[1].split('<tr>').slice(2);
  assert.equal(rows.length, 4);
  const [modify, cancel, ioc, market] = rows;
  assert.match(market, /매수[\s\S]*시장가/);
  assert.match(ioc, /지정가\(IOC\) 75000/);
  assert.match(cancel, /취소[\s\S]*잔량 전부[\s\S]*원주문 0000101/);
  assert.match(modify, /정정[\s\S]*>5<[\s\S]*원주문 0000100 → 74000/);
});

test('available refuses a bad query before calling Kiwoom', async () => {
  const { get, fake } = setup(['buy', 'sell']);
  for (const q of ['code=005930&price=75000', 'code=005930&side=hold&price=75000', 'code=005930&side=buy', 'code=005930&side=buy&price=0',
    'code=005930&side=buy&price=abc', 'code=5930&side=buy&price=75000']) {
    assert.equal((await get(`/api/orders/available?${q}`)).status, 400, q);
  }
  assert.equal(fake.calls.length, 0);
});

// ── 주문 기록: 메일, 보관 기간 ───────────────────────────

test('every kind of order log entry carries the user\'s email, or null for a user without one', async () => {
  const { post, orderLog, store, user } = setup(['buy', 'sell']);
  store.updateUser(user.id, { email: 'hong@example.com' });
  await post('/api/orders/buy', { code: '005930', qty: 1, type: 'market', confirm: true });
  await post('/api/orders/cancel', { orderNo: '1', code: '005930', confirm: true });
  await post('/api/reservations/buy', { code: '005930', qty: 1, type: 'limit', price: 299000, confirm: true });
  await post('/api/reservations/cancel', { seq: '7', registeredDate: '20261210', confirm: true });
  const entries = orderLog.recent(10);
  assert.ok(entries.length >= 3);
  assert.ok(entries.every((e) => e.email === 'hong@example.com'), JSON.stringify(entries.map((e) => [e.side, e.email])));

  store.updateUser(user.id, { email: null });
  await post('/api/orders/sell', { code: '005930', qty: 1, type: 'market', confirm: true });
  assert.equal(orderLog.recent(1)[0].email, null);
});

test('pruneOlderThan drops entries older than the given age and keeps the rest in order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-prune-'));
  const file = join(dir, 'orders.jsonl');
  const log = new OrderLog(file);
  const now = Date.UTC(2026, 11, 12);
  const day = 86_400_000;
  const entry = (ageDays: number, code: string) => ({
    at: new Date(now - ageDays * day).toISOString(), userId: 'u', userName: '홍길동', email: null, mode: 'mock' as const, side: 'buy' as const,
    code, qty: 1, type: 'market' as const, price: null, outcome: 'accepted' as const, orderNo: '1', message: '',
  });
  log.append(entry(400, 'OLD001'));
  log.append(entry(365.5, 'OLD002'));
  log.append(entry(364, 'KEEP01'));
  log.append(entry(0, 'KEEP02'));
  appendFileSync(file, `${JSON.stringify({ ...entry(500, 'OLD003'), email: undefined })}\n`); // 예전 모양 (email 없음)

  assert.equal(log.pruneOlderThan(365 * day, now), 3);
  assert.deepEqual(log.recent(10).map((e) => e.code), ['KEEP02', 'KEEP01']);
  assert.equal(readFileSync(file, 'utf8').endsWith('\n'), true);
  assert.equal(log.pruneOlderThan(365 * day, now), 0, 'nothing left to drop');
  log.append(entry(0, 'KEEP03'));
  assert.deepEqual(log.recent(10).map((e) => e.code), ['KEEP03', 'KEEP02', 'KEEP01']);
});

test('pruneOlderThan on a missing or empty file does nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-prune-'));
  assert.equal(new OrderLog(join(dir, 'none.jsonl')).pruneOlderThan(1000, Date.now()), 0);
  const file = join(dir, 'empty.jsonl');
  appendFileSync(file, '');
  assert.equal(new OrderLog(file).pruneOlderThan(1000, Date.now()), 0);
});

test('the admin order log shows the email, and lines written before the email field existed still render', async () => {
  const { app, orderLog, dir } = setup();
  const common = {
    userId: 'u', userName: '홍길동', mode: 'mock' as const, side: 'buy' as const, code: '005930', qty: 1, type: 'market' as const, price: null,
    outcome: 'accepted' as const, orderNo: '0000100', message: '',
  };
  appendFileSync(join(dir, 'orders.jsonl'), `${JSON.stringify({ ...common, at: '2026-12-09T01:00:00.000Z' })}\n`); // email 필드 없는 예전 줄
  orderLog.append({ ...common, at: '2026-12-09T01:01:00.000Z', email: '<b>x</b>@example.com', orderNo: '0000101' });
  const html = await (await app.request('/admin', { headers: { 'cf-access-jwt-assertion': 'good' } })).text();
  const rows = html.split('<h2 id="orders">')[1].split('<tr>').slice(2);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /&lt;b&gt;x&lt;\/b&gt;@example\.com/, 'escaped');
  assert.doesNotMatch(rows[0], /<b>x<\/b>/);
  assert.match(rows[1], /0000100/);
  assert.doesNotMatch(rows[1], /undefined|null/);
});
