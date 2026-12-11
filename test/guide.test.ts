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
