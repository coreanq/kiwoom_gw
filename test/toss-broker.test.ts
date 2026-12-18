/**
 * 토스 브로커 뼈대 (src/brokers/toss/index.ts): 통합 키 읽기, 지문, 그리고 /api/me 가 토스 사용자에게 답하는 것.
 * 가짜 fetch 로만 확인한다. 키는 지어낸 값이다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Mode } from '../src/store.ts';
import { AuthError } from '../src/auth.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { TOSS_GAPS_MS, TossClient, type TossGroup } from '../src/brokers/toss/client.ts';
import { TOSS_KEY_FORMAT_MESSAGE, tossBroker } from '../src/brokers/toss/index.ts';
import { FEATURES } from '../src/brokers/features.ts';
import { tossConsent } from './helpers.ts';

const NO_GAPS = Object.fromEntries(Object.keys(TOSS_GAPS_MS).map((g) => [g, 0])) as Record<TossGroup, number>;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
/** 점과 base64 기호가 들어 있어도 통합 키가 깨지지 않는다 */
const ID = 'tsck_live_made-up.client';
const SECRET = 's_made-up+secret/value=';

const ONE = [{ accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' }];
const TWO = [...ONE, { accountNo: '222-22-222222', accountSeq: 2, accountType: 'BROKERAGE' }];

function broker() {
  return tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: async () => assert.fail('no fetch'), gapsMs: NO_GAPS }) });
}

function rejected(parts: string[]): AuthError {
  try {
    broker().parseCreds(parts);
  } catch (e) {
    assert.ok(e instanceof AuthError, String(e));
    return e;
  }
  return assert.fail(`accepted ${parts.join('.')}`);
}

test('parseCreds reads two or three parts: base64url client id and secret, then the accountSeq', () => {
  const b = broker();
  assert.deepEqual(b.parseCreds([b64(ID), b64(SECRET)]), { clientId: ID, clientSecret: SECRET, accountSeq: null });
  assert.deepEqual(b.parseCreds([b64(ID), b64(SECRET), '123456789012345678']), { clientId: ID, clientSecret: SECRET, accountSeq: '123456789012345678' });
  // accountSeq 는 int64: 19자리까지
  assert.deepEqual(b.parseCreds([b64(ID), b64(SECRET), '9223372036854775807']), { clientId: ID, clientSecret: SECRET, accountSeq: '9223372036854775807' });
});

test('every wrong shape of the Toss key is a 400 naming the Toss key', () => {
  const kiwoomShaped = ['PSl3Zx9QmT4vB7nK2cR8wY5aJ1hD6fG0', 'Xq7Lm2Np9Rt4Vw8Yz3Bc6Df1Gh5Jk0MnPqRsTuVwXyZaBcDeFgHiJkLmNoPq'];
  const wrong: Array<[string, string[]]> = [
    ['one part', [b64(ID)]],
    ['four parts', [b64(ID), b64(SECRET), '1', '2']],
    ['empty id', ['', b64(SECRET)]],
    ['not base64url', ['abc+def', b64(SECRET)]],
    ['padding', [`${b64('ab')}==`, b64(SECRET)]],
    ['not canonical', ['AB', b64(SECRET)]],
    // 'YR' 은 "a" 로 풀리지만 "a" 는 'YQ' 로 돌아간다 (풀린 값은 출력 가능한 글자라 정규 모양 검사만 막는다)
    ['not canonical YR', ['YR', b64(SECRET)]],
    ['not printable', [b64(ID), b64('비밀 값')]],
    ['control byte', [Buffer.from([0x01, 0x41]).toString('base64url'), b64(SECRET)]],
    ['accountSeq not digits', [b64(ID), b64(SECRET), '12a']],
    ['accountSeq 20 digits', [b64(ID), b64(SECRET), '12345678901234567890']],
    ['a Kiwoom key', kiwoomShaped],
  ];
  for (const [name, parts] of wrong) {
    const e = rejected(parts);
    assert.equal(e.status, 400, name);
    assert.equal(e.message, TOSS_KEY_FORMAT_MESSAGE, name);
  }
  assert.ok(TOSS_KEY_FORMAT_MESSAGE.includes('토스'));
});

test('the fingerprint is sha256 of "toss-client-id:" and the client id', () => {
  const fp = createHash('sha256').update(`toss-client-id:${ID}`).digest('hex');
  assert.equal(broker().fingerprint({ clientId: ID, clientSecret: SECRET, accountSeq: null }), fp);
  assert.equal(broker().fingerprint({ clientId: ID, clientSecret: 'other', accountSeq: '2' }), fp, 'only the client id counts');
});

/** 지금까지 켠 토스 기능 (시세, 잔고·주문 조회·주문가능금액, 시장가·지정가 주문과 정정·취소). 나머지는 모두 false */
const TOSS_FEATURES_NOW = {
  ...Object.fromEntries(Object.keys(FEATURES).map((f) => [f, false])),
  search: true, stock: true, chart: ['minute:1', 'day'], orderbook: true, profile: true, index: true, 'index-chart': ['minute:1', 'day'],
  balance: true, orders: true, available: true, order: ['market', 'limit'], amend: true,
};

test('the broker is Toss, real only, with the market-data, account-query and order features on and the rest off', () => {
  const b = broker();
  assert.deepEqual([b.id, b.name, b.shortName, b.modes], ['toss', '토스증권', '토스', ['real']]);
  assert.deepEqual(b.features, TOSS_FEATURES_NOW);
  assert.deepEqual(Object.keys(b.ops), [
    'accountNumbers', 'stockInfo', 'stockChart', 'orderbook', 'stockProfile', 'searchStocks', 'indexInfo', 'indexChart',
    'balance', 'openOrders', 'filledOrders', 'fillsOn', 'orderStatus', 'available', 'beginOrder', 'amendOrder',
  ]);
});

interface Me {
  mode: string;
  accounts: string[] | null;
  accountsError?: string;
  features: Record<string, unknown>;
}

/** 토스 사용자와 앱. fetch 는 토큰과 계좌 목록만 답한다 */
function setup(mode: Mode, accounts: unknown[], accountSeq?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-toss-'));
  const store = new Store(join(dir, 'users.json'));
  const calls: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === '/oauth2/token') return Response.json({ access_token: 'tok-made-up', token_type: 'Bearer', expires_in: 86_400 });
    if (path === '/api/v1/accounts') return Response.json({ result: accounts });
    return Response.json({ error: { requestId: 'r', code: 'not-found', message: '없음' } }, { status: 404 });
  };
  const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch, gapsMs: NO_GAPS }) });
  const app = createApp({
    store, brokers: { toss }, orderLog: new OrderLog(join(dir, 'orders.jsonl')),
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '토스사용자', mode, permissions: ['info'], broker: 'toss' });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: tossConsent() });
  const key = [token, b64(ID), b64(SECRET), ...(accountSeq ? [accountSeq] : [])].join('.');
  const me = async () => {
    const r = await app.request('/api/me', { headers: { authorization: `Bearer ${key}` } });
    return { status: r.status, body: (await r.json()) as Me };
  };
  return { me, calls, store, user };
}

test('/api/me for a Toss user answers real mode and the account list without naming the broker, with one token', async () => {
  const { me, calls, store, user } = setup('real', ONE);
  const { status, body } = await me();
  assert.equal(status, 200);
  assert.deepEqual(['broker' in body, 'brokerName' in body], [false, false]);
  assert.equal(body.mode, 'real');
  assert.deepEqual(body.accounts, ['111-11-111111']);
  assert.deepEqual(body.features, TOSS_FEATURES_NOW);
  assert.deepEqual(calls, ['/oauth2/token', '/api/v1/accounts'], 'the key proof and the account list share one token');
  assert.equal(store.getUser(user.id)?.keyPin, createHash('sha256').update(`toss-client-id:${ID}`).digest('hex'));
});

test('/api/me puts the account in the key first among the BROKERAGE accounts', async () => {
  const { me } = setup('real', TWO, '2');
  assert.deepEqual((await me()).body.accounts, ['222-22-222222', '111-11-111111']);
});

test('/api/me with several accounts and none in the key tells to make the key again', async () => {
  const { me } = setup('real', TWO);
  const { status, body } = await me();
  assert.equal(status, 200);
  assert.equal(body.accounts, null);
  assert.ok(String(body.accountsError).includes('통합 키를 다시 만들'), body.accountsError);
  assert.match(String(body.accountsError), /^이 증권사 키로 쓸/, 'me does not name the broker');
});

test('a Toss user in mock mode gets the 403 mode message and nothing is fetched', async () => {
  const { me, calls } = setup('mock', ONE);
  const { status, body } = await me();
  assert.equal(status, 403);
  assert.deepEqual(body, { error: '증권사에는 모의투자가 없습니다. 운영자에게 문의하세요.' }, 'me does not name the broker');
  assert.deepEqual(calls, []);
});
