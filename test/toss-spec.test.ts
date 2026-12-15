/**
 * 토스 명세 fixture (test/fixtures/toss-spec.json): 중계 서버가 쓰는 경로가 모두 있고, $ref 가 모두 풀리고,
 * 뒤의 작업이 기대는 값(주문 상태, 차트 봉 단위, 토큰 요청 필드, 계좌 목록 필드)이 문서 그대로인지 본다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRef, tossSpec } from './toss-spec-helper.ts';

const PATHS = [
  '/oauth2/token', '/api/v1/accounts', '/api/v1/prices', '/api/v1/stocks', '/api/v1/stocks/all', '/api/v1/candles',
  '/api/v1/orderbook', '/api/v1/holdings', '/api/v1/buying-power', '/api/v1/sellable-quantity', '/api/v1/orders',
  '/api/v1/orders/{orderId}', '/api/v1/orders/{orderId}/modify', '/api/v1/orders/{orderId}/cancel',
  '/api/v1/market-indicators/prices', '/api/v1/market-indicators/{symbol}/candles', '/api/v1/market-indicators/{symbol}/investor-trading',
];

/** Decisions 의 토스 주문 상태 열 가지 */
const ORDER_STATUSES = [
  'PENDING', 'PARTIAL_FILLED', 'FILLED', 'PENDING_CANCEL', 'PENDING_REPLACE',
  'REJECTED', 'CANCEL_REJECTED', 'REPLACE_REJECTED', 'CANCELED', 'REPLACED',
];

const sorted = (xs: readonly unknown[]) => [...xs].map(String).sort();

test('the fixture is OpenAPI 1.2.32 with exactly the paths the relay uses', () => {
  assert.equal(tossSpec.doc.info.version, '1.2.32');
  assert.deepEqual(tossSpec.doc.servers, [{ url: 'https://openapi.tossinvest.com' }]);
  assert.deepEqual(sorted(Object.keys(tossSpec.doc.paths)), sorted(PATHS));
});

test('every $ref in the fixture resolves inside the fixture', () => {
  const refs = new Set<string>();
  JSON.stringify(tossSpec.doc, (key, value) => {
    if (key === '$ref') refs.add(value);
    return value;
  });
  assert.ok(refs.size > 20);
  for (const ref of refs) assert.notEqual(resolveRef(ref), undefined, `${ref} resolves`);
});

test('the order status enum is the ten Toss statuses, in a single order and in the order list', () => {
  assert.deepEqual(sorted(tossSpec.response('GET', '/api/v1/orders/{orderId}').enums.status), sorted(ORDER_STATUSES));
  assert.deepEqual(sorted(tossSpec.response('GET', '/api/v1/orders').enums['orders[].status']), sorted(ORDER_STATUSES));
});

test('candles come in 1m and 1d, for stocks and for market indicators', () => {
  assert.deepEqual(tossSpec.request('GET', '/api/v1/candles').enums.interval, ['1m', '1d']);
  assert.deepEqual(tossSpec.request('GET', '/api/v1/market-indicators/{symbol}/candles').enums.interval, ['1m', '1d']);
});

test('the token request takes grant_type, client_id and client_secret, and answers access_token, token_type and expires_in', () => {
  const req = tossSpec.request('POST', '/oauth2/token');
  assert.deepEqual(sorted(req.required), ['client_id', 'client_secret', 'grant_type']);
  assert.deepEqual(req.enums.grant_type, ['client_credentials']);
  assert.ok(tossSpec.doc.paths['/oauth2/token'].post.requestBody.content['application/x-www-form-urlencoded']);
  assert.deepEqual(sorted(tossSpec.response('POST', '/oauth2/token').required), ['access_token', 'expires_in', 'token_type']);
});

test('the account list answers accountNo, accountSeq and accountType, and account APIs take the account header', () => {
  const res = tossSpec.response('GET', '/api/v1/accounts');
  assert.deepEqual(sorted(res.required), ['[].accountNo', '[].accountSeq', '[].accountType']);
  assert.ok(res.enums['[].accountType'].includes('BROKERAGE'));
  assert.ok(tossSpec.request('GET', '/api/v1/holdings').required.includes('X-Tossinvest-Account'));
  assert.ok(!tossSpec.request('GET', '/api/v1/accounts').fields.includes('X-Tossinvest-Account'));
});
