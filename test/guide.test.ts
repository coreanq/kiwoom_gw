import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guideText } from '../src/guide.ts';

const text = guideText('https://gw.test');
const usage = text.split('## 2. 사용')[1].split('\n## ')[0];
const reference = text.split('## 3. 결과 해석')[1];
const rules = text.split('## AI 가 지킬 것')[1].split('\n## ')[0];

test('the usage section lists every added command', () => {
  for (const cmd of ['investors ', 'investors-total ', 'market-investors ', 'strength ', 'after-hours ', 'short ', 'credit ', 'rank ', 'themes ',
    'theme ', 'sectors ', 'sector ', 'sector-investors ', 'etf ', 'etf list', 'news ', 'news-detail ', 'probe ', 'history ', 'pnl ', 'pnl-today ',
    'journal ', 'reserved ', 'fills --date ', 'reserve-buy ', 'reserve-sell ', 'reserve-cancel ']) {
    assert.ok(usage.includes(`kiwoom_gw.py ${cmd}`), `usage lists ${cmd.trim()}`);
  }
});

test('the reference lists every added endpoint', () => {
  for (const p of ['/investors?', '/investors/total?', '/api/market/investors?', '/strength?', '/after-hours', '/short?', '/credit?',
    '/api/rankings/', '/api/themes?', '/api/themes/', '/api/sectors?', '/api/sectors/investors?', '/stocks?', '/api/etf/', '/api/etfs?',
    '/api/news?', '/api/news/', '/api/probe/realtime', '/api/history?', '/api/pnl?', '/api/pnl/today?', '/api/journal?', '/api/reservations',
    '/api/orders/filled?date=', 'POST /api/reservations/buy', 'POST /api/reservations/sell', 'POST /api/reservations/cancel']) {
    assert.ok(reference.includes(p), `reference mentions ${p}`);
  }
});

test('the guide says how far back history goes is unconfirmed and that history may lag by settlement', () => {
  assert.match(usage, /얼마나 거슬러[^\n]*확인하지 않았/);
  assert.match(usage, /history[^\n]*D\+2/);
});

test('reservations: the quantity rule covers them and accepted only means registered', () => {
  assert.match(rules, /예약 매수·매도[^\n]*수량[^\n]*반드시 물어/);
  assert.match(usage, /예약의 "accepted" 는 예약이 등록됐다는 뜻/);
  assert.match(usage, /reserved/);
});

// ── 구성: 연결 방법 → 명령(용도별) → 안 되는 것 → 오류와 대처 → 최근 추가 ──────────────

const section = (heading: string) => {
  const i = text.indexOf(`\n## ${heading}`);
  assert.ok(i >= 0, `the guide has a "## ${heading}" section`);
  return text.slice(i + 1).split('\n## ')[0];
};

test('the guide is ordered: connection, commands by purpose, what does not work, errors, recent additions', () => {
  const at = (h: string) => {
    const i = text.indexOf(`\n## ${h}`);
    assert.ok(i >= 0, `"## ${h}" exists`);
    return i;
  };
  const order = ['사람이 보고 있다면', 'AI 가 지킬 것', '1. 처음 준비', '2. 사용', '안 되는 것', '오류와 대처', '최근 추가 (2026-12-11)'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections come in this order');
  assert.ok(at('최근 추가 (2026-12-11)') > at('3. 결과 해석'), 'the recent additions are the last section');
});

test('the commands are grouped by purpose, in this order, and each command sits in its group', () => {
  const groups = ['시세·종목', '수급·순위·테마·업종·ETF', '뉴스', '내 계좌·기록', '주문', '예약주문', '조건검색'];
  const idx = groups.map((g) => usage.indexOf(`\n### ${g}`));
  idx.forEach((i, n) => assert.ok(i >= 0, `group ${groups[n]} exists`));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), 'groups are in the planned order');
  const body = (n: number) => usage.slice(idx[n], idx[n + 1] ?? usage.length);
  const expected: Array<[number, string[]]> = [
    [0, ['stock 005930', 'search ', 'profile ', 'chart 005930', 'orderbook ', 'index 001', 'after-hours ', 'strength ', 'short ', 'credit ']],
    [1, ['investors ', 'investors-total ', 'market-investors ', 'rank change', 'themes ', 'theme 319', 'sectors ', 'sector 013', 'sector-investors ', 'etf 069500', 'etf list']],
    [2, ['news [', 'news-detail ']],
    [3, ['balance', 'cash', 'history ', 'pnl ', 'pnl-today ', 'journal', 'orders', 'fills ', 'order-status ']],
    [4, ['available ', 'buy 005930 10 ', 'sell ', 'cancel ', 'modify ']],
    [5, ['reserved', 'reserve-buy ', 'reserve-sell ', 'reserve-cancel ']],
    [6, ['conditions', 'condition-search ']],
  ];
  for (const [n, cmds] of expected) for (const c of cmds) assert.ok(body(n).includes(`kiwoom_gw.py ${c}`), `${groups[n]} lists ${c.trim()}`);
});

test('the not-supported section names what cannot be done', () => {
  const s = section('안 되는 것');
  for (const re of [/실시간 알림/, /푸시|push/i, /기간 예약/, /조건부지정가/, /NXT/, /SOR/, /신용/, /대주/, /해외주식/, /선물옵션/, /ka10009/]) {
    assert.match(s, re, String(re));
  }
  assert.match(s, /ka10009[^\n]*(존재하지 않|없)/, 'ka10009 is said not to exist');
});

test('the errors section says what to do for each kind of failure', () => {
  const s = section('오류와 대처');
  for (const re of [/400/, /401/, /403/, /409/, /502/, /504|unknown/, /종료 코드/, /다시 보내지|다시 주문하지/]) assert.match(s, re, String(re));
});

test('the recent additions section lists the new commands', () => {
  const s = section('최근 추가 (2026-12-11)');
  for (const cmd of ['investors', 'investors-total', 'market-investors', 'strength', 'after-hours', 'short', 'credit', 'rank', 'themes', 'theme', 'sectors',
    'sector', 'sector-investors', 'etf', 'news', 'news-detail', 'probe', 'history', 'pnl', 'pnl-today', 'journal', 'reserved', 'fills --date',
    'reserve-buy', 'reserve-sell', 'reserve-cancel']) {
    assert.ok(s.includes(cmd), `recent additions lists ${cmd}`);
  }
});

test('review rulings reach the guide: reserved is today\'s registrations, reservation timing, who may look, pnl --code', () => {
  assert.match(usage, /reserved \[주문일\][^\n]*오늘 등록한 예약/);
  assert.match(reference, /GET \/api\/reservations [^\n]*오늘 등록한 예약/);
  assert.match(usage, /07:30 전에 넣으면 그날 아침/);
  assert.doesNotMatch(text, /다음 거래일 장 시작 전\(KRX 08:20\)/, 'the old fixed 08:20 wording is gone');
  const reservations = usage.split('\n### 예약주문')[1].split('\n### ')[0];
  assert.match(reservations, /권한 balance, buy, sell 중 하나[^\n]*reserved|reserved[^\n]*권한 balance, buy, sell 중 하나/, 'reserved is open to balance, buy or sell');
  const account = usage.split('\n### 내 계좌·기록')[1].split('\n### ')[0];
  assert.doesNotMatch(account, /reserved/, 'reserved is no longer listed under the balance-only group');
  assert.match(usage, /pnl[^\n]*--code[^\n]*그 종목만[^\n]*(totals|합계)[^\n]*(빠|없|null)/, 'pnl --code drops the account-wide totals');
  assert.doesNotMatch(reference, /ka10072/, 'ka10072 is no longer used');
  assert.match(reference, /sellAmount[^\n]*(크기|양수)/, 'sell fields are magnitudes');
});

test('the guide says how to cancel a reservation registered on an earlier day: reserved --registered', () => {
  const reservations = usage.split('\n### 예약주문')[1].split('\n### ')[0];
  assert.match(reservations, /reserved --registered/);
  assert.match(reservations, /reserve-cancel[\s\S]*--registered[\s\S]*이전[^\n]*등록/, '--registered is for earlier registrations, next to reserve-cancel');
  assert.match(reservations, /등록일을 모르면[^\n]*하루씩/, 'try earlier days one at a time');
  assert.match(reservations, /reserved 주문일[^\n]*registeredDate[^\n]*취소[^\n]*(못|없)/, 'rows by order date cannot be used to cancel');
  assert.match(reference, /GET \/api\/reservations\?registered=YYYYMMDD/);
  assert.match(reservations, /lookupError[^\n]*(직접 확인|사용자)/, 'a failed preview lookup means the user must confirm number and date');
});

test('the guide explains the condition-search changes field in the 조건검색 group, the result reference and the recent additions', () => {
  const group = usage.split('\n### 조건검색')[1].split('\n### ')[0];
  assert.match(group, /changes[^\n]*마지막으로 같은 조건을 검색한 때와 비교/);
  assert.match(group, /서버가 다시 시작되면 null/);
  assert.match(group, /실시간 알림이 아니라 물어볼 때 비교/);
  assert.match(reference, /POST \/api\/conditions\/\{seq\}\/search[^\n]*"changes"/);
  assert.match(section('최근 추가 (2026-12-11)'), /changes/);
});

test('the guide says truncated results are not compared and where the reason is', () => {
  const group = usage.split('\n### 조건검색')[1].split('\n### ')[0];
  assert.match(group, /truncated[^\n]*비교하지 않[^\n]*changesNote/);
  assert.match(reference, /changes:[^\n]*changesNote/);
});

test('the guide explains waiting for the fill: --wait, fill.source, rejected, never resent, a wait inside one request', () => {
  const orders = usage.split('\n### 주문')[1].split('\n### ')[0];
  assert.match(orders, /--confirm[^\n]*--wait/, 'the order lines show --wait');
  assert.match(orders, /--wait[^\n]*기본 20/, 'the default is 20 seconds');
  assert.match(orders, /--wait 0[^\n]*예전/, '--wait 0 keeps the old quick check');
  assert.match(orders, /source[^\n]*"realtime"/);
  assert.match(orders, /source[^\n]*"poll"|"poll"[^\n]*조회/);
  assert.match(orders, /"rejected"[^\n]*reason/);
  assert.match(orders, /기다리는 동안[^\n]*다시 보내지 않/, 'waiting never resends the order');
  assert.match(orders, /요청 하나[^\n]*(알림|push)[^\n]*아닙니다/, 'a wait inside one request, not a push');
  assert.match(orders, /"partial"[^\n]*"open"[^\n]*order-status|"open"[^\n]*"partial"[^\n]*order-status/, 'on partial/open offer order-status later');
  assert.doesNotMatch(orders, /몇 초 동안 체결 여부/, 'the old "a few seconds" wording is gone');
  assert.match(reference, /"waitSec"/);
  assert.match(reference, /"fill": \{[^\n]*source/);
  assert.match(section('최근 추가 (2026-12-11)'), /--wait/);
  assert.match(section('안 되는 것'), /실시간 알림\(push\)/, 'push notifications are still not available');
});
