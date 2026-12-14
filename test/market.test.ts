/** 시세 조회 기능: 차트, 호가, 종목 검색, 종목 프로필, 업종 지수 */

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

/** 2026-12-10 16:00 UTC = 2026-12-11 01:00 KST (UTC 날짜와 KST 날짜가 다른 시각) */
const NOW = Date.UTC(2026, 11, 10, 16, 0);

function setup(permissions: Permission[] = ['info'], clock = { now: NOW }) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-market-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), now: () => clock.now, fillCheckWaitsMs: [0, 0, 0] }), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    now: () => clock.now,
  });
  const login = (perms: Permission[]) => {
    const user = store.createUser({ name: '홍길동', mode: 'mock', permissions: perms });
    const { token } = store.redeemInvite(store.createInvite(user.id))!;
    store.updateUser(user.id, { consent: currentConsent() });
    store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') }); // 키가 이미 묶인 사용자 (처음 묶기는 binding.test.ts)
    return (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}.APPKEY-1.SECRET-1` } });
  };
  return { fake, get: login(permissions), login, clock };
}

const ok = (body: Record<string, unknown>, headers?: Record<string, string>) => ({ body: { return_code: 0, return_msg: '', ...body }, headers });

// ── 차트 ─────────────────────────────────────────────

test('day chart calls ka10081 for today (KST) with adjusted prices and returns readable rows, newest first', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/chart', ok({
    stk_cd: '005930',
    stk_dt_pole_chart_qry: [
      { cur_prc: '70100', trde_qty: '9263135', trde_prica: '648525', dt: '20250908', open_pric: '69800', high_pric: '70500', low_pric: '69600', pred_pre: '+600' },
      { cur_prc: '-69500', trde_qty: '11526724', trde_prica: '801000', dt: '20250905', open_pric: '-69900', high_pric: '+70000', low_pric: '-69400' },
      { cur_prc: '69000', dt: '20250904' },
    ],
  }));
  const r = await get('/api/stocks/005930/chart?period=day&count=2');
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.code, '005930');
  assert.equal(body.period, 'day');
  assert.deepEqual(body.rows, [
    { date: '20250908', open: 69800, high: 70500, low: 69600, close: 70100, volume: 9263135, amount: 648525 },
    { date: '20250905', open: 69900, high: 70000, low: 69400, close: 69500, volume: 11526724, amount: 801000 },
  ]);
  assert.equal(body.truncated, false);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10081');
  assert.deepEqual(sent.body, { stk_cd: '005930', base_dt: '20261211', upd_stkpc_tp: '1' });
});

test('week, month and year charts use their own api ids and list keys, and take a base date', async () => {
  for (const [period, apiId, listKey] of [
    ['week', 'ka10082', 'stk_stk_pole_chart_qry'],
    ['month', 'ka10083', 'stk_mth_pole_chart_qry'],
    ['year', 'ka10094', 'stk_yr_pole_chart_qry'],
  ]) {
    const { get, fake } = setup();
    fake.reply('/api/dostk/chart', ok({ [listKey]: [{ cur_prc: '70000', dt: '20250101' }] }));
    const body: any = await (await get(`/api/stocks/005930/chart?period=${period}&date=20250131`)).json();
    assert.equal(body.rows[0].close, 70000, period);
    assert.equal(body.rows[0].date, '20250101');
    const [sent] = fake.apiCalls();
    assert.equal(sent.headers['api-id'], apiId);
    assert.deepEqual(sent.body, { stk_cd: '005930', base_dt: '20250131', upd_stkpc_tp: '1' });
  }
});

test('minute chart sends the unit as tic_scope, a base date only when asked, and returns time rows', async () => {
  const { get, fake } = setup();
  const minuteRow = { cur_prc: '-78800', trde_qty: '7913', cntr_tm: '20250917132000', open_pric: '-78850', high_pric: '-78900', low_pric: '-78800', acc_trde_qty: '14947571' };
  fake.reply('/api/dostk/chart', ok({ stk_min_pole_chart_qry: [minuteRow] }), ok({ stk_min_pole_chart_qry: [minuteRow] }));

  const body: any = await (await get('/api/stocks/005930/chart?period=minute&unit=5')).json();
  assert.equal(body.unit, 5);
  assert.deepEqual(body.rows, [{ time: '20250917132000', open: 78850, high: 78900, low: 78800, close: 78800, volume: 7913 }]);
  await get('/api/stocks/005930/chart?period=minute&unit=5&date=20250917');

  const [first, second] = fake.apiCalls();
  assert.equal(first.headers['api-id'], 'ka10080');
  assert.deepEqual(first.body, { stk_cd: '005930', tic_scope: '5', upd_stkpc_tp: '1' });
  assert.deepEqual(second.body, { stk_cd: '005930', tic_scope: '5', upd_stkpc_tp: '1', base_dt: '20250917' });
});

test('tick chart calls ka10079 and defaults to 1 tick', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/chart', ok({ stk_tic_chart_qry: [{ cur_prc: '78900', trde_qty: '143', cntr_tm: '20250917131939' }] }));
  const body: any = await (await get('/api/stocks/005930/chart?period=tick')).json();
  assert.equal(body.rows[0].time, '20250917131939');
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10079');
  assert.deepEqual(sent.body, { stk_cd: '005930', tic_scope: '1', upd_stkpc_tp: '1' });
});

test('chart follows continuation pages until it has count rows', async () => {
  const { get, fake } = setup();
  const rows = (n: number) => Array.from({ length: 2 }, (_, i) => ({ cur_prc: String(n + i), dt: '20250101' }));
  fake.reply('/api/dostk/chart',
    ok({ stk_dt_pole_chart_qry: rows(100) }, { 'cont-yn': 'Y', 'next-key': 'K1' }),
    ok({ stk_dt_pole_chart_qry: rows(200) }, { 'cont-yn': 'Y', 'next-key': 'K2' }));
  const body: any = await (await get('/api/stocks/005930/chart?period=day&count=3')).json();
  assert.deepEqual(body.rows.map((x: { close: number }) => x.close), [100, 101, 200]);
  assert.equal(body.truncated, false, 'count rows were collected, nothing was cut');
  const calls = fake.apiCalls();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers['next-key'], 'K1');
});

test('chart says when it stopped at the page cap before reaching count', async () => {
  const { get, fake } = setup();
  for (let i = 0; i < 8; i += 1) {
    fake.reply('/api/dostk/chart', ok({ stk_dt_pole_chart_qry: [{ cur_prc: '1', dt: '20250101' }] }, { 'cont-yn': 'Y', 'next-key': `K${i}` }));
  }
  const body: any = await (await get('/api/stocks/005930/chart?period=day&count=500')).json();
  assert.equal(fake.apiCalls().length, 5);
  assert.equal(body.rows.length, 5);
  assert.equal(body.truncated, true);
});

test('chart defaults to 60 rows', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/chart', ok({ stk_dt_pole_chart_qry: Array.from({ length: 70 }, () => ({ cur_prc: '1', dt: '20250101' })) }));
  const body: any = await (await get('/api/stocks/005930/chart?period=day')).json();
  assert.equal(body.rows.length, 60);
});

test('bad chart requests are refused in Korean before calling Kiwoom', async () => {
  const { get, fake } = setup();
  for (const q of [
    '', 'period=hour', 'period=tick&unit=2', 'period=minute&unit=7', 'period=day&unit=5',
    'period=day&count=0', 'period=day&count=501', 'period=day&count=ten', 'period=day&date=2025-01-01', 'period=tick&date=20250101',
  ]) {
    const r = await get(`/api/stocks/005930/chart?${q}`);
    assert.equal(r.status, 400, q);
    assert.match(((await r.json()) as { error: string }).error, /[가-힣]/, q);
  }
  assert.equal((await get('/api/stocks/5930/chart?period=day')).status, 400);
  assert.equal(fake.calls.length, 0);
});

test('chart needs the info permission', async () => {
  const { get, fake } = setup(['balance']);
  assert.equal((await get('/api/stocks/005930/chart?period=day')).status, 403);
  assert.equal(fake.calls.length, 0);
});

// ── 호가 ─────────────────────────────────────────────

test('orderbook calls ka10004 and lists ten asks and bids, best price first', async () => {
  const { get, fake } = setup();
  const quote: Record<string, string> = {
    bid_req_base_tm: '101500', sel_fpr_bid: '+75100', sel_fpr_req: '100', buy_fpr_bid: '-75000', buy_fpr_req: '200',
    tot_sel_req: '5000', tot_buy_req: '6000',
  };
  for (let n = 2; n <= 10; n += 1) {
    quote[`sel_${n}th_pre_bid`] = String(75000 + n * 100);
    quote[`sel_${n}th_pre_req`] = String(n);
    quote[`buy_${n}th_pre_bid`] = `-${75100 - n * 100}`;
    quote[`buy_${n}th_pre_req`] = String(n * 10);
  }
  fake.reply('/api/dostk/mrkcond', ok(quote));
  const r = await get('/api/stocks/005930/orderbook');
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.code, '005930');
  assert.equal(body.time, '101500');
  assert.equal(body.asks.length, 10);
  assert.equal(body.bids.length, 10);
  assert.deepEqual(body.asks[0], { price: 75100, qty: 100 });
  assert.deepEqual(body.asks[1], { price: 75200, qty: 2 });
  assert.deepEqual(body.asks[9], { price: 76000, qty: 10 });
  assert.deepEqual(body.bids[0], { price: 75000, qty: 200 });
  assert.deepEqual(body.bids[9], { price: 74100, qty: 100 });
  assert.equal(body.totalAskQty, 5000);
  assert.equal(body.totalBidQty, 6000);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10004');
  assert.deepEqual(sent.body, { stk_cd: '005930' });
});

test('orderbook leaves out empty price levels', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/mrkcond', ok({ sel_fpr_bid: '75100', sel_fpr_req: '1', sel_2th_pre_bid: '0', sel_2th_pre_req: '0', buy_fpr_bid: '0', buy_fpr_req: '0' }));
  const body: any = await (await get('/api/stocks/005930/orderbook')).json();
  assert.deepEqual(body.asks, [{ price: 75100, qty: 1 }]);
  assert.deepEqual(body.bids, []);
});

// ── 종목 프로필 ─────────────────────────────────────────

test('profile calls ka10100 and returns the listing details', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', ok({
    code: '005930', name: '삼성전자', listCount: '0000000026034239', auditInfo: '정상', regDay: '20090803', lastPrice: '00136000',
    state: '증거금20%|담보대출|신용가능', marketCode: '0', marketName: '거래소', upName: '금융업', orderWarning: '0',
  }));
  const r = await get('/api/stocks/005930/profile');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    code: '005930', name: '삼성전자', market: '거래소', state: '증거금20%|담보대출|신용가능', auditInfo: '정상',
    listedShares: 26034239, listedDate: '20090803', lastPrice: 136000, orderWarning: '0',
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka10100');
  assert.deepEqual(sent.body, { stk_cd: '005930' });
});

// ── 종목 검색 ─────────────────────────────────────────

const listed = (...rows: Array<[string, string]>) => ok({ list: rows.map(([code, name]) => ({ code, name, marketName: 'x' })) });

function replyMarkets(fake: FakeKiwoom) {
  fake.reply('/api/dostk/stkinfo',
    { ...listed(['005930', '삼성전자'], ['005935', '삼성전자우']), headers: { 'cont-yn': 'Y', 'next-key': 'P2' } },
    listed(['000660', 'SK하이닉스'], ['069500', 'KODEX 200']),
    listed(['247540', '에코프로비엠'], ['091990', '셀트리온헬스케어삼성']),
    listed(['069500', 'KODEX 200'], ['122630', 'KODEX 레버리지']));
}

test('stock search reads the 코스피, 코스닥 and ETF lists from ka10099 once and keeps them for 12 hours for everyone', async () => {
  const { get, fake, login, clock } = setup();
  replyMarkets(fake);
  const r = await get(`/api/stocks/search?q=${encodeURIComponent('삼성')}`);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.deepEqual(body.items, [
    { code: '005930', name: '삼성전자', market: '코스피' },
    { code: '005935', name: '삼성전자우', market: '코스피' },
    { code: '091990', name: '셀트리온헬스케어삼성', market: '코스닥' },
  ]);
  const calls = fake.apiCalls();
  assert.deepEqual(calls.map((c) => c.headers['api-id']), ['ka10099', 'ka10099', 'ka10099', 'ka10099']);
  assert.deepEqual(calls.map((c) => c.body), [{ mrkt_tp: '0' }, { mrkt_tp: '0' }, { mrkt_tp: '10' }, { mrkt_tp: '8' }]);
  assert.equal(calls[1].headers['next-key'], 'P2', 'follows continuation pages');

  // 다른 사용자도 같은 목록을 쓴다 (공개 시세 정보)
  const other = login(['info']);
  assert.equal((await other(`/api/stocks/search?q=kodex`)).status, 200);
  clock.now += 12 * 3600_000 - 1000;
  await get('/api/stocks/search?q=SK');
  assert.equal(fake.apiCalls().length, 4, 'answered from memory');

  clock.now += 2000;
  replyMarkets(fake);
  await get('/api/stocks/search?q=SK');
  assert.equal(fake.apiCalls().length, 8, 'read again after 12 hours');
});

test('search matches part of the name ignoring case, or the exact code; exact matches come first; ETFs are labelled ETF', async () => {
  const { get, fake } = setup();
  replyMarkets(fake);
  const kodex: any = await (await get('/api/stocks/search?q=kodex')).json();
  assert.deepEqual(kodex.items, [
    { code: '069500', name: 'KODEX 200', market: 'ETF' },
    { code: '122630', name: 'KODEX 레버리지', market: 'ETF' },
  ]);
  const byCode: any = await (await get('/api/stocks/search?q=000660')).json();
  assert.deepEqual(byCode.items, [{ code: '000660', name: 'SK하이닉스', market: '코스피' }]);
  const exact: any = await (await get(`/api/stocks/search?q=${encodeURIComponent('삼성전자우')}`)).json();
  assert.equal(exact.items[0].name, '삼성전자우');
  const first: any = await (await get(`/api/stocks/search?q=${encodeURIComponent('삼성전자')}`)).json();
  assert.deepEqual(first.items.map((i: { name: string }) => i.name), ['삼성전자', '삼성전자우']);
});

test('search returns at most 20 matches and says when there were more', async () => {
  const { get, fake } = setup();
  const many = Array.from({ length: 25 }, (_, i): [string, string] => [String(100000 + i), `테스트${i}`]);
  fake.reply('/api/dostk/stkinfo', listed(...many), listed(), listed());
  const body: any = await (await get(`/api/stocks/search?q=${encodeURIComponent('테스트')}`)).json();
  assert.equal(body.items.length, 20);
  assert.equal(body.truncated, true);
});

test('a failed stock list is not kept, so the next search tries again', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/stkinfo', { status: 500, body: { return_code: 1, return_msg: '[1999:예기치 못한 에러]' } });
  assert.equal((await get('/api/stocks/search?q=SK')).status, 502);
  replyMarkets(fake);
  const body: any = await (await get('/api/stocks/search?q=SK')).json();
  assert.equal(body.items[0].code, '000660');
});

test('a stock list cut short at the page cap is kept for 10 minutes, so each search does not refetch every page', async () => {
  const { get, fake, clock } = setup();
  const replyCutShort = () => {
    const pages = Array.from({ length: 20 }, (_, i) => ({ ...listed([String(100000 + i), `종목${i}`]), headers: { 'cont-yn': 'Y', 'next-key': `P${i}` } }));
    fake.reply('/api/dostk/stkinfo', ...pages, listed(['000660', 'SK하이닉스']), listed());
  };
  replyCutShort();
  const body: any = await (await get('/api/stocks/search?q=SK')).json();
  assert.equal(body.items[0].code, '000660');
  assert.equal(fake.apiCalls().length, 22, '20 pages of 코스피 (cap), then 코스닥 and ETF');

  clock.now += 10 * 60_000 - 1000;
  await get('/api/stocks/search?q=SK');
  assert.equal(fake.apiCalls().length, 22, 'answered from memory');

  clock.now += 2000;
  replyCutShort();
  await get('/api/stocks/search?q=SK');
  assert.equal(fake.apiCalls().length, 44, 'tried the full list again after 10 minutes');
});

test('search needs q and the info permission, and never falls through to the stock info route', async () => {
  const { get, fake } = setup();
  for (const q of ['', '?q=', '?q=%20%20']) {
    const r = await get(`/api/stocks/search${q}`);
    assert.equal(r.status, 400, q);
    assert.match(((await r.json()) as { error: string }).error, /[가-힣]/);
  }
  assert.equal(fake.calls.length, 0);
  const denied = setup(['balance']);
  assert.equal((await denied.get('/api/stocks/search?q=SK')).status, 403);
  assert.equal(denied.fake.calls.length, 0);
});

// ── 업종 지수 ─────────────────────────────────────────

test('index 001 calls ka20001 for 코스피 and returns the index level (decimals, sign removed)', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/sect', ok({
    cur_prc: '-2394.49', pred_pre_sig: '5', pred_pre: '-278.47', flu_rt: '-10.42', trde_qty: '890', trde_prica: '41867',
    open_pric: '-2669.53', high_pric: '-2669.53', low_pric: '-2375.21', upl: '0', rising: '17', stdns: '183', fall: '130', lst: '3',
  }));
  const r = await get('/api/index/001');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    code: '001', name: '코스피', price: 2394.49, change: -278.47, changeRate: -10.42, open: 2669.53, high: 2669.53, low: 2375.21,
    volume: 890, amount: 41867, rising: 17, unchanged: 183, falling: 130, upperLimit: 0, lowerLimit: 3,
  });
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka20001');
  assert.deepEqual(sent.body, { mrkt_tp: '0', inds_cd: '001' });
});

test('index 101 is 코스닥; other index codes are refused', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/sect', ok({ cur_prc: '850.10' }));
  const body: any = await (await get('/api/index/101')).json();
  assert.equal(body.name, '코스닥');
  assert.deepEqual(fake.apiCalls()[0].body, { mrkt_tp: '1', inds_cd: '101' });
  for (const code of ['999', '1', 'constructor']) assert.equal((await get(`/api/index/${code}`)).status, 400, code);
  assert.equal(fake.apiCalls().length, 1);
});

test('index day chart calls ka20006 and turns the 100x values Kiwoom sends back into index points', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/chart', ok({
    inds_cd: '001',
    inds_dt_pole_qry: [{ cur_prc: '252127', trde_qty: '393564', dt: '20250210', open_pric: '251064', high_pric: '252733', low_pric: '249918', trde_prica: '10582466' }],
  }));
  const body: any = await (await get('/api/index/001/chart?period=day')).json();
  assert.equal(body.code, '001');
  assert.deepEqual(body.rows, [{ date: '20250210', open: 2510.64, high: 2527.33, low: 2499.18, close: 2521.27, volume: 393564, amount: 10582466 }]);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka20006');
  assert.deepEqual(sent.body, { inds_cd: '001', base_dt: '20261211' });
});

test('index minute chart calls ka20005 with the unit', async () => {
  const { get, fake } = setup();
  fake.reply('/api/dostk/chart', ok({ inds_min_pole_qry: [{ cur_prc: '85012', trde_qty: '10', cntr_tm: '20250917132000', open_pric: '85000', high_pric: '85100', low_pric: '84900' }] }));
  const body: any = await (await get('/api/index/101/chart?period=minute&unit=5&count=10')).json();
  assert.deepEqual(body.rows, [{ time: '20250917132000', open: 850, high: 851, low: 849, close: 850.12, volume: 10 }]);
  const [sent] = fake.apiCalls();
  assert.equal(sent.headers['api-id'], 'ka20005');
  assert.deepEqual(sent.body, { inds_cd: '101', tic_scope: '5' });
});

test('index charts take only day or minute, and index needs the info permission', async () => {
  const { get, fake } = setup();
  for (const q of ['period=week', 'period=tick', '']) assert.equal((await get(`/api/index/001/chart?${q}`)).status, 400, q);
  assert.equal(fake.calls.length, 0);
  const denied = setup(['balance']);
  assert.equal((await denied.get('/api/index/001')).status, 403);
  assert.equal((await denied.get('/api/index/001/chart?period=day')).status, 403);
  assert.equal(denied.fake.calls.length, 0);
});

test('orderbook and profile need the info permission', async () => {
  const { get, fake } = setup(['balance']);
  assert.equal((await get('/api/stocks/005930/orderbook')).status, 403);
  assert.equal((await get('/api/stocks/005930/profile')).status, 403);
  assert.equal(fake.calls.length, 0);
});
