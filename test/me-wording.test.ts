import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { KEY_SHAPE_MESSAGE } from '../src/auth.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { withoutBrokerName } from '../src/me-wording.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

const APP_KEY = 'APPKEY-MADE-UP-123';
const SECRET = 'SECRET-MADE-UP-456';
const NAMED = /키움|kiwoom/i;

/** pinned: 키가 이미 묶인 사용자. false 면 처음 쓰는 키 */
function setup(pinned: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-me-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const brokers = kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), fillCheckWaitsMs: [0, 0, 0] });
  const app = createApp({
    store, brokers, orderLog: new OrderLog(join(dir, 'orders.jsonl')),
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions: ['info'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  if (pinned) store.updateUser(user.id, { keyPin: keyFingerprint(APP_KEY) });
  const get = (path: string, key = `${token}.${APP_KEY}.${SECRET}`) => app.request(path, { headers: { authorization: `Bearer ${key}` } });
  return { fake, get, token, kiwoom: brokers.kiwoom! };
}

test('the broker name becomes 증권사 and the particle after it follows', () => {
  const kiwoom = setup(true).kiwoom;
  const say = (text: string) => withoutBrokerName(text, [kiwoom]);
  assert.equal(say('키움이 지금 답하지 않습니다.'), '증권사가 지금 답하지 않습니다.');
  assert.equal(say('키움증권은 답했고 키움을 거쳐 키움으로 갑니다'), '증권사는 답했고 증권사를 거쳐 증권사로 갑니다');
  assert.equal(say('키움증권에는 모의투자가 없습니다.'), '증권사에는 모의투자가 없습니다.');
  assert.equal(say('키움 토큰 발급 실패: [8001:앱키]'), '증권사 토큰 발급 실패: [8001:앱키]');
  assert.equal(say('이 키움 키는 이미 다른 사용자에게 등록되어 있습니다.'), '이 증권사 키는 이미 다른 사용자에게 등록되어 있습니다.');
  assert.equal(say('접속 토큰이 없거나 올바르지 않습니다.'), '접속 토큰이 없거나 올바르지 않습니다.');
  // 받침 없는 이름 뒤의 조사는 그대로
  const toss = { ...kiwoom, name: '토스증권', shortName: '토스' };
  assert.equal(withoutBrokerName('토스가 답하지 않고 토스증권이 거절했습니다', [kiwoom, toss]), '증권사가 답하지 않고 증권사가 거절했습니다');
});

test('me: a key the broker refuses gives the reason without the broker name', async () => {
  const { get, fake } = setup(false);
  fake.reply('/oauth2/token', { status: 400, body: { return_code: 3, return_msg: '[8001:앱키가 올바르지 않습니다]' } });
  const r = await get('/api/me');
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.match(body.accountsError, /^증권사 토큰 발급 실패: [^\n]*8001/);
  assert.doesNotMatch(JSON.stringify(body), NAMED);
});

test('me: a failed account lookup gives the reason without the broker name', async () => {
  const { get, fake } = setup(true);
  fake.reply('/api/dostk/acnt', { body: { return_code: 5, return_msg: '조회 실패' } });
  const body: any = await (await get('/api/me')).json();
  assert.equal(body.accountsError, '증권사 오류: 조회 실패');
  assert.doesNotMatch(JSON.stringify(body), NAMED);
});

test('me: a broker that does not answer gives 503 without the broker name or kiwoomCode', async () => {
  const { get, fake } = setup(false);
  fake.reply('/oauth2/token', new Error('connect refused'));
  const r = await get('/api/me');
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: '증권사 서버에 연결하지 못했습니다.', brokerCode: null });
});

test('me: a combined key of the wrong shape and a key other than the pinned one get the common sentences', async () => {
  const { get, token } = setup(true);
  const shape = await get('/api/me', `${token}.ONLY-ONE-PART`);
  assert.deepEqual([shape.status, await shape.json()], [400, { error: KEY_SHAPE_MESSAGE }]);
  const other = await get('/api/me', `${token}.OTHER-APP-KEY.${SECRET}`);
  assert.deepEqual([other.status, await other.json()], [403, { error: '이 접속 토큰에 등록된 증권사 키와 다릅니다. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.' }]);
});

test('other addresses keep the broker name in their errors', async () => {
  const { get, fake } = setup(true);
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 5, return_msg: '조회 실패' } });
  const body: any = await (await get('/api/stocks/005930')).json();
  assert.equal(body.error, '키움 오류: 조회 실패');
  assert.ok('kiwoomCode' in body);
});
