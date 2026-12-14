/** 계좌 내역: 지난 날짜 체결(kt00009), 위탁종합거래내역(kt00015), 실현손익(ka10072·73·74·77), 매매일지(ka10170) */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Permission } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

/** 2026-12-10 16:00 UTC = 2026-12-11 01:00 KST */
const NOW = Date.UTC(2026, 11, 10, 16, 0);
const TODAY = '20261211';

function setup(permissions: Permission[] = ['balance']) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-hist-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), now: () => NOW, fillCheckWaitsMs: [0], slowTrGapMs: 0 }), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    now: () => NOW,
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') }); // 키가 이미 묶인 사용자 (처음 묶기는 binding.test.ts)
  const get = (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}.APPKEY-1.SECRET-1` } });
  return { fake, get };
}

const ok = (body: Record<string, unknown>) => ({ body: { return_code: 0, return_msg: '', ...body } });

async function json(r: Response): Promise<any> {
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
}

// ── 지난 날짜 체결 ─────────────────────────────────────

test('fills on a past date call kt00009 and list each execution with its fill number', async () => {
  const { get, fake } = setup(['buy']);
  fake.reply('/api/dostk/acnt', ok({
    sell_grntl_engg_amt: '000000000000', buy_engg_amt: '000000004900', engg_amt: '000000004900',
    acnt_ord_cntr_prst_array: [{
      stk_bond_tp: '1', ord_no: '0000050', stk_cd: 'A069500', trde_tp: '시장가', io_tp_nm: '현금매수', ord_qty: '0000000001', ord_uv: '0000000000',
      cnfm_qty: '0000000000', rsrv_oppo: '', cntr_no: '0000001', acpt_tp: '', orig_ord_no: '0000000', stk_nm: 'KODEX 200', setl_tp: '',
      crd_deal_tp: '', cntr_qty: '0000000001', cntr_uv: '0000004900', comm_ord_tp: '', mdfy_cncl_tp: '', cntr_tm: '13:07:47', dmst_stex_tp: 'KRX', cond_uv: '',
    }],
  }));
  const body = await json(await get('/api/orders/filled?date=20261201'));
  assert.deepEqual(body, {
    date: '20261201',
    totals: { buyAmount: 4900, sellAmount: 0, amount: 4900 },
    orders: [{
      orderNo: '0000050', fillNo: '0000001', code: '069500', name: 'KODEX 200', side: 'buy', orderType: '시장가', orderQty: 1, orderPrice: 0,
      filledQty: 1, filledPrice: 4900, time: '130747', originalOrderNo: null, exchange: 'KRX',
    }],
    truncated: false,
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'kt00009');
  assert.ok(sent.url.endsWith('/api/dostk/acnt'));
  assert.deepEqual(sent.body, { ord_dt: '20261201', stk_bond_tp: '0', mrkt_tp: '0', sell_tp: '0', qry_tp: '1', dmst_stex_tp: '%' });
});

test('fills for today (no date, or today\'s date) still use ka10076', async () => {
  const { get, fake } = setup();
  await json(await get('/api/orders/filled'));
  await json(await get(`/api/orders/filled?date=${TODAY}`));
  assert.deepEqual(fake.apiCalls().map((c) => c.headers['api-id']), ['ka10076', 'ka10076']);
  const r = await get('/api/orders/filled?date=2026-12-01');
  assert.equal(r.status, 400);
  assert.equal(fake.apiCalls().length, 2);
});

// ── 위탁종합거래내역 ─────────────────────────────────────

test('history calls kt00015 for a period and type, newest first', async () => {
  const { get, fake } = setup();
  const row = {
    trde_dt: '20241121', trde_no: '000000001', rmrk_nm: '장내매도', crd_deal_tp_nm: '보통매매', exct_amt: '000000000056798', loan_amt_rpya: '000000000000000',
    entra_remn: '000000994658290', trde_kind_nm: '매매', stk_nm: '삼성전자', trde_amt: '000000000056900', trde_agri_tax: '000000000000102',
    io_tp_nm: '장내매도', stk_cd: 'A005930', trde_qty_jwa_cnt: '1,200', cmsn: '000000000000000', proc_tm: '08:12:35', trde_unit: '56,900', cntr_dt: '20241119',
  };
  for (let i = 0; i < 3; i += 1) fake.reply('/api/dostk/acnt', ok({ trst_ovrl_trde_prps_array: [row] }));
  const body = await json(await get('/api/history?from=20241101&to=20241125&type=sell'));
  assert.deepEqual(body, {
    from: '20241101', to: '20241125', type: 'sell',
    rows: [{
      date: '20241121', tradeNo: '000000001', description: '장내매도', kind: '매매', code: '005930', name: '삼성전자', qty: 1200, unitPrice: 56900,
      amount: 56900, fee: 0, tax: 102, settlement: 56798, cashBalance: 994658290, fillDate: '20241119', time: '081235',
    }],
    truncated: false,
  });
  await get('/api/history?from=20241101');
  await get('/api/history?from=20241101&type=cash');
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['kt00015', { strt_dt: '20241101', end_dt: '20241125', tp: '5', gds_tp: '0', dmst_stex_tp: '%', qry_sort_tp: '1' }],
    ['kt00015', { strt_dt: '20241101', end_dt: TODAY, tp: '0', gds_tp: '0', dmst_stex_tp: '%', qry_sort_tp: '1' }],
    ['kt00015', { strt_dt: '20241101', end_dt: TODAY, tp: '1', gds_tp: '0', dmst_stex_tp: '%', qry_sort_tp: '1' }],
  ]);
});

test('history needs a valid period and type before calling Kiwoom', async () => {
  const { get, fake } = setup();
  for (const q of ['', '?from=2024', '?from=20241125&to=20241101', '?from=20241101&type=dividend']) {
    const r = await get(`/api/history${q}`);
    assert.equal(r.status, 400, q);
  }
  assert.equal(fake.calls.length, 0);
});

// ── 실현손익·매매일지 ─────────────────────────────────────

const pnlTotals = { tot_buy_amt: '0', tot_sell_amt: '474600', rlzt_pl: '179419', trde_cmsn: '940', trde_tax: '852',
  dt_rlzt_pl: [{ dt: '20241128', buy_amt: '0', sell_amt: '474600', tdy_sel_pl: '179419', tdy_trde_cmsn: '940', tdy_trde_tax: '852' }] };
const stockPnl = { stk_nm: '삼성전자', cntr_qty: '1', buy_uv: '97602.96', cntr_pric: '158200', tdy_sel_pl: '59813.04', pl_rt: '+61.28', stk_cd: 'A005930',
  tdy_trde_cmsn: '500', tdy_trde_tax: '284' };

test('pnl for one day: ka10074 totals and daily rows, then ka10073 per stock with strt_dt = end_dt', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/acnt', ok(pnlTotals), ok({ dt_stk_rlzt_pl: [{ ...stockPnl, dt: '20241128' }] }));
  const body = await json(await get('/api/pnl?from=20241128&to=20241128'));
  assert.deepEqual(body, {
    from: '20241128', to: '20241128',
    totals: { buyAmount: 0, sellAmount: 474600, realizedPnl: 179419, fees: 940, taxes: 852 },
    days: [{ date: '20241128', buyAmount: 0, sellAmount: 474600, realizedPnl: 179419, fees: 940, taxes: 852 }],
    stocks: [{ date: '20241128', code: '005930', name: '삼성전자', qty: 1, buyPrice: 97602.96, sellPrice: 158200, realizedPnl: 59813.04, pnlRate: 61.28, fees: 500, taxes: 284 }],
    truncated: false,
  });
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['ka10074', { strt_dt: '20241128', end_dt: '20241128' }],
    ['ka10073', { strt_dt: '20241128', end_dt: '20241128' }],
  ]);
});

test('pnl for a period uses ka10073 per stock and day', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/acnt', ok(pnlTotals), ok({ dt_stk_rlzt_pl: [{ ...stockPnl, dt: '20241127' }] }));
  const body = await json(await get('/api/pnl?from=20241101'));
  assert.equal(body.to, TODAY);
  assert.equal(body.stocks[0].date, '20241127');
  assert.notEqual(body.totals, null);
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['ka10074', { strt_dt: '20241101', end_dt: TODAY }],
    ['ka10073', { strt_dt: '20241101', end_dt: TODAY }],
  ]);
});

test('pnl with a stock code returns only that stock: no account-wide totals or days, and says so', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/acnt', ok({ dt_stk_rlzt_pl: [{ ...stockPnl, dt: '20241127' }] }));
  const body = await json(await get('/api/pnl?from=20241101&code=005930'));
  assert.equal(body.totals, null);
  assert.equal(body.days, null);
  assert.equal(body.note, '종목을 정하면 계좌 전체 합계(totals, days)는 빼고 그 종목(stocks)만 돌려줍니다.');
  assert.equal(body.stocks.length, 1);
  assert.equal(body.stocks[0].code, '005930');
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['ka10073', { stk_cd: '005930', strt_dt: '20241101', end_dt: TODAY }],
  ]);
});

test('pnl today for one stock calls ka10077', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/acnt', ok({ tdy_rlzt_pl: '179439', tdy_rlzt_pl_dtl: [{ ...stockPnl, buy_uv: '97602.9573459', tdy_sel_pl: '59813.0426541' }] }));
  const body = await json(await get('/api/pnl/today?code=005930'));
  assert.deepEqual(body, {
    code: '005930', realizedPnl: 179439,
    rows: [{ code: '005930', name: '삼성전자', qty: 1, buyPrice: 97602.9573459, sellPrice: 158200, realizedPnl: 59813.0426541, pnlRate: 61.28, fees: 500, taxes: 284 }],
  });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka10077');
  assert.deepEqual(fake.apiCalls()[0].body, { stk_cd: '005930' });
  assert.equal((await get('/api/pnl/today')).status, 400);
});

test('journal calls ka10170 for today (no date) or a date', async () => {
  const { get, fake } = setup();
  const diary = { tot_sell_amt: '48240', tot_buy_amt: '48240', tot_cmsn_tax: '30', tot_exct_amt: '-30', tot_pl_amt: '-30', tot_prft_rt: '-0.06',
    tdy_trde_diary: [{ stk_nm: '삼성전자', buy_avg_pric: '48240', buy_qty: '1', sel_avg_pric: '48240', sell_qty: '1', cmsn_alm_tax: '30', pl_amt: '-30',
      sell_amt: '48240', buy_amt: '48240', prft_rt: '-0.06', stk_cd: 'A005930' }] };
  fake.reply('/api/dostk/acnt', ok(diary), ok(diary));
  const body = await json(await get('/api/journal'));
  assert.deepEqual(body, {
    date: TODAY,
    totals: { sellAmount: 48240, buyAmount: 48240, feesAndTaxes: 30, settlement: -30, pnl: -30, pnlRate: -0.06 },
    rows: [{ code: '005930', name: '삼성전자', buyAvgPrice: 48240, buyQty: 1, sellAvgPrice: 48240, sellQty: 1, feesAndTaxes: 30, pnl: -30,
      sellAmount: 48240, buyAmount: 48240, pnlRate: -0.06 }],
    truncated: false,
  });
  await get('/api/journal?date=20261120');
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['ka10170', { ottks_tp: '2', ch_crd_tp: '0' }],
    ['ka10170', { base_dt: '20261120', ottks_tp: '2', ch_crd_tp: '0' }],
  ]);
});

test('history, pnl and journal need the balance permission', async () => {
  const { get, fake } = setup(['info', 'buy', 'sell']);
  for (const p of ['/api/history?from=20241101', '/api/pnl?from=20241101', '/api/pnl/today?code=005930', '/api/journal']) {
    assert.equal((await get(p)).status, 403, p);
  }
  assert.equal(fake.calls.length, 0);
});
