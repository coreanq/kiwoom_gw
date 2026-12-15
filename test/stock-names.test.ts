/**
 * 종목명: 중계 서버는 증권사 키가 없어 스스로 조회하지 못한다. 그래서 사용자의 조회 응답이 지나갈 때 종목코드와 종목명을 배워 두고,
 * 주문 기록에 그 이름을 같이 적고, 관리 화면이 보여 준다
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { OrderLog, parseOrderFilter, type OrderEntry } from '../src/audit.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { StockNames } from '../src/stock-names.ts';
import { Store } from '../src/store.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

const APP_KEY = 'APPKEY-SECRET-LOOKING-123';
const SECRET = 'SECRETKEY-VERY-PRIVATE-456';
const tmp = () => mkdtempSync(join(tmpdir(), 'kgw-names-'));

// ── 배우기 ────────────────────────────────────────────────

test('learnFrom picks up every code with a name in an answer, however deep, and gives the answer back untouched', () => {
  const names = new StockNames();
  const answer = {
    code: '005930', name: '삼성전자', price: 75000,
    holdings: [{ code: '000660', name: ' SK하이닉스 ', qty: 1 }, { code: '0000J0', name: 'KODEX 예시', qty: 2 }],
    nested: { rows: [{ code: '035720', name: '카카오' }] },
  };
  assert.equal(names.learnFrom(answer), answer, 'the same object comes back');
  assert.equal(names.get('005930'), '삼성전자');
  assert.equal(names.get('000660'), 'SK하이닉스', 'trimmed');
  assert.equal(names.get('0000J0'), 'KODEX 예시', 'codes with letters');
  assert.equal(names.get('035720'), '카카오');
  assert.equal(names.get('999999'), undefined);
});

test('learnFrom leaves out what is not a stock or has no usable name', () => {
  const names = new StockNames();
  names.learnFrom([
    { code: '001', name: '코스피' },            // 지수 코드는 종목코드가 아니다
    { code: '005930', name: '' },
    { code: '000660', name: null },
    { code: 35720, name: '카카오' },
    { code: '035420', name: 'x'.repeat(61) },
    { code: '005935', stockName: '삼성전자우' },
    null, 'text', 7,
  ]);
  for (const code of ['001', '005930', '000660', '035720', '035420', '005935']) assert.equal(names.get(code), undefined, code);
});

test('a later name for the same code replaces the earlier one', () => {
  const names = new StockNames();
  names.learnFrom({ code: '005930', name: '삼성전자' });
  names.learnFrom({ code: '005930', name: '삼성전자(주)' });
  assert.equal(names.get('005930'), '삼성전자(주)');
});

// ── 파일 ─────────────────────────────────────────────────

test('names are kept in a file and read back; the file is written only when something new was learned', () => {
  const file = join(tmp(), 'stock-names.json');
  const names = new StockNames(file);
  assert.ok(!existsSync(file), 'nothing to write yet');
  names.learnFrom({ code: '001', name: '코스피' });
  assert.ok(!existsSync(file), 'nothing learned, nothing written');
  names.learnFrom({ code: '005930', name: '삼성전자' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { '005930': '삼성전자' });

  writeFileSync(file, JSON.stringify({ '005930': '삼성전자', '000660': '손으로 고친 이름' }));
  names.learnFrom({ code: '005930', name: '삼성전자' });
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))['000660'], '손으로 고친 이름', 'the same name again does not rewrite the file');

  const again = new StockNames(file);
  assert.equal(again.get('005930'), '삼성전자');
  assert.equal(again.get('000660'), '손으로 고친 이름');
});

test('a file that cannot be read starts empty instead of stopping the server', () => {
  const file = join(tmp(), 'stock-names.json');
  writeFileSync(file, '{ not json');
  const names = new StockNames(file);
  assert.equal(names.get('005930'), undefined);
  names.learnFrom({ code: '005930', name: '삼성전자' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { '005930': '삼성전자' });

  writeFileSync(file, JSON.stringify(['005930', { '000660': 7 }]));
  assert.equal(new StockNames(file).get('005930'), undefined, 'a file of another shape too');
});

// ── 서버: 조회에서 배우고, 주문 기록에 적는다 ────────────────────────

function setup() {
  const dir = tmp();
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const stockNames = new StockNames(join(dir, 'stock-names.json'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), fillCheckWaitsMs: [0, 0, 0] }), orderLog, stockNames,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions: ['info', 'balance', 'buy', 'sell'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent(), keyPin: keyFingerprint(APP_KEY) });
  const headers = { authorization: `Bearer ${token}.${APP_KEY}.${SECRET}` };
  const get = (path: string) => app.request(path, { headers });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const adminGet = (path: string) => app.request(path, { headers: { 'cf-access-jwt-assertion': 'good' } });
  return { fake, orderLog, stockNames, user, get, post, adminGet };
}

const QUOTE = { body: { return_code: 0, stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '-75000', pred_pre: '-100', flu_rt: '-0.13', trde_qty: '10' } };
const BUY_OK = { body: { return_code: 0, return_msg: '매수주문이 완료되었습니다', ord_no: '0000123' } };

test('a quote teaches the name, and the order that follows carries it in the order log', async () => {
  const { fake, orderLog, stockNames, get, post } = setup();
  fake.reply('/api/dostk/stkinfo', QUOTE);
  assert.equal((await get('/api/stocks/005930')).status, 200);
  assert.equal(stockNames.get('005930'), '삼성전자');

  fake.reply('/api/dostk/ordr', BUY_OK);
  assert.equal((await post('/api/orders/buy', { code: '005930', qty: 1, type: 'market', confirm: true })).status, 200);
  assert.equal(orderLog.recent(1)[0].name, '삼성전자');
});

test('an order for a stock nobody looked up is logged without a name, and nothing extra is asked of the broker', async () => {
  const { fake, orderLog, post } = setup();
  fake.reply('/api/dostk/ordr', BUY_OK);
  assert.equal((await post('/api/orders/buy', { code: '000660', qty: 1, type: 'market', confirm: true })).status, 200);
  assert.ok(!('name' in orderLog.recent(1)[0]), 'no name field');
  const ids = fake.apiCalls().map((x) => x.headers['api-id']);
  assert.equal(ids[0], 'kt10000');
  assert.ok(!ids.includes('ka10001') && !ids.includes('ka10099'), 'the broker is not asked for the name');
});

test('the balance teaches the names of what the user holds', async () => {
  const { fake, stockNames, get } = setup();
  fake.reply('/api/dostk/acnt', { body: { return_code: 0, acnt_evlt_remn_indv_tot: [{ stk_cd: 'A000660', stk_nm: 'SK하이닉스', rmnd_qty: '000000000000001', cur_prc: '-00000200000' }] } });
  assert.equal((await get('/api/balance')).status, 200);
  assert.equal(stockNames.get('000660'), 'SK하이닉스');
});

// ── 관리 화면 ────────────────────────────────────────────

function line(over: Partial<OrderEntry>): OrderEntry {
  return {
    at: '2026-12-09T01:00:00.000Z', userId: 'u1', userName: '홍길동', email: null, mode: 'mock', broker: 'kiwoom', side: 'buy',
    code: '005930', qty: 1, type: 'market', price: null, outcome: 'accepted', orderNo: '1', message: '', ...over,
  };
}
const rowsOf = (html: string) => [...(html.split('<h2 id="orders">')[1] ?? html).matchAll(/<tr><td[ >][\s\S]*?<\/tr>/g)].map((m) => m[0]);

test('the order log shows the name under the code: the one written in the line, or else the one the server knows now', async () => {
  const { orderLog, stockNames, adminGet } = setup();
  orderLog.append(line({ at: '2026-12-09T01:00:00.000Z', code: '005930', name: '삼성전자' }));
  orderLog.append(line({ at: '2026-12-09T01:01:00.000Z', code: '000660' }));                 // 이름 없이 적힌 옛 줄
  orderLog.append(line({ at: '2026-12-09T01:02:00.000Z', code: '035720' }));                 // 아무도 조회한 적 없는 종목
  orderLog.append(line({ at: '2026-12-09T01:03:00.000Z', code: '005930', name: '<b>옛이름</b>' }));
  stockNames.learnFrom([{ code: '000660', name: 'SK하이닉스' }, { code: '005930', name: '삼성전자 새이름' }]);

  const html = await (await adminGet('/admin')).text();
  const [d, c, b, a] = rowsOf(html);
  assert.ok(a.includes('<td class="stock">005930<br><span class="muted">삼성전자</span></td>'), 'the name written with the order wins');
  assert.ok(b.includes('<td class="stock">000660<br><span class="muted">SK하이닉스</span></td>'), 'an old line gets the name the server knows');
  assert.ok(c.includes('<td class="stock">035720</td>'), 'no name: the code alone');
  assert.ok(d.includes('&lt;b&gt;옛이름&lt;/b&gt;') && !d.includes('<b>옛이름'), 'escaped');

  const user = await (await adminGet('/admin/users/u1/orders')).text();
  assert.ok(user.includes('<span class="muted">SK하이닉스</span>'), 'the same on the page of one user');
});

test('the stock box of the filter also finds by a part of the name', async () => {
  const { orderLog, stockNames, adminGet } = setup();
  orderLog.append(line({ at: '2026-12-09T01:00:00.000Z', code: '005930', name: '삼성전자' }));
  orderLog.append(line({ at: '2026-12-09T01:01:00.000Z', code: '000660' }));
  orderLog.append(line({ at: '2026-12-09T01:02:00.000Z', code: '005935', name: '삼성전자우' }));
  stockNames.learnFrom({ code: '000660', name: 'SK하이닉스' });

  assert.deepEqual(parseOrderFilter({ code: '삼성' }), { stockName: '삼성' });
  assert.deepEqual(parseOrderFilter({ code: 'sk하이닉스' }), { stockName: 'sk하이닉스' }, 'not a code, so a name');
  assert.deepEqual(parseOrderFilter({ code: '005930' }), { code: '005930' }, 'six characters of a code stay a code');
  assert.deepEqual(parseOrderFilter({ code: 'x'.repeat(41) }), {}, 'too long to be either');

  const samsung = await (await adminGet(`/admin?code=${encodeURIComponent('삼성')}`)).text();
  assert.equal(rowsOf(samsung).length, 2);
  assert.match(samsung, /name="code" value="삼성"/, 'the box keeps what was typed');
  assert.match(samsung, /조건에 맞는 주문 2건/);

  const hynix = await (await adminGet(`/admin?code=${encodeURIComponent('sk하이닉스')}`)).text();
  assert.equal(rowsOf(hynix).length, 1, 'a name the server learned later, without regard to case');
  assert.ok(rowsOf(hynix)[0].includes('000660'));

  const byCode = await (await adminGet('/admin?code=005930')).text();
  assert.equal(rowsOf(byCode).length, 1, 'a code still matches the code only');
});
