import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KiwoomClient, KiwoomError } from '../src/brokers/kiwoom/client.ts';
import { ENDPOINTS, FakeKiwoom } from './helpers.ts';

const A = { appKey: 'appA', secretKey: 'secA' };
const B = { appKey: 'appB', secretKey: 'secB' };
const REQ = { apiId: 'ka10001', path: '/api/dostk/stkinfo', body: { stk_cd: '005930' } };

function setup() {
  const fake = new FakeKiwoom();
  const client = new KiwoomClient(ENDPOINTS, fake.fetch);
  return { fake, client };
}

test('each credential pair gets its own token, reused while valid', async () => {
  const { fake, client } = setup();
  await client.call('u1', 'mock', A, REQ);
  await client.call('u2', 'mock', B, REQ);
  await client.call('u1', 'mock', A, REQ);

  assert.equal(fake.tokenCalls().length, 2);
  const [a1, b1, a2] = fake.apiCalls().map((c) => c.headers.authorization);
  assert.match(a1, /^Bearer tok-appA-secA-/);
  assert.match(b1, /^Bearer tok-appB-secB-/);
  assert.equal(a2, a1);
});

test('same app key with a different secret never reuses the cached token', async () => {
  const { fake, client } = setup();
  await client.call('u1', 'mock', A, REQ);
  await client.call('u1', 'mock', { appKey: 'appA', secretKey: 'WRONG' }, REQ);

  assert.equal(fake.tokenCalls().length, 2);
  assert.notEqual(fake.apiCalls()[0].headers.authorization, fake.apiCalls()[1].headers.authorization);
});

test('mode picks the host: mock → mockapi, real → api', async () => {
  const { fake, client } = setup();
  await client.call('u1', 'mock', A, REQ);
  await client.call('u1', 'real', A, REQ);

  const hosts = fake.calls.map((c) => new URL(c.url).host);
  assert.deepEqual(hosts, ['mockapi.test', 'mockapi.test', 'api.test', 'api.test']);
});

test('request carries api-id, bearer token and continuation headers', async () => {
  const { fake, client } = setup();
  fake.reply('/api/dostk/acnt', { body: { return_code: 0 }, headers: { 'cont-yn': 'Y', 'next-key': 'K2' } });
  const r = await client.call('u1', 'mock', A, {
    apiId: 'kt00018', path: '/api/dostk/acnt', body: { qry_tp: '1' }, nextKey: 'K1',
  });

  const sent = fake.apiCalls()[0];
  assert.equal(sent.headers['api-id'], 'kt00018');
  assert.equal(sent.headers['cont-yn'], 'Y');
  assert.equal(sent.headers['next-key'], 'K1');
  assert.deepEqual(sent.body, { qry_tp: '1' });
  assert.equal(r.contYn, 'Y');
  assert.equal(r.nextKey, 'K2');
});

test('auth-expiry code: token is re-issued and the call retried once', async () => {
  const { fake, client } = setup();
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 3, return_msg: '[8005:Token이 유효하지 않습니다]' } });
  const r = await client.call('u1', 'mock', A, REQ);

  assert.equal(r.data.return_code, 0);
  assert.equal(fake.tokenCalls().length, 2);
  assert.equal(fake.apiCalls().length, 2);
});

test('HTTP 5xx is not retried', async () => {
  const { fake, client } = setup();
  fake.reply('/api/dostk/stkinfo', { status: 502, body: { error: 'bad gateway' } });
  await assert.rejects(client.call('u1', 'mock', A, REQ), KiwoomError);
  assert.equal(fake.apiCalls().length, 1);
});

test('network error or timeout is not retried', async () => {
  const { fake, client } = setup();
  fake.reply('/api/dostk/stkinfo', new Error('socket hang up'));
  await assert.rejects(client.call('u1', 'mock', A, REQ));
  assert.equal(fake.apiCalls().length, 1);
});

test('unreachable Kiwoom becomes a KiwoomError saying so', async () => {
  const { fake, client } = setup();
  fake.reply('/oauth2/token', new TypeError('fetch failed'));
  await assert.rejects(client.call('u1', 'mock', A, REQ), (e: unknown) => {
    assert.ok(e instanceof KiwoomError);
    assert.equal(e.returnCode, null);
    assert.match(e.message, /키움 서버에 연결하지 못했습니다/);
    return true;
  });
});

test('timeout becomes a KiwoomError saying so', async () => {
  const { fake, client } = setup();
  fake.reply('/api/dostk/stkinfo', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  await assert.rejects(client.call('u1', 'mock', A, REQ), /키움 응답 시간 초과/);
});

test('other Kiwoom errors surface their code and message without retry', async () => {
  const { fake, client } = setup();
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 20, return_msg: '[2000:종목코드가 없습니다]' } });
  await assert.rejects(client.call('u1', 'mock', A, REQ), (e: unknown) => {
    assert.ok(e instanceof KiwoomError);
    assert.equal(e.returnCode, 20);
    assert.match(e.message, /종목코드가 없습니다/);
    return true;
  });
  assert.equal(fake.apiCalls().length, 1);
});

test('token issue failure surfaces Kiwoom message (e.g. unregistered IP)', async () => {
  const { fake, client } = setup();
  fake.reply('/oauth2/token', { body: { return_code: 8010, return_msg: '[8010:등록되지 않은 IP입니다]' } });
  await assert.rejects(client.call('u1', 'mock', A, REQ), /등록되지 않은 IP/);
  assert.equal(fake.apiCalls().length, 0);
});

test('dropUser forgets only that user\'s tokens', async () => {
  const { fake, client } = setup();
  await client.call('u1', 'mock', A, REQ);
  await client.call('u2', 'mock', B, REQ);
  client.dropUser('u1');
  await client.call('u1', 'mock', A, REQ);
  await client.call('u2', 'mock', B, REQ);

  assert.equal(fake.tokenCalls().length, 3);
  assert.deepEqual(fake.tokenCalls().map((c) => c.body.appkey), ['appA', 'appB', 'appA']);
});
