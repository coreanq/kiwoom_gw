/** 시세 쪽 새 기능: 투자자 수급, 체결강도, 시간외단일가, 공매도·신용, 순위, 테마, 업종, ETF, 뉴스, 종목 실적 */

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

function setup(permissions: Permission[] = ['info'], opts: { slowTrGapMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-mdata-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store,
    brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), now: () => NOW, fillCheckWaitsMs: [0, 0, 0], slowTrGapMs: opts.slowTrGapMs ?? 0 }),
    orderLog,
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

const ok = (body: Record<string, unknown>, headers?: Record<string, string>) => ({ body: { return_code: 0, return_msg: '', ...body }, headers });

async function json(r: Response): Promise<any> {
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
}

async function refused(get: (p: string) => Response | Promise<Response>, path: string, status = 400) {
  const r = await get(path);
  assert.equal(r.status, status, path);
  assert.match(((await r.json()) as { error: string }).error, /[가-힣]/, path);
}

// ── 종목 기본정보: 실적 ─────────────────────────────────────

test('stock info also returns sales, operating profit and net income (억원) from ka10001', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', ok({ stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '-75000', sale_amt: '3008709', bus_pro: '327260', cup_nga: '-154871' }));
  const body = await json(await get('/api/stocks/005930'));
  assert.equal(body.sales, 3008709);
  assert.equal(body.operatingProfit, 327260);
  assert.equal(body.netIncome, -154871);
  assert.equal(body.price, 75000);
});

// ── 종목별 투자자 수급 ─────────────────────────────────────

const investorRow = {
  dt: '20241107', cur_prc: '+61300', pre_sig: '2', pred_pre: '+4000', flu_rt: '+698', acc_trde_qty: '1105968', acc_trde_prica: '64215',
  ind_invsr: '1584', frgnr_invsr: '-61779', orgn: '60195', fnnc_invt: '25514', insrnc: '0', invtrt: '0', etc_fnnc: '34619', bank: '4',
  penfnd_etc: '-1', samo_fund: '58', natn: '0', etc_corp: '0', natfor: '1',
};

test('investors calls ka10059 for today (KST) by amount, reads the rate as hundredths, and lists each investor group', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', ok({ stk_invsr_orgn: [investorRow] }));
  const body = await json(await get('/api/stocks/005930/investors'));
  assert.equal(body.code, '005930');
  assert.equal(body.by, 'amount');
  assert.equal(body.unit, '백만원');
  assert.deepEqual(body.rows[0], {
    date: '20241107', price: 61300, change: 4000, changeRate: 6.98, volume: 1105968, amount: 64215,
    individual: 1584, foreign: -61779, institution: 60195, financialInvestment: 25514, insurance: 0, investmentTrust: 0,
    otherFinance: 34619, bank: 4, pensionFund: -1, privateFund: 58, government: 0, otherCorp: 0, domesticForeign: 1,
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10059');
  assert.ok(sent.url.endsWith('/api/dostk/stkinfo'));
  assert.deepEqual(sent.body, { dt: TODAY, stk_cd: '005930', amt_qty_tp: '1', trde_tp: '0', unit_tp: '1' });
});

test('investors by quantity on a given date, limited to count rows', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', ok({ stk_invsr_orgn: [investorRow, { ...investorRow, dt: '20241106' }, { ...investorRow, dt: '20241105' }] }));
  const body = await json(await get('/api/stocks/005930/investors?date=20241107&by=qty&count=2'));
  assert.equal(body.unit, '주');
  assert.equal(body.rows.length, 2);
  assert.deepEqual(fake.apiCalls()[0].body, { dt: '20241107', stk_cd: '005930', amt_qty_tp: '2', trde_tp: '0', unit_tp: '1' });
});

test('investors total calls ka10061 for a period and reads Kiwoom\'s "--" as a minus sign', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', ok({ stk_invsr_orgn_tot: [{
    ind_invsr: '--28837', frgnr_invsr: '--40142', orgn: '+64891', fnnc_invt: '+72584', insrnc: '--9071', invtrt: '--7790', etc_fnnc: '+35307',
    bank: '+526', penfnd_etc: '--22783', samo_fund: '--3881', natn: '0', etc_corp: '+1974', natfor: '+2114',
  }] }));
  const body = await json(await get('/api/stocks/005930/investors/total?from=20241007'));
  assert.deepEqual(body, {
    code: '005930', from: '20241007', to: TODAY, by: 'amount', unit: '백만원',
    individual: -28837, foreign: -40142, institution: 64891, financialInvestment: 72584, insurance: -9071, investmentTrust: -7790,
    otherFinance: 35307, bank: 526, pensionFund: -22783, privateFund: -3881, government: 0, otherCorp: 1974, domesticForeign: 2114,
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10061');
  assert.deepEqual(sent.body, { stk_cd: '005930', strt_dt: '20241007', end_dt: TODAY, amt_qty_tp: '1', trde_tp: '0', unit_tp: '1' });
});

test('investors total needs a start date no later than the end date', async () => {
  const { get, fake } = setup();
  for (const q of ['', '?from=2024', '?from=20241107&to=20241001', '?from=20241001&by=shares']) {
    await refused(get, `/api/stocks/005930/investors/total${q}`);
  }
  await refused(get, '/api/stocks/005930/investors?date=11-07');
  await refused(get, '/api/stocks/005930/investors?count=0');
  assert.equal(fake.calls.length, 0);
});

test('market investors calls ka10063 for one investor group across the market', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/mrkcond', ok({ opmr_invsr_trde: [{
    stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '-64000', pre_sig: '5', pred_pre: '-100', flu_rt: '-0.16', acc_trde_qty: '100',
    netprps_amt: '+500', buy_amt: '+800', sell_amt: '--300', netprps_qty: '-1083000', buy_qty: '+1113000', sell_qty: '--30000',
  }] }));
  const body = await json(await get('/api/market/investors?investor=institution&market=kosdaq'));
  assert.equal(body.investor, 'institution');
  assert.deepEqual(body.rows[0], {
    code: '005930', name: '삼성전자', price: 64000, change: -100, changeRate: -0.16, volume: 100,
    netAmount: 500, buyAmount: 800, sellAmount: 300, netQty: -1083000, buyQty: 1113000, sellQty: 30000, // 매도는 크기만, 순매수는 부호 그대로
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10063');
  assert.deepEqual(sent.body, { mrkt_tp: '101', amt_qty_tp: '1', invsr: '7', frgn_all: '0', smtm_netprps_tp: '0', stex_tp: '1' });

  await get('/api/market/investors');
  assert.deepEqual(fake.apiCalls()[1].body, { mrkt_tp: '000', amt_qty_tp: '1', invsr: '6', frgn_all: '0', smtm_netprps_tp: '0', stex_tp: '1' });
  await refused(get, '/api/market/investors?investor=alien');
  await refused(get, '/api/market/investors?investor=financial', 400);
});

// ── 체결강도·시간외단일가·공매도·신용 ─────────────────────────

test('strength: time rows from ka10046 by default, day rows from ka10047', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/mrkcond',
    ok({ cntr_str_tm: [{ cntr_tm: '163713', cur_prc: '+156600', pred_pre: '+34900', pred_pre_sig: '2', flu_rt: '+28.68', trde_qty: '-1',
      acc_trde_prica: '14449', acc_trde_qty: '113636', cntr_str: '172.01', cntr_str_5min: '172.01', cntr_str_20min: '172.01', cntr_str_60min: '170.67', stex_tp: 'KRX' }] }),
    ok({ cntr_str_daly: [{ dt: '20241128', cur_prc: '+219000', pred_pre: '+14000', pred_pre_sig: '2', flu_rt: '+6.83', trde_qty: '', acc_trde_prica: '2',
      acc_trde_qty: '8', cntr_str: '0.00', cntr_str_5min: '201.54', cntr_str_20min: '139.37', cntr_str_60min: '172.06' }] }));
  const time = await json(await get('/api/stocks/005930/strength'));
  assert.equal(time.period, 'time');
  assert.deepEqual(time.rows[0], {
    time: '163713', price: 156600, change: 34900, changeRate: 28.68, volume: -1, accVolume: 113636, accAmount: 14449,
    strength: 172.01, strength5: 172.01, strength20: 172.01, strength60: 170.67,
  });
  const day = await json(await get('/api/stocks/005930/strength?period=day'));
  assert.deepEqual(day.rows[0], {
    date: '20241128', price: 219000, change: 14000, changeRate: 6.83, volume: null, accVolume: 8, accAmount: 2,
    strength: 0, strength5: 201.54, strength20: 139.37, strength60: 172.06,
  });
  const [a, b] = fake.apiCalls();
  assert.equal(a.headers['api-id'], 'ka10046');
  assert.equal(b.headers['api-id'], 'ka10047');
  assert.deepEqual(a.body, { stk_cd: '005930' });
  assert.deepEqual(b.body, { stk_cd: '005930' });
  await refused(get, '/api/stocks/005930/strength?period=week');
});

test('after-hours calls ka10087 and returns the single-price quote with five levels each side', async () => {
  const { get, fake } = setup();
  const d: Record<string, string> = {
    bid_req_base_tm: '164000', ovt_sigpric_cur_prc: '-75100', ovt_sigpric_pred_pre: '-100', ovt_sigpric_flu_rt: '-0.13', ovt_sigpric_acc_trde_qty: '5300',
    ovt_sigpric_sel_bid_tot_req: '900', ovt_sigpric_buy_bid_tot_req: '1200',
  };
  for (let n = 1; n <= 5; n += 1) {
    d[`ovt_sigpric_sel_bid_${n}`] = n <= 2 ? `+${75100 + n * 100}` : '-0';
    d[`ovt_sigpric_sel_bid_qty_${n}`] = String(n * 10);
    d[`ovt_sigpric_buy_bid_${n}`] = `-${75100 - n * 100}`;
    d[`ovt_sigpric_buy_bid_qty_${n}`] = String(n);
  }
  fake.reply('/api/dostk/mrkcond', ok(d));
  const body = await json(await get('/api/stocks/005930/after-hours'));
  assert.deepEqual(body, {
    code: '005930', time: '164000', price: 75100, change: -100, changeRate: -0.13, volume: 5300,
    asks: [{ price: 75200, qty: 10 }, { price: 75300, qty: 20 }],
    bids: [1, 2, 3, 4, 5].map((n) => ({ price: 75100 - n * 100, qty: n })),
    totalAskQty: 900, totalBidQty: 1200,
  });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka10087');
  assert.deepEqual(fake.apiCalls()[0].body, { stk_cd: '005930' });
});

test('short selling calls ka10014 on /shsa for a period (default: the last 30 days)', async () => {
  const { get, fake } = setup();
  const row = { dt: '20250519', close_pric: '-55800', pred_pre_sig: '5', pred_pre: '-1000', flu_rt: '-1.76', trde_qty: '9802105', shrts_qty: '841407',
    ovr_shrts_qty: '6424755', trde_wght: '+8.58', shrts_trde_prica: '46985302', shrts_avg_pric: '55841' };
  fake.reply('/api/dostk/shsa', ok({ shrts_trnsn: [row] }), ok({ shrts_trnsn: [row] }));
  const body = await json(await get('/api/stocks/005930/short'));
  assert.deepEqual(body.rows[0], {
    date: '20250519', close: 55800, change: -1000, changeRate: -1.76, volume: 9802105, shortQty: 841407, shortQtyTotal: 6424755,
    shortWeight: 8.58, shortAmount: 46985302, shortAvgPrice: 55841,
  });
  const [first] = fake.apiCalls();
  assert.equal(first.headers['api-id'], 'ka10014');
  assert.ok(first.url.endsWith('/api/dostk/shsa'));
  assert.deepEqual(first.body, { stk_cd: '005930', tm_tp: '1', strt_dt: '20261111', end_dt: TODAY });
  await get('/api/stocks/005930/short?from=20250501&to=20250519');
  assert.deepEqual(fake.apiCalls()[1].body, { stk_cd: '005930', tm_tp: '1', strt_dt: '20250501', end_dt: '20250519' });
});

test('credit calls ka10013 (융자) for a date', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', ok({ crd_trde_trend: [{ dt: '20241101', cur_prc: '-65100', pred_pre_sig: '5', pred_pre: '-100', trde_qty: '10',
    new: '12', rpya: '3', remn: '450', amt: '2900', pre: '+9', shr_rt: '+0.12', remn_rt: '+0.08' }] }));
  const body = await json(await get('/api/stocks/005930/credit?date=20241104'));
  assert.deepEqual(body.rows[0], {
    date: '20241101', price: 65100, change: -100, volume: 10, loanNew: 12, loanRepaid: 3, loanBalance: 450, loanAmount: 2900,
    loanBalanceChange: 9, supplyRate: 0.12, balanceRate: 0.08,
  });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka10013');
  assert.deepEqual(fake.apiCalls()[0].body, { stk_cd: '005930', dt: '20241104', qry_tp: '1' });
});

// ── 순위 ─────────────────────────────────────────────

/** [주소 뒤 질의, api-id, 목록 키, 보내야 할 본문 전체] */
const RANK_CASES: Array<[string, string, string, Record<string, string>]> = [
  ['change', 'ka10027', 'pred_pre_flu_rt_upper',
    { mrkt_tp: '000', sort_tp: '1', trde_qty_cnd: '0000', stk_cnd: '0', crd_cnd: '0', updown_incls: '1', pric_cnd: '0', trde_prica_cnd: '0', stex_tp: '1' }],
  ['change?direction=down&market=kospi', 'ka10027', 'pred_pre_flu_rt_upper',
    { mrkt_tp: '001', sort_tp: '3', trde_qty_cnd: '0000', stk_cnd: '0', crd_cnd: '0', updown_incls: '1', pric_cnd: '0', trde_prica_cnd: '0', stex_tp: '1' }],
  ['volume?market=kosdaq', 'ka10030', 'tdy_trde_qty_upper',
    { mrkt_tp: '101', sort_tp: '1', mang_stk_incls: '0', crd_tp: '0', trde_qty_tp: '0', pric_tp: '0', trde_prica_tp: '0', mrkt_open_tp: '0', stex_tp: '1' }],
  ['amount', 'ka10032', 'trde_prica_upper', { mrkt_tp: '000', mang_stk_incls: '1', stex_tp: '1' }],
  ['surge', 'ka10023', 'trde_qty_sdnin', { mrkt_tp: '000', sort_tp: '2', tm_tp: '2', trde_qty_tp: '5', stk_cnd: '0', pric_tp: '0', stex_tp: '1' }],
  ['surge?direction=down', 'ka10023', 'trde_qty_sdnin', { mrkt_tp: '000', sort_tp: '4', tm_tp: '2', trde_qty_tp: '5', stk_cnd: '0', pric_tp: '0', stex_tp: '1' }],
  ['expected', 'ka10029', 'exp_cntr_flu_rt_upper', { mrkt_tp: '000', sort_tp: '1', trde_qty_cnd: '0', stk_cnd: '0', crd_cnd: '0', pric_cnd: '0', stex_tp: '1' }],
  ['expected?direction=down', 'ka10029', 'exp_cntr_flu_rt_upper', { mrkt_tp: '000', sort_tp: '4', trde_qty_cnd: '0', stk_cnd: '0', crd_cnd: '0', pric_cnd: '0', stex_tp: '1' }],
  ['credit', 'ka10033', 'crd_rt_upper', { mrkt_tp: '000', trde_qty_tp: '0', stk_cnd: '0', updown_incls: '1', crd_cnd: '0', stex_tp: '1' }],
  ['after-hours', 'ka10098', 'ovt_sigpric_flu_rt_rank', { mrkt_tp: '000', sort_base: '1', stk_cnd: '0', trde_qty_cnd: '0', crd_cnd: '0', trde_prica: '0' }],
  ['after-hours?direction=down', 'ka10098', 'ovt_sigpric_flu_rt_rank', { mrkt_tp: '000', sort_base: '3', stk_cnd: '0', trde_qty_cnd: '0', crd_cnd: '0', trde_prica: '0' }],
  ['after-market', 'ka11310', 'result_list', {
    mrkt_tp: '000', qry_tp: '1', updown_incls: '1', stk_tp: '0', trde_qty_tp: '0', crd_tp: '0', pric_tp: '0', pric_cnd_usr: '0',
    mac_tp: '0', mac_cnd_usr: '0', trde_prica_tp: '0', trde_prica_cnd_usr: '0', stex_tp: '3' }],
  ['after-market?direction=down', 'ka11310', 'result_list', {
    mrkt_tp: '000', qry_tp: '3', updown_incls: '1', stk_tp: '0', trde_qty_tp: '0', crd_tp: '0', pric_tp: '0', pric_cnd_usr: '0',
    mac_tp: '0', mac_cnd_usr: '0', trde_prica_tp: '0', trde_prica_cnd_usr: '0', stex_tp: '3' }],
  ['foreign', 'ka90009', 'frgnr_orgn_trde_upper', { mrkt_tp: '000', amt_qty_tp: '1', qry_dt_tp: '0', stex_tp: '1' }],
  ['institution?direction=down', 'ka90009', 'frgnr_orgn_trde_upper', { mrkt_tp: '000', amt_qty_tp: '1', qry_dt_tp: '0', stex_tp: '1' }],
  ['investor', 'ka10065', 'opmr_invsr_trde_upper', { trde_tp: '1', mrkt_tp: '000', orgn_tp: '9000', amt_qty_tp: '1' }],
  ['investor?direction=down&investor=pension', 'ka10065', 'opmr_invsr_trde_upper', { trde_tp: '2', mrkt_tp: '000', orgn_tp: '6000', amt_qty_tp: '1' }],
  ['streak', 'ka10131', 'orgn_frgnr_cont_trde_prst', { dt: '1', mrkt_tp: '001', netslmt_tp: '2', stk_inds_tp: '0', amt_qty_tp: '0', stex_tp: '1' }],
  ['streak?market=kosdaq', 'ka10131', 'orgn_frgnr_cont_trde_prst', { dt: '1', mrkt_tp: '101', netslmt_tp: '2', stk_inds_tp: '0', amt_qty_tp: '0', stex_tp: '1' }],
];

test('each ranking sends its own Kiwoom codes (sort, market, conditions) to its own api id on /rkinfo or /frgnistt', async () => {
  for (const [q, apiId, listKey, expected] of RANK_CASES) {
    const { get, fake } = setup();
    fake.reply(apiId === 'ka10131' ? '/api/dostk/frgnistt' : '/api/dostk/rkinfo', ok({ [listKey]: [] }));
    const body = await json(await get(`/api/rankings/${q}`));
    assert.deepEqual(body.rows, [], q);
    const [sent] = fake.apiCalls();
    assert.equal(sent.headers['api-id'], apiId, q);
    assert.deepEqual(sent.body, expected, q);
  }
});

test('ranking rows are readable: price-change rankings', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/rkinfo', ok({ pred_pre_flu_rt_upper: [
    { stk_cls: '0', stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '+74800', pred_pre_sig: '1', pred_pre: '+17200', flu_rt: '+29.86', sel_req: '207', buy_req: '3820638', now_trde_qty: '446203', cntr_str: '346.54', cnt: '4' },
    { stk_cls: '0', stk_cd: '000660', stk_nm: 'SK하이닉스', cur_prc: '+12000', pred_pre: '+2380', flu_rt: '+24.74', now_trde_qty: '6', cntr_str: '500.00' },
  ] }));
  const body = await json(await get('/api/rankings/change?count=1'));
  assert.deepEqual(body, {
    kind: 'change', market: 'all', direction: 'up',
    rows: [{ rank: 1, code: '005930', name: '삼성전자', price: 74800, change: 17200, changeRate: 29.86, volume: 446203, strength: 346.54 }],
    truncated: false,
  });
});

test('after-market ranking (ka11310) strips the _AL suffix from codes', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/rkinfo', ok({ result_list: [{ rank: '1', stk_cd: '161000_AL', stk_nm: '애경케미칼', cur_prc: '+12180', pred_pre_sig: '2', pred_pre: '+230',
    flu_rt: '+1.92', sel_req: '5193', buy_req: '12865', trde_qty: '171203', cntr_str: '69.12', pred_rt: '+100.43', trde_prica: '2089' }] }));
  const body = await json(await get('/api/rankings/after-market'));
  assert.equal(body.unit, '거래대금 백만원');
  assert.deepEqual(body.rows[0], {
    rank: 1, code: '161000', name: '애경케미칼', price: 12180, change: 230, changeRate: 1.92, volume: 171203, strength: 69.12, volumeVsPrevDay: 100.43, amount: 2089,
  });
});

test('foreign and institution rankings read their own net-buy or net-sell columns of ka90009', async () => {
  const row = {
    for_netslmt_stk_cd: '000001', for_netslmt_stk_nm: '외국인매도', for_netslmt_amt: '-130811', for_netslmt_qty: '-50312',
    for_netprps_stk_cd: '000002', for_netprps_stk_nm: '외국인매수', for_netprps_amt: '+5000', for_netprps_qty: '+100',
    orgn_netslmt_stk_cd: '000003', orgn_netslmt_stk_nm: '기관매도', orgn_netslmt_amt: '-700', orgn_netslmt_qty: '-7',
    orgn_netprps_stk_cd: '000004', orgn_netprps_stk_nm: '기관매수', orgn_netprps_amt: '+800', orgn_netprps_qty: '+8',
  };
  const cases: Array<[string, Record<string, unknown>]> = [
    ['foreign', { rank: 1, code: '000002', name: '외국인매수', netAmount: 5000, netQty: 100 }],
    ['foreign?direction=down', { rank: 1, code: '000001', name: '외국인매도', netAmount: -130811, netQty: -50312 }],
    ['institution', { rank: 1, code: '000004', name: '기관매수', netAmount: 800, netQty: 8 }],
    ['institution?direction=down', { rank: 1, code: '000003', name: '기관매도', netAmount: -700, netQty: -7 }],
  ];
  for (const [q, expected] of cases) {
    const { get, fake } = setup();
    fake.reply('/api/dostk/rkinfo', ok({ frgnr_orgn_trde_upper: [row] }));
    assert.deepEqual((await json(await get(`/api/rankings/${q}`))).rows, [expected], q);
  }
});

test('investor and streak ranking rows', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/rkinfo', ok({ opmr_invsr_trde_upper: [{ stk_cd: '005930', stk_nm: '삼성전자', sel_qty: '-39420', buy_qty: '+73452', netslmt: '+34033' }] }));
  fake.reply('/api/dostk/frgnistt', ok({ orgn_frgnr_cont_trde_prst: [{
    rank: '1', stk_cd: '005930', stk_nm: '삼성전자', prid_stkpc_flu_rt: '-5.80', orgn_nettrde_amt: '+48', orgn_nettrde_qty: '+173', orgn_cont_netprps_dys: '+1',
    orgn_cont_netprps_qty: '+173', orgn_cont_netprps_amt: '+48', frgnr_nettrde_qty: '+0', frgnr_nettrde_amt: '+0', frgnr_cont_netprps_dys: '+1',
    frgnr_cont_netprps_qty: '+1', frgnr_cont_netprps_amt: '+0', nettrde_qty: '+173', nettrde_amt: '+48', tot_cont_netprps_dys: '+2',
    tot_cont_nettrde_qty: '+174', tot_cont_netprps_amt: '+48' }] }));
  const investor = await json(await get('/api/rankings/investor?investor=foreign'));
  assert.equal(investor.investor, 'foreign');
  assert.deepEqual(investor.rows, [{ rank: 1, code: '005930', name: '삼성전자', sellAmount: 39420, buyAmount: 73452, netAmount: 34033 }]);
  const streak = await json(await get('/api/rankings/streak'));
  assert.equal(streak.market, 'kospi');
  assert.deepEqual(streak.rows, [{
    rank: 1, code: '005930', name: '삼성전자', periodChangeRate: -5.8,
    institutionStreakDays: 1, institutionStreakAmount: 48, foreignStreakDays: 1, foreignStreakAmount: 0, totalStreakDays: 2, totalStreakAmount: 48,
  }]);
});

test('ranking options are checked before calling Kiwoom', async () => {
  const { get, fake } = setup();
  for (const q of ['nope', 'change?market=nyse', 'change?direction=sideways', 'change?count=0', 'change?count=101', 'volume?direction=down',
    'amount?direction=up', 'streak?market=all', 'change?investor=foreign', 'investor?investor=alien', 'constructor']) {
    await refused(get, `/api/rankings/${q}`);
  }
  assert.equal(fake.calls.length, 0);
  const denied = setup(['balance']);
  await refused(denied.get, '/api/rankings/change', 403);
});

// ── 테마 ─────────────────────────────────────────────

test('themes call ka90001: all themes by today\'s change, by name, by stock, or by period return', async () => {
  const { get, fake } = setup();
  const grp = { thema_grp_cd: '319', thema_nm: '건강식품', stk_num: '5', flu_sig: '2', flu_rt: '+0.02', rising_stk_num: '1', fall_stk_num: '0', dt_prft_rt: '+157.80', main_stk: '삼성전자' };
  for (let i = 0; i < 4; i += 1) fake.reply('/api/dostk/thme', ok({ thema_grp: [grp] }));
  const all = await json(await get('/api/themes'));
  assert.deepEqual(all.rows[0], { code: '319', name: '건강식품', stockCount: 5, changeRate: 0.02, rising: 1, falling: 0, periodReturn: 157.8, mainStocks: '삼성전자' });
  await get(`/api/themes?q=${encodeURIComponent('반도체')}&direction=down`);
  await get('/api/themes?code=005930');
  await get('/api/themes?days=5');
  const bodies = fake.apiCalls().map((c) => c.body);
  assert.ok(fake.apiCalls().every((c) => c.headers['api-id'] === 'ka90001'));
  assert.deepEqual(bodies, [
    { qry_tp: '0', date_tp: '1', flu_pl_amt_tp: '3', stex_tp: '1' },
    { qry_tp: '1', thema_nm: '반도체', date_tp: '1', flu_pl_amt_tp: '4', stex_tp: '1' },
    { qry_tp: '2', stk_cd: '005930', date_tp: '1', flu_pl_amt_tp: '3', stex_tp: '1' },
    { qry_tp: '0', date_tp: '5', flu_pl_amt_tp: '1', stex_tp: '1' },
  ]);
  await refused(get, '/api/themes?q=a&code=005930');
  await refused(get, '/api/themes?days=100');
});

test('theme calls ka90002 and lists its stocks', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/thme', ok({ flu_rt: '+1.20', dt_prft_rt: '+3.40', thema_comp_stk: [{ stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '+57800', flu_sig: '2',
    pred_pre: '+700', flu_rt: '+1.23', acc_trde_qty: '1000', sel_bid: '57900', sel_req: '1', buy_bid: '57800', buy_req: '2', dt_prft_rt_n: '+3.10' }] }));
  const body = await json(await get('/api/themes/319?days=3'));
  assert.deepEqual(body, {
    code: '319', days: 3, changeRate: 1.2, periodReturn: 3.4,
    stocks: [{ code: '005930', name: '삼성전자', price: 57800, change: 700, changeRate: 1.23, volume: 1000, periodReturn: 3.1 }],
  });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka90002');
  assert.deepEqual(fake.apiCalls()[0].body, { date_tp: '3', thema_grp_cd: '319', stex_tp: '1' });
  await refused(get, '/api/themes/abc');
});

// ── 업종 ─────────────────────────────────────────────

test('sectors call ka20003 for every 코스피 or 코스닥 sector index', async () => {
  const { get, fake } = setup();
  const row = { stk_cd: '002', stk_nm: '대형주', cur_prc: '-2379.14', pre_sig: '5', pred_pre: '-326.94', flu_rt: '-12.08', trde_qty: '957', wght: '',
    trde_prica: '44563', upl: '0', rising: '6', stdns: '32', fall: '56', lst: '2', flo_stk_num: '100' };
  fake.reply('/api/dostk/sect', ok({ all_inds_idex: [row] }), ok({ all_inds_idex: [row] }));
  const body = await json(await get('/api/sectors'));
  assert.deepEqual(body, {
    market: 'kospi',
    rows: [{ code: '002', name: '대형주', price: 2379.14, change: -326.94, changeRate: -12.08, volume: 957, amount: 44563,
      rising: 6, unchanged: 32, falling: 56, upperLimit: 0, lowerLimit: 2, listed: 100 }],
  });
  await get('/api/sectors?market=kosdaq');
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [['ka20003', { inds_cd: '001' }], ['ka20003', { inds_cd: '101' }]]);
  await refused(get, '/api/sectors?market=all');
});

test('sector stocks call ka20002 with the market taken from the sector code', async () => {
  const { get, fake } = setup();
  const row = { stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '+68100', pred_pre_sig: '2', pred_pre: '+600', flu_rt: '+0.89', now_trde_qty: '3',
    sel_bid: '0', buy_bid: '+68100', open_pric: '67500', high_pric: '+68100', low_pric: '-66000' };
  for (let i = 0; i < 3; i += 1) fake.reply('/api/dostk/sect', ok({ inds_stkpc: [row] }));
  const body = await json(await get('/api/sectors/013/stocks'));
  assert.deepEqual(body.rows[0], { code: '005930', name: '삼성전자', price: 68100, change: 600, changeRate: 0.89, volume: 3, open: 67500, high: 68100, low: 66000 });
  await get('/api/sectors/101/stocks');
  await get('/api/sectors/201/stocks');
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['ka20002', { mrkt_tp: '0', inds_cd: '013', stex_tp: '1' }],
    ['ka20002', { mrkt_tp: '1', inds_cd: '101', stex_tp: '1' }],
    ['ka20002', { mrkt_tp: '2', inds_cd: '201', stex_tp: '1' }],
  ]);
  await refused(get, '/api/sectors/701/stocks');
  await refused(get, '/api/sectors/1/stocks');
});

test('sector investors call ka10051; index values without a decimal point are read as hundredths and _AL is stripped', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/sect', ok({ inds_netprps: [
    { inds_cd: '001_AL', inds_nm: '종합(KOSPI)', cur_prc: '+265381', pre_smbol: '2', pred_pre: '+9030', flu_rt: '352', trde_qty: '1164', sc_netprps: '+255',
      insrnc_netprps: '+0', invtrt_netprps: '+0', bank_netprps: '+0', jnsinkm_netprps: '+0', endw_netprps: '+0', etc_corp_netprps: '+0', ind_netprps: '-0',
      frgnr_netprps: '-622', native_trmt_frgnr_netprps: '+4', natn_netprps: '+0', samo_fund_netprps: '+1', orgn_netprps: '+601' },
    { inds_cd: '002', inds_nm: '대형주', cur_prc: '2659.64', pred_pre: '-10.50', flu_rt: '-0.39' },
  ] }), ok({ inds_netprps: [] }));
  const body = await json(await get('/api/sectors/investors?date=20241107'));
  assert.equal(body.unit, '억원');
  assert.deepEqual(body.rows[0], {
    code: '001', name: '종합(KOSPI)', price: 2653.81, change: 90.3, changeRate: 3.52, volume: 1164,
    individual: 0, foreign: -622, institution: 601, financialInvestment: 255, insurance: 0, investmentTrust: 0, bank: 0,
    otherFinance: 0, pensionFund: 0, otherCorp: 0, domesticForeign: 4, government: 0, privateFund: 1,
  });
  assert.equal(body.rows[1].price, 2659.64);
  assert.equal(body.rows[1].changeRate, -0.39);
  await get('/api/sectors/investors?market=kosdaq&by=qty');
  const [a, b] = fake.apiCalls();
  assert.equal(a.headers['api-id'], 'ka10051');
  assert.deepEqual(a.body, { mrkt_tp: '0', amt_qty_tp: '0', base_dt: '20241107', stex_tp: '1' });
  assert.deepEqual(b.body, { mrkt_tp: '1', amt_qty_tp: '1', stex_tp: '1' });
});

// ── ETF ─────────────────────────────────────────────

test('etf info (default view) calls ka40002', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/etf', ok({ stk_nm: 'KODEX 200', etfobjt_idex_nm: 'KOSPI200', wonju_pric: '10', etftxon_type: '보유기간과세', etntxon_type: '보유기간과세' }));
  const body = await json(await get('/api/etf/069500'));
  assert.deepEqual(body, { code: '069500', view: 'info', name: 'KODEX 200', indexName: 'KOSPI200', etfTaxType: '보유기간과세', etnTaxType: '보유기간과세' });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka40002');
  assert.deepEqual(fake.apiCalls()[0].body, { stk_cd: '069500' });
});

test('etf returns read the index code from ka40007 and then ask ka40001 for 1 week, 1 month, 6 months and 1 year', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/etf',
    ok({ stk_cls: '20', stk_nm: 'KODEX 200', etfobjt_idex_nm: 'KOSPI200', etfobjt_idex_cd: '207', objt_idex_pre_rt: '10.00', wonju_pric: '-10', etftisl_cntr_array: [] }),
    ...['-1.33', '+2.10', '+5.00', '+12.34'].map((r) => ok({ etfprft_rt_lst: [{ etfprft_rt: r, cntr_prft_rt: '-1.75', for_netprps_qty: '0', orgn_netprps_qty: '' }] })));
  const body = await json(await get('/api/etf/069500?view=returns'));
  assert.deepEqual(body, {
    code: '069500', view: 'returns', indexCode: '207', indexName: 'KOSPI200',
    rows: [
      { period: '1w', etfReturn: -1.33, tradeReturn: -1.75 },
      { period: '1m', etfReturn: 2.1, tradeReturn: -1.75 },
      { period: '6m', etfReturn: 5, tradeReturn: -1.75 },
      { period: '1y', etfReturn: 12.34, tradeReturn: -1.75 },
    ],
  });
  assert.deepEqual(fake.apiCalls().map((c) => [c.headers['api-id'], c.body]), [
    ['ka40007', { stk_cd: '069500' }],
    ['ka40001', { stk_cd: '069500', etfobjt_idex_cd: '207', dt: '0' }],
    ['ka40001', { stk_cd: '069500', etfobjt_idex_cd: '207', dt: '1' }],
    ['ka40001', { stk_cd: '069500', etfobjt_idex_cd: '207', dt: '2' }],
    ['ka40001', { stk_cd: '069500', etfobjt_idex_cd: '207', dt: '3' }],
  ]);
});

test('etf row views: daily (ka40003, tracking values in hundredths), intraday, trades, investors, intraday-investors, nav', async () => {
  const cases: Array<[string, string, Record<string, unknown>, Record<string, unknown>]> = [
    ['daily', 'ka40003', { etfdaly_trnsn: [{ cntr_dt: '20241122', cur_prc: '100535', pre_sig: '3', pred_pre: '0', pre_rt: '0.00', trde_qty: '5', nav: '+100584.57',
      acc_trde_prica: '0', navidex_dispty_rt: '0.10', navetfdispty_rt: '-0.05', trace_eor_rt: '2658', trace_cur_prc: '+164680', trace_pred_pre: '-123', trace_pre_sig: '5' }] },
    { date: '20241122', price: 100535, change: 0, changeRate: 0, volume: 5, nav: 100584.57, gapRate: -0.05, indexGapRate: 0.1, trackingErrorRate: 26.58,
      indexPrice: 1646.8, indexChange: -1.23 }],
    ['intraday', 'ka40006', { stk_nm: 'KODEX 200', etfobjt_idex_nm: 'KOSPI200', etftisl_trnsn: [{ tm: '132211', close_pric: '+4900', pre_sig: '2', pred_pre: '+450',
      flu_rt: '+10.11', trde_qty: '1', nav: '-4548.33', trde_prica: '0', navidex: '-72.38', navetf: '+7.18', trace: '0.00', trace_idex: '+164680', trace_idex_pred_pre: '+123', trace_idex_pred_pre_sig: '2' }] },
    { time: '132211', price: 4900, change: 450, changeRate: 10.11, volume: 1, nav: 4548.33, amount: 0, gapRate: 7.18, trackingErrorRate: 0, index: 1646.8, indexChange: 1.23 }],
    ['trades', 'ka40007', { etfobjt_idex_cd: '207', etftisl_cntr_array: [{ cntr_tm: '130747', cur_prc: '+4900', pre_sig: '2', pred_pre: '+450', trde_qty: '1', stex_tp: 'KRX' }] },
      { time: '130747', price: 4900, change: 450, volume: 1, exchange: 'KRX' }],
    ['investors', 'ka40008', { etfnetprps_qty_array: [{ dt: '20241122', cur_prc_n: '-4450', pre_sig_n: '5', pred_pre_n: '-60', acc_trde_qty: '46', for_netprps_qty: '--10558895', orgn_netprps_qty: '0' }] },
      { date: '20241122', price: 4450, change: -60, volume: 46, foreignNetQty: -10558895, institutionNetQty: 0 }],
    ['intraday-investors', 'ka40010', { etftisl_trnsn: [{ cur_prc: '-4450', pre_sig: '5', pred_pre: '-60', trde_qty: '46', for_netprps: '--10558895' }] },
      { price: 4450, change: -60, volume: 46, foreignNetQty: -10558895 }],
    ['nav', 'ka40009', { etfnavarray: [{ nav: '100584.57', navpred_pre: '+21.21', navflu_rt: '+0.02', trace_eor_rt: '0.01', dispty_rt: '-0.05', stkcnt: '133100',
      base_pric: '4450', for_rmnd_qty: '10', repl_pric: '', conv_pric: '', drstk: '', wonju_pric: '' }] },
    { nav: 100584.57, navChange: 21.21, navChangeRate: 0.02, trackingErrorRate: 0.01, gapRate: -0.05, shares: 133100, basePrice: 4450, foreignQty: 10 }],
  ];
  for (const [view, apiId, reply, row] of cases) {
    const { get, fake } = setup();
    fake.reply('/api/dostk/etf', ok(reply));
    const body = await json(await get(`/api/etf/069500?view=${view}`));
    assert.equal(body.view, view);
    assert.deepEqual(body.rows, [row], view);
    assert.equal(fake.apiCalls()[0].headers['api-id'], apiId, view);
    assert.deepEqual(fake.apiCalls()[0].body, { stk_cd: '069500' }, view);
  }
});

test('etf list calls ka40004 for every ETF', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/etf', ok({ etfall_mrpr: [{ stk_cd: '069500', stk_cls: '19', stk_nm: 'KODEX 200', close_pric: '24200', pre_sig: '3', pred_pre: '0', pre_rt: '0.00',
    trde_qty: '0', nav: '25137.83', trace_eor_rt: '0.00', txbs: '', dvid_bf_base: '', pred_dvida: '', trace_idex_nm: 'KOSPI100', drng: '', trace_idex_cd: '', trace_idex: '24200', trace_flu_rt: '0.00' }] }));
  const body = await json(await get('/api/etfs?count=5'));
  assert.deepEqual(body.rows[0], { code: '069500', name: 'KODEX 200', close: 24200, change: 0, changeRate: 0, volume: 0, nav: 25137.83, trackingErrorRate: 0, indexName: 'KOSPI100', indexChangeRate: 0 });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka40004');
  assert.deepEqual(fake.apiCalls()[0].body, { txon_type: '0', navpre: '0', mngmcomp: '0000', txon_yn: '0', trace_idex: '0', stex_tp: '1' });
});

test('bad etf requests are refused', async () => {
  const { get, fake } = setup();
  await refused(get, '/api/etf/069500?view=chart');
  await refused(get, '/api/etf/69500');
  assert.equal(fake.calls.length, 0);
});

// ── 뉴스 ─────────────────────────────────────────────

const newsRow = { ssil: '20261117', ctim: '083000', nwck: '00083000', nwgbcd: '24', ngbcd: '02', stk_cd: '', nwobj: '11월 17일 장전 조회상위 Top 20종목',
  nwissr: '키움뉴스', nwissgb: '경제', hnam: '', nwadgb: '' };

test('news calls ka07020 with only the filters given, and gives each item an id for news-detail', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/news', ok({ result_list: [newsRow, { ...newsRow, nwadgb: '1', stk_cd: '005930', hnam: '삼성전자' }] }), ok({ result_list: [] }));
  const body = await json(await get(`/api/news?q=${encodeURIComponent('외국인')}&code=005930&date=20261117&press=24`));
  assert.deepEqual(body.rows[0], {
    id: '20261117-00083000-24-02', date: '20261117', time: '083000', title: '11월 17일 장전 조회상위 Top 20종목', press: '키움뉴스', category: '경제',
    code: '', stockName: '', ad: false,
  });
  assert.equal(body.rows[1].ad, true);
  assert.equal(body.rows[1].code, '005930');
  await get('/api/news');
  const [a, b] = fake.apiCalls();
  assert.equal(a.headers['api-id'], 'ka07020');
  assert.deepEqual(a.body, { ssil: '20261117', nwgbcd: '24', schkwd: '외국인', jbbsgb: '3', stk_cd: '005930' });
  assert.deepEqual(b.body, {});
});

test('news detail calls ka07021 with the four parts of the id', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/news', ok({ nwbdy: '<p>본문</p>', ssil: '00000000', nwobj: '', nwissr: '', hnam: '', stk_cd: '' }));
  const body = await json(await get('/api/news/20261117-00083000-24-02'));
  assert.deepEqual(body, { id: '20261117-00083000-24-02', title: '', press: '', code: '', stockName: '', body: '<p>본문</p>' });
  assert.equal(fake.apiCalls()[0].headers['api-id'], 'ka07021');
  // dsgb Y = 상세조회 (비우면 내용만 와서 제목·언론사·종목이 빈다)
  assert.deepEqual(fake.apiCalls()[0].body, { dsgb: 'Y', ssil: '20261117', nwck: '00083000', nwgbcd: '24', ngbcd: '02' });
  await refused(get, '/api/news/not-an-id');
  // 키움 검색어 한도 40byte: 한글 20자·영문 40자까지
  await refused(get, `/api/news?q=${encodeURIComponent('가'.repeat(21))}`);
  await refused(get, `/api/news?q=${'a'.repeat(41)}`);
  assert.equal(fake.apiCalls().length, 1);
  fake.reply('/api/dostk/news', ok({ result_list: [] }));
  assert.equal((await get(`/api/news?q=${encodeURIComponent('가'.repeat(20))}`)).status, 200);
});

test('news (1 call per second at Kiwoom) is spaced per user: the second call waits for the gap', async () => {
  const { get, fake } = setup(['info'], { slowTrGapMs: 200 });
  const started = Date.now();
  await Promise.all([get('/api/news'), get('/api/news')]);
  const elapsed = Date.now() - started;
  assert.equal(fake.apiCalls().filter((c) => c.url.endsWith('/api/dostk/news')).length, 2);
  assert.ok(elapsed >= 190, `the second news call waited (${elapsed}ms)`);
});

test('the new market features need the info permission', async () => {
  const { get, fake } = setup(['balance']);
  for (const p of ['/api/stocks/005930/investors', '/api/stocks/005930/investors/total?from=20241001', '/api/market/investors', '/api/stocks/005930/strength',
    '/api/stocks/005930/after-hours', '/api/stocks/005930/short', '/api/stocks/005930/credit', '/api/themes', '/api/themes/319', '/api/sectors',
    '/api/sectors/001/stocks', '/api/sectors/investors', '/api/etf/069500', '/api/etfs', '/api/news', '/api/news/20261117-00083000-24-02']) {
    assert.equal((await get(p)).status, 403, p);
  }
  assert.equal(fake.calls.length, 0);
});
