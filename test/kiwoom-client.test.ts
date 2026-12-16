import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

/** 307 로 다른 주소를 가리키는 서버와 그 다른 주소. seen: 다른 주소가 받은 본문 */
async function redirecting() {
  const seen: string[] = [];
  const other = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => { seen.push(body); res.end('{}'); });
  });
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  const first = createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/oauth2/token` });
    res.end();
  });
  await new Promise<void>((resolve) => first.listen(0, '127.0.0.1', resolve));
  return { seen, rest: `http://127.0.0.1:${(first.address() as AddressInfo).port}`, close: () => { first.close(); other.close(); } };
}

test('a redirect answer is not followed: the app key and secret go to no other address', async () => {
  const { seen, rest, close } = await redirecting();
  try {
    const endpoint = { rest, ws: 'ws://127.0.0.1:1' };
    const client = new KiwoomClient({ real: endpoint, mock: endpoint });
    await assert.rejects(client.token('u1', 'mock', A), KiwoomError);
    assert.deepEqual(seen, []);
  } finally {
    close();
  }
});

test('a fetch error that quotes the request header does not put the Kiwoom token into the message', async () => {
  // 진짜 fetch 는 헤더에 넣을 수 없는 값을 오류 글에 그대로 적는다
  const client = new KiwoomClient(ENDPOINTS, (async (url: string, init?: RequestInit) =>
    url.endsWith('/oauth2/token')
      ? Response.json({ return_code: 0, token: 'LIVE\nTOKEN', expires_dt: '20991231000000' })
      : fetch(url, init)) as typeof fetch);
  await assert.rejects(client.call('u1', 'mock', A, REQ), (e: unknown) => {
    assert.ok(e instanceof KiwoomError);
    assert.equal(e.message, '키움 서버에 연결하지 못했습니다.');
    return true;
  });
});

test('keys and the token that Kiwoom repeats in an answer are hidden, in refusals and in accepted answers', async () => {
  const creds = { appKey: 'long-made-up-app-key-1', secretKey: 'long-made-up-secret-1' };
  const token = 'tok-long-made-up-app-key-1-long-made-up-secret-1-1';
  const echo = `key ${creds.appKey} secret ${creds.secretKey} token ${token}`;
  const { fake, client } = setup();
  fake.reply('/api/dostk/stkinfo', { body: { return_code: 20, return_msg: echo } }, { body: { return_code: 0, return_msg: echo, price: '75300' } });
  const refusal = await client.call('u1', 'mock', creds, REQ).then(() => null, (e: Error) => e.message);
  assert.equal(refusal, '키움 오류: key *** secret *** token ***');
  const { data } = await client.call('u1', 'mock', creds, REQ);
  assert.deepEqual(data, { return_code: 0, return_msg: 'key *** secret *** token ***', price: '75300' });

  fake.reply('/oauth2/token', { body: { return_code: 3, return_msg: `bad ${creds.appKey} ${creds.secretKey}` } });
  await assert.rejects(client.token('u2', 'mock', creds), (e: Error) => e.message === '키움 토큰 발급 실패: bad *** ***');
});

test('a token that arrives after dropUser is used once but not kept (a slow token request outlives its order)', async () => {
  const fake = new FakeKiwoom();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const client = new KiwoomClient(ENDPOINTS, (async (url: string, init?: RequestInit) => {
    const res = await fake.fetch(url, init);
    await gate;
    return res;
  }) as typeof fetch);
  const slow = client.token('u1', 'mock', A);
  const other = client.token('u2', 'mock', B);
  client.dropUser('u1');
  release();
  assert.match(await slow, /^tok-appA/);
  await other;
  await client.token('u1', 'mock', A);
  assert.equal(fake.tokenCalls().length, 3, 'u1 asks again');
  await client.token('u2', 'mock', B);
  await client.token('u1', 'mock', A);
  assert.equal(fake.tokenCalls().length, 3, 'u2 and the new u1 token are kept');
});
