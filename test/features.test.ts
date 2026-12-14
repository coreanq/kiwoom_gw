import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { FEATURES, FEATURE_OPS, type Feature } from '../src/brokers/features.ts';
import { ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

function kiwoom() {
  return kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, new FakeKiwoom().fetch) }).kiwoom!;
}

test('every feature of every registered broker is either off in the table or has all its operations', () => {
  const { features, ops } = kiwoom();
  for (const f of Object.keys(FEATURES) as Feature[]) {
    if (features[f] === false) continue;
    for (const name of FEATURE_OPS[f]) assert.equal(typeof ops[name], 'function', `${f} -> ${name}`);
  }
  const named = new Set(Object.values(FEATURE_OPS).flat() as string[]);
  for (const key of Object.keys(ops)) assert.ok(key === 'accountNumbers' || named.has(key), `${key} belongs to no feature`);
});

test('the Kiwoom table lists chart units and order types from the Kiwoom tables', () => {
  const { features } = kiwoom();
  const chart = features.chart as readonly string[];
  for (const v of ['day', 'minute:1', 'minute:60', 'tick:30']) assert.ok(chart.includes(v), v);
  assert.ok(!chart.includes('minute:2'));
  assert.deepEqual(features.order, ['market', 'limit', 'limit-ioc', 'best', 'best-ioc']);
  assert.equal(features.conditions, true);
});

test('the kiwoom feature table is this exact table', () => {
  // 손으로 쓴 표: 키움이 하는 기능을 바꾸면 이 테스트가 깨져야 한다 (코드의 상수에서 만들지 않는다)
  assert.deepEqual(kiwoom().features, {
    search: true, stock: true,
    chart: [
      'tick:1', 'tick:3', 'tick:5', 'tick:10', 'tick:30',
      'minute:1', 'minute:3', 'minute:5', 'minute:10', 'minute:15', 'minute:30', 'minute:45', 'minute:60',
      'day', 'week', 'month', 'year',
    ],
    orderbook: true, profile: true, index: true,
    'index-chart': ['day', 'minute:1', 'minute:3', 'minute:5', 'minute:10', 'minute:15', 'minute:30', 'minute:45', 'minute:60'],
    investors: true, 'investors-total': true, 'market-investors': true,
    strength: true, 'after-hours': true, short: true, credit: true,
    rank: true, themes: true, sectors: true, 'sector-investors': true, etf: true, news: true,
    balance: true, cash: true, history: true, pnl: true, journal: true,
    orders: true, available: true, order: ['market', 'limit', 'limit-ioc', 'best', 'best-ioc'],
    amend: true, reservations: true, conditions: true, probe: true,
  });
});
