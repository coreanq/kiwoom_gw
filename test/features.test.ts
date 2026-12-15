import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { FEATURES, FEATURE_OPS, type Feature } from '../src/brokers/features.ts';
import type { Broker } from '../src/brokers/types.ts';
import { loadConfig } from '../src/config.ts';
import { serverBrokers } from '../src/server-brokers.ts';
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

// ── 기능표 계약: 서버가 등록하는 모든 증권사 (src/server.ts 의 serverBrokers, 키움·토스) ──

/** 계약을 어긴 곳: 켜진 기능에 처리 함수가 빠졌거나, 꺼진 기능의 처리 함수가 남아 있다 (accountNumbers 는 기능이 아니라 /api/me 의 계좌번호) */
function contractViolations(broker: Broker<any>): string[] {
  const out: string[] = [];
  for (const f of Object.keys(FEATURES) as Feature[]) {
    if (broker.features[f] === false) continue;
    for (const name of FEATURE_OPS[f]) if (typeof broker.ops[name] !== 'function') out.push(`${f} is on but ${name} is missing`);
  }
  for (const key of Object.keys(broker.ops)) {
    if (key === 'accountNumbers') continue;
    const owners = (Object.keys(FEATURE_OPS) as Feature[]).filter((f) => (FEATURE_OPS[f] as readonly string[]).includes(key));
    if (owners.length === 0) out.push(`${key} belongs to no feature`);
    else if (owners.every((f) => broker.features[f] === false)) out.push(`${key} is present but ${owners.join(', ')} is off`);
  }
  return out;
}

const registered = () => {
  const brokers = serverBrokers(loadConfig({ PUBLIC_ORIGIN: 'https://gw.test', SERVER_IP: '192.0.2.10' }));
  return Object.values(brokers).filter((b): b is Broker<any> => b !== undefined);
};

test('contract: every broker the server registers has, for each feature, either false in its table or all of its operations, and no operation for a feature that is off', () => {
  const list = registered();
  assert.deepEqual(list.map((b) => b.id), ['kiwoom', 'toss']);
  for (const b of list) {
    assert.deepEqual(contractViolations(b), [], b.id);
    assert.equal(typeof b.ops.accountNumbers, 'function', `${b.id} answers the account numbers of /api/me`);
  }
});

test('the contract check catches a feature turned on without its operation, and an operation left behind for a feature that is off', () => {
  const toss = registered().find((b) => b.id === 'toss')!;
  assert.deepEqual(contractViolations({ ...toss, features: { ...toss.features, cash: true } }), ['cash is on but cash is missing']);
  assert.deepEqual(contractViolations({ ...toss, features: { ...toss.features, chart: false } }), ['stockChart is present but chart is off']);
  assert.deepEqual(contractViolations({ ...toss, ops: { ...toss.ops, nothing: () => null } as any }), ['nothing belongs to no feature']);
});
