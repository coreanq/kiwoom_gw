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
