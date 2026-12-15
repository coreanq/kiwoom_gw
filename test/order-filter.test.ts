/**
 * 관리 화면의 주문 기록: 조건으로 골라 보기 (증권사, 사용자, 구분, 결과, 종목), 그리고 긴 주문번호가 표를 밀어내지 않게 줄을 바꾸는 것
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { OrderLog, parseOrderFilter, type OrderEntry } from '../src/audit.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { Store } from '../src/store.ts';
import { ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

const ORIGIN = 'https://kiwoom-gw.example.com';
const LONG_NO = 'toss-0123456789abcdef0123456789abcdef-0001';

function entry(over: Partial<OrderEntry>): OrderEntry {
  return {
    at: '2026-12-09T01:00:00.000Z', userId: 'u1', userName: '홍길동', email: 'hong@example.com', mode: 'real', broker: 'kiwoom', side: 'buy',
    code: '005930', qty: 1, type: 'market', price: null, outcome: 'accepted', orderNo: '0000001', message: '', ...over,
  };
}

/** 오래된 것부터: 키움 홍길동 3건, 토스 김토스 2건, broker 가 없는 옛 줄 1건 */
const ENTRIES: OrderEntry[] = [
  entry({ at: '2026-12-09T01:00:00.000Z', orderNo: '0000001' }),
  entry({ at: '2026-12-09T01:01:00.000Z', side: 'sell', code: '000660', orderNo: '0000002' }),
  entry({ at: '2026-12-09T01:02:00.000Z', side: 'sell', outcome: 'rejected', orderNo: null, message: '잔고 부족' }),
  entry({ at: '2026-12-09T01:03:00.000Z', userId: 'u2', userName: '김토스', email: 'kim@example.com', broker: 'toss', side: 'buy', code: '035720', orderNo: LONG_NO }),
  entry({ at: '2026-12-09T01:04:00.000Z', userId: 'u2', userName: '김토스', email: 'kim@example.com', broker: 'toss', side: 'cancel', code: '035720', qty: 0, type: null, outcome: 'unknown', orderNo: null, originalOrderNo: LONG_NO }),
  (() => { const { broker: _b, ...old } = entry({ at: '2026-12-09T01:05:00.000Z', userId: 'u3', userName: '옛사용자', email: null, mode: 'mock', orderNo: '0000006' }); return old as OrderEntry; })(),
];

function setup(entries: OrderEntry[] = ENTRIES) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-filter-'));
  const store = new Store(join(dir, 'users.json'));
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  for (const e of entries) orderLog.append(e);
  const app = createApp({
    store, brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, new FakeKiwoom().fetch) }), orderLog,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
  });
  const adminGet = (path: string) => app.request(path, { headers: { 'cf-access-jwt-assertion': 'good' } });
  return { orderLog, adminGet };
}

/** 주문 기록 표의 줄 (머리 줄 빼고) */
const rowsOf = (html: string) => {
  const table = html.split('<h2 id="orders">')[1] ?? '';
  return [...table.matchAll(/<tr><td[ >][\s\S]*?<\/tr>/g)].map((m) => m[0]);
};
const formOf = (html: string) => /<form method="get" action="\/admin#orders"[\s\S]*?<\/form>/.exec(html)?.[0] ?? '';

// ── 기록에서 고르기 ───────────────────────────────────────

test('search: no condition gives the newest first up to the limit, with the count of all', () => {
  const { orderLog } = setup();
  const all = orderLog.search({}, 100);
  assert.equal(all.total, 6);
  assert.deepEqual(all.orders.map((o) => o.at.slice(14, 16)), ['05', '04', '03', '02', '01', '00']);
  const two = orderLog.search({}, 2);
  assert.equal(two.total, 6, 'total counts every match, not only the ones returned');
  assert.deepEqual(two.orders.map((o) => o.at.slice(14, 16)), ['05', '04']);
});

test('search: each condition narrows, and conditions combine', () => {
  const { orderLog } = setup();
  const ats = (f: Parameters<OrderLog['search']>[0]) => orderLog.search(f, 100).orders.map((o) => o.at.slice(14, 16));
  assert.deepEqual(ats({ broker: 'toss' }), ['04', '03']);
  assert.deepEqual(ats({ broker: 'kiwoom' }), ['05', '02', '01', '00'], 'a line without a broker is Kiwoom');
  assert.deepEqual(ats({ userId: 'u1' }), ['02', '01', '00']);
  assert.deepEqual(ats({ side: 'sell' }), ['02', '01']);
  assert.deepEqual(ats({ outcome: 'unknown' }), ['04']);
  assert.deepEqual(ats({ code: '035720' }), ['04', '03']);
  assert.deepEqual(ats({ side: 'sell', outcome: 'rejected' }), ['02']);
  assert.deepEqual(ats({ userId: 'u1', broker: 'toss' }), []);
});

test('users: everyone in the log once, with the name of their newest line (a deleted user stays choosable)', () => {
  const { orderLog } = setup([...ENTRIES, entry({ at: '2026-12-09T01:06:00.000Z', userName: '홍길동2' })]);
  assert.deepEqual(orderLog.users(), [{ id: 'u2', name: '김토스' }, { id: 'u3', name: '옛사용자' }, { id: 'u1', name: '홍길동2' }]);
});

test('parseOrderFilter: reads the five conditions and drops anything that is not one of the known values', () => {
  assert.deepEqual(parseOrderFilter({}), {});
  assert.deepEqual(parseOrderFilter({ broker: '', user: '', side: '', outcome: '', code: '' }), {}, 'the form sends empty values for "all"');
  assert.deepEqual(
    parseOrderFilter({ broker: 'toss', user: 'u2', side: 'reserve-buy', outcome: 'unknown', code: ' 005930 ' }),
    { broker: 'toss', userId: 'u2', side: 'reserve-buy', outcome: 'unknown', code: '005930' },
  );
  assert.deepEqual(parseOrderFilter({ broker: 'nh', side: 'short', outcome: 'ok', code: '' }), {});
  assert.deepEqual(parseOrderFilter({ code: '<script>' }), { stockName: '<script>' }, 'what is not a code is searched for in the names');
  assert.deepEqual(parseOrderFilter({ code: '0000j0' }), { code: '0000J0' }, 'the code is compared in upper case');
});

// ── 관리 화면 ────────────────────────────────────────────

test('/admin without conditions shows every order and the form with "전체" chosen everywhere', async () => {
  const { adminGet } = setup();
  const html = await (await adminGet('/admin')).text();
  assert.equal(rowsOf(html).length, 6);
  const form = formOf(html);
  assert.ok(form, 'a GET form that comes back to the order log');
  for (const name of ['broker', 'user', 'side', 'outcome']) assert.match(form, new RegExp(`<select name="${name}"><option value="">전체</option>`), name);
  assert.match(form, /<input type="text" name="code" value=""/);
  assert.ok(!form.includes(' selected'), 'nothing chosen');
  assert.match(form, /<option value="u2">김토스<\/option>/, 'the users in the log');
  assert.match(form, /<option value="sell">매도<\/option>/);
  assert.match(form, /<option value="unknown">확인 필요<\/option>/);
  assert.match(form, /<option value="toss">토스<\/option>/);
  assert.ok(!html.includes('조건에 맞는'), 'no count line without a condition');
  assert.ok(!html.includes('<script'), 'still no script');
});

test('/admin with conditions shows only the matching orders, keeps the choice in the form and says how many', async () => {
  const { adminGet } = setup();
  const r = await adminGet('/admin?side=sell&outcome=rejected&broker=&user=&code=');
  assert.equal(r.status, 200);
  const html = await r.text();
  const rows = rowsOf(html);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].includes('잔고 부족'));
  const form = formOf(html);
  assert.match(form, /<option value="sell" selected>매도<\/option>/);
  assert.match(form, /<option value="rejected" selected>거절<\/option>/);
  assert.equal(form.split(' selected').length - 1, 2);
  assert.match(html, /조건에 맞는 주문 1건[^<]*<a href="\/admin#orders">조건 지우기<\/a>/);

  const toss = await (await adminGet('/admin?broker=toss')).text();
  assert.equal(rowsOf(toss).length, 2);
  assert.ok(rowsOf(toss).every((x) => x.includes('김토스')));

  const byUser = await (await adminGet('/admin?user=u1&code=000660')).text();
  assert.equal(rowsOf(byUser).length, 1);
  assert.match(formOf(byUser), /<option value="u1" selected>홍길동<\/option>/);
  assert.match(formOf(byUser), /name="code" value="000660"/);
});

test('/admin with conditions nothing matches says so and offers to clear them; a value that is not a condition is ignored', async () => {
  const { adminGet } = setup();
  const none = await (await adminGet('/admin?broker=toss&side=sell')).text();
  assert.equal(rowsOf(none).length, 0);
  assert.ok(none.includes('조건에 맞는 주문이 없습니다.'));
  assert.ok(!none.includes('아직 주문이 없습니다.'));
  assert.match(none, /<a href="\/admin#orders">조건 지우기<\/a>/);

  const bad = await (await adminGet('/admin?side=%3Cscript%3E&outcome=nope')).text();
  assert.equal(rowsOf(bad).length, 6, 'unknown values do not filter');
  assert.ok(!bad.includes('<script>') && !bad.includes('조건에 맞는'));
});

test('/admin with conditions shows the newest 100 of the matches and says how many there are in all', async () => {
  const many = Array.from({ length: 130 }, (_, i) => entry({ at: new Date(Date.UTC(2026, 11, 9, 1, 0, i)).toISOString(), side: i % 2 ? 'sell' : 'buy', orderNo: String(i) }));
  const { adminGet } = setup([...many, ...Array.from({ length: 150 }, (_, i) => entry({ at: new Date(Date.UTC(2026, 11, 9, 2, 0, i)).toISOString(), side: 'buy', code: '000660', orderNo: `b${i}` }))]);
  const html = await (await adminGet('/admin?code=000660')).text();
  assert.equal(rowsOf(html).length, 100);
  assert.match(html, /조건에 맞는 주문 150건 중 최근 100건/);
  const sells = await (await adminGet('/admin?side=sell')).text();
  assert.equal(rowsOf(sells).length, 65, 'matches older than the newest 100 lines of the log are found too');
});

// ── 긴 주문번호 ──────────────────────────────────────────

test('a long order number sits in a cell that wraps instead of widening the table, in the number column and in the original-order column', async () => {
  const { adminGet } = setup();
  const html = await (await adminGet('/admin')).text();
  assert.ok(html.includes(`<td class="no">${LONG_NO}</td>`), 'the order number cell');
  assert.ok(html.includes(`<td class="kind">원주문 ${LONG_NO}</td>`), 'the cancelled order number');
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
  assert.match(css, /td\.no,td\.kind\{[^}]*max-width:\d+ch[^}]*overflow-wrap:anywhere/, 'narrow and breakable anywhere');

  const user = await (await adminGet('/admin/users/u2/orders')).text();
  assert.ok(user.includes(`<td class="no">${LONG_NO}</td>`), 'the same on the page of one user');
});
