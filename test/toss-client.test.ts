/**
 * 토스 호출기 (src/brokers/toss/client.ts): 토큰, 다시 보내기, 오류 구분, 계좌 헤더, 호출 간격.
 * 가짜 fetch 로만 확인한다 (실제 토스는 부르지 않는다). 키·토큰은 지어낸 값이다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TOSS_GAPS_MS, TossClient, TossError, type TossGroup } from '../src/brokers/toss/client.ts';
import type { TossCreds } from '../src/brokers/toss/index.ts';

const REST = 'https://toss.test';
const CREDS: TossCreds = { clientId: 'made-up-client-a', clientSecret: 'made-up-secret-a', accountSeq: null };
const CREDS_B: TossCreds = { clientId: 'made-up-client-b', clientSecret: 'made-up-secret-b', accountSeq: null };
const NO_GAPS = Object.fromEntries(Object.keys(TOSS_GAPS_MS).map((g) => [g, 0])) as Record<TossGroup, number>;

const HOLDINGS = { method: 'GET', path: '/api/v1/holdings', account: true } as const;
const PRICES = { method: 'GET', path: '/api/v1/prices', query: { symbols: '005930' } } as const;
const STOCKS = { method: 'GET', path: '/api/v1/stocks', query: { symbols: '005930' } } as const;

interface Sent {
  method: string;
  path: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  startedAt: number;
  endedAt: number;
}

/**
 * status/body 로 만든 답, raw 는 본문 글자 그대로, hang 은 끊길 때까지 답하지 않음,
 * hang-body 는 200 과 헤더는 바로 주고 본문은 끊길 때까지 주지 않음 (실제 fetch 처럼 끊기면 본문 읽기가 AbortError)
 */
type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string>; delayMs?: number } | Error | 'hang' | 'hang-body';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 가짜 토스. 줄 세운 답이 없으면 토큰은 tok-<번호>, 계좌 목록은 accounts, 그 밖에는 { result: { path } } */
class FakeToss {
  sent: Sent[] = [];
  issued = 0;
  accounts: unknown[] = [{ accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' }];
  private readonly queues = new Map<string, Reply[]>();

  /** key: "GET /api/v1/prices" 처럼 */
  reply(key: string, ...replies: Reply[]): void {
    this.queues.set(key, [...(this.queues.get(key) ?? []), ...replies]);
  }

  tokenCalls(): Sent[] {
    return this.sent.filter((s) => s.path === '/oauth2/token');
  }

  to(path: string): Sent[] {
    return this.sent.filter((s) => s.path === path);
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const s: Sent = {
      method: init?.method ?? 'GET', path: url.pathname, url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? String(init.body) : '',
      startedAt: Date.now(), endedAt: 0,
    };
    this.sent.push(s);
    const r = this.queues.get(`${s.method} ${s.path}`)?.shift();
    try {
      if (r === 'hang') {
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
        });
      }
      if (r === 'hang-body') {
        const body = new ReadableStream({
          start(c) {
            init?.signal?.addEventListener('abort', () => c.error(new DOMException('This operation was aborted', 'AbortError')));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (r instanceof Error) throw r;
      if (r) {
        if (r.delayMs) await sleep(r.delayMs);
        return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json', ...r.headers } });
      }
      if (s.path === '/oauth2/token') {
        this.issued += 1;
        return Response.json({ access_token: `tok-${this.issued}`, token_type: 'Bearer', expires_in: 86_400 });
      }
      if (s.path === '/api/v1/accounts') return Response.json({ result: this.accounts });
      return Response.json({ result: { path: s.path } });
    } finally {
      s.endedAt = Date.now();
    }
  };
}

function setup(opts: { now?: () => number; gapsMs?: Partial<Record<TossGroup, number>>; timeoutMs?: number; orderWaitMs?: number } = {}) {
  const fake = new FakeToss();
  const client = new TossClient({
    rest: REST, fetch: fake.fetch, now: opts.now, gapsMs: opts.gapsMs ?? NO_GAPS, timeoutMs: opts.timeoutMs, orderWaitMs: opts.orderWaitMs,
  });
  return { fake, client };
}

/** 토스 오류 envelope */
const tossErr = (code: string, message: string, data?: Record<string, unknown>) => ({ error: { requestId: 'req-made-up-1', code, message, ...(data ? { data } : {}) } });

async function caught(p: Promise<unknown>): Promise<TossError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof TossError, `TossError, got ${String(e)}`);
    return e;
  }
  return assert.fail('expected a TossError');
}

test('the token request is a form-urlencoded POST with grant_type, client_id and client_secret', async () => {
  const { fake, client } = setup();
  assert.equal(await client.token('u1', CREDS), 'tok-1');
  const [t] = fake.tokenCalls();
  assert.equal(t.method, 'POST');
  assert.equal(t.url, `${REST}/oauth2/token`);
  assert.equal(t.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(t.body)), {
    grant_type: 'client_credentials', client_id: CREDS.clientId, client_secret: CREDS.clientSecret,
  });
});

test('two concurrent calls of one user issue one token', async () => {
  const { fake, client } = setup();
  const results = await Promise.all([client.call('u1', CREDS, 'MARKET_DATA', PRICES), client.call('u1', CREDS, 'STOCK', STOCKS)]);
  assert.deepEqual(results, [{ path: '/api/v1/prices' }, { path: '/api/v1/stocks' }]);
  assert.equal(fake.tokenCalls().length, 1);
  assert.deepEqual(fake.sent.filter((s) => s.path !== '/oauth2/token').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-1']);
  assert.equal(fake.to('/api/v1/prices')[0].url, `${REST}/api/v1/prices?symbols=005930`);
});

test('a token is reused until 60 seconds before it expires, then issued again; another user gets their own', async () => {
  let now = 1_000_000;
  const { fake, client } = setup({ now: () => now });
  await client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  now += 86_400_000 - 60_000 - 1;
  await client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  assert.equal(fake.tokenCalls().length, 1);
  now += 1;
  await client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  assert.equal(fake.tokenCalls().length, 2);
  await client.call('u2', CREDS_B, 'MARKET_DATA', PRICES);
  assert.deepEqual(fake.to('/api/v1/prices').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']);
});

test('a 401 invalid-token, expired-token or token-revoked reissues once and repeats the call once with the identical body', async () => {
  for (const code of ['invalid-token', 'expired-token', 'token-revoked']) {
    const { fake, client } = setup();
    fake.reply('POST /api/v1/orders', { status: 401, body: tossErr(code, '토큰 문제') });
    const body = { clientOrderId: 'c-made-up-1', symbol: '005930', side: 'BUY', orderType: 'MARKET', quantity: '1' };
    const r = await client.call('u1', CREDS, 'ORDER', { method: 'POST', path: '/api/v1/orders', body, account: true });
    assert.deepEqual(r, { path: '/api/v1/orders' }, code);
    const posts = fake.to('/api/v1/orders');
    assert.equal(posts.length, 2, code);
    assert.equal(posts[1].body, posts[0].body, code);
    assert.deepEqual(JSON.parse(posts[1].body), body, code);
    assert.equal(posts[1].headers['content-type'], 'application/json', code);
    assert.deepEqual(posts.map((p) => p.headers.authorization), ['Bearer tok-1', 'Bearer tok-2'], code);
    assert.equal(fake.tokenCalls().length, 2, code);
  }
});

test('a second 401 is thrown as it is, without a third send', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/holdings', { status: 401, body: tossErr('token-revoked', '다른 토큰') }, { status: 401, body: tossErr('expired-token', '토큰 만료') });
  const e = await caught(client.call('u1', CREDS, 'ASSET', HOLDINGS));
  assert.equal(e.status, 401);
  assert.equal(e.code, 'expired-token');
  assert.equal(fake.to('/api/v1/holdings').length, 2);
  assert.equal(fake.tokenCalls().length, 2);
});

test('any other 401 is thrown without a reissue', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/prices', { status: 401, body: tossErr('login-user-not-found', '로그인 정보를 찾을 수 없습니다.') }, { status: 401, raw: '' });
  const e1 = await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES));
  assert.equal(e1.code, 'login-user-not-found');
  const e2 = await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES));
  assert.equal(e2.status, 401);
  assert.equal(e2.refused, false, 'no Toss envelope');
  assert.equal(fake.tokenCalls().length, 1);
  assert.equal(fake.to('/api/v1/prices').length, 2);
});

test('two calls answered 401 at once reissue the token only once', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/prices', { status: 401, body: tossErr('token-revoked', '다른 토큰') });
  // 두 번째 호출의 401 은 첫 호출이 새 토큰을 받은 뒤에 온다: 그 새 토큰을 지우고 또 받으면 안 된다
  fake.reply('GET /api/v1/stocks', { status: 401, body: tossErr('token-revoked', '다른 토큰'), delayMs: 40 });
  await Promise.all([client.call('u1', CREDS, 'MARKET_DATA', PRICES), client.call('u1', CREDS, 'STOCK', STOCKS)]);
  assert.equal(fake.tokenCalls().length, 2);
  assert.deepEqual(fake.to('/api/v1/stocks').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
});

test('a second 401 that arrives while the reissue is in flight joins it: one reissue, both calls get their result', async () => {
  const { fake, client } = setup();
  fake.reply(
    'POST /oauth2/token',
    { body: { access_token: 'tok-1', token_type: 'Bearer', expires_in: 86_400 } },
    { delayMs: 60, body: { access_token: 'tok-2', token_type: 'Bearer', expires_in: 86_400 } },
  );
  fake.reply('GET /api/v1/prices', { status: 401, body: tossErr('token-revoked', '다른 토큰') });
  // 두 번째 401 은 다시 받는 토큰(60ms 걸림)이 오기 전에 온다
  fake.reply('GET /api/v1/stocks', { status: 401, body: tossErr('token-revoked', '다른 토큰'), delayMs: 15 });
  const results = await Promise.all([client.call('u1', CREDS, 'MARKET_DATA', PRICES), client.call('u1', CREDS, 'STOCK', STOCKS)]);
  assert.deepEqual(results, [{ path: '/api/v1/prices' }, { path: '/api/v1/stocks' }]);
  assert.equal(fake.tokenCalls().length, 2, 'exactly one reissue');
  assert.deepEqual(fake.to('/api/v1/prices').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  assert.deepEqual(fake.to('/api/v1/stocks').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  const reissue = fake.tokenCalls()[1];
  assert.ok(fake.to('/api/v1/stocks')[0].endedAt < reissue.endedAt, 'the second 401 came while the reissue was in flight');
});

test('after a token-retry 401, a repeat that times out or gets a 5xx is not tried a third time and is not a refusal', async () => {
  const { fake, client } = setup({ timeoutMs: 20 });
  const order = { method: 'POST', path: '/api/v1/orders', body: { clientOrderId: 'c-made-up-2', symbol: '005930' }, account: true } as const;
  fake.reply(
    'POST /api/v1/orders',
    { status: 401, body: tossErr('token-revoked', '다른 토큰') }, 'hang',
    { status: 401, body: tossErr('token-revoked', '다른 토큰') }, { status: 503, body: tossErr('internal-error', '처리 중 문제') },
  );
  const e1 = await caught(client.call('u1', CREDS, 'ORDER', order));
  assert.deepEqual([e1.answered, e1.refused, e1.status], [false, false, null]);
  assert.equal(fake.to('/api/v1/orders').length, 2);
  const e2 = await caught(client.call('u1', CREDS, 'ORDER', order));
  assert.deepEqual([e2.answered, e2.refused, e2.status], [true, false, 503]);
  assert.equal(fake.to('/api/v1/orders').length, 4, 'no third attempt in either call');
  assert.equal(fake.tokenCalls().length, 3);
  assert.equal(new Set(fake.to('/api/v1/orders').map((s) => s.body)).size, 1, 'every send carried the identical body');
});

test('dropUser during an in-flight token issue: the issued token is not kept', async () => {
  const { fake, client } = setup();
  fake.reply('POST /oauth2/token', { delayMs: 30, body: { access_token: 'tok-dropped', token_type: 'Bearer', expires_in: 86_400 } });
  const flying = client.token('u1', CREDS);
  client.dropUser('u1');
  assert.equal(await flying, 'tok-dropped', 'the caller that asked still gets its answer');
  assert.equal(await client.token('u1', CREDS), 'tok-1', 'the next call issues a new token');
  assert.equal(fake.tokenCalls().length, 2);
});

test('a timeout while reading the body is "did not answer"', { timeout: 5000 }, async () => {
  const { fake, client } = setup({ timeoutMs: 30 });
  fake.reply('GET /api/v1/prices', 'hang-body');
  const e = await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES));
  assert.deepEqual([e.answered, e.refused, e.status, e.message], [false, false, null, '토스 응답 시간 초과']);
  assert.equal(fake.to('/api/v1/prices').length, 1);
});

test('a 500 is answered but not refused, and is not sent again', async () => {
  const { fake, client } = setup();
  fake.reply('POST /api/v1/orders', { status: 500, body: tossErr('internal-error', '처리 중 문제가 생겼어요.') });
  const e = await caught(client.call('u1', CREDS, 'ORDER', { method: 'POST', path: '/api/v1/orders', body: { symbol: '005930' }, account: true }));
  assert.equal(e.answered, true);
  assert.equal(e.refused, false);
  assert.equal(e.status, 500);
  assert.equal(fake.to('/api/v1/orders').length, 1);
});

test('a 408 is answered but not refused, even with the Toss envelope or the token OAuth shape, and is not sent again (a request timeout does not prove nothing was taken)', async () => {
  // 명세에 408 은 없다: 오류 모양만 맞춘 지어낸 답
  const { fake, client } = setup();
  fake.reply('POST /api/v1/orders', { status: 408, body: tossErr('request-timeout', '지어낸 요청 시간 초과') });
  const e = await caught(client.call('u1', CREDS, 'ORDER', { method: 'POST', path: '/api/v1/orders', body: { symbol: '005930' }, account: true }));
  assert.deepEqual([e.answered, e.refused, e.status, e.code], [true, false, 408, 'request-timeout']);
  assert.equal(fake.to('/api/v1/orders').length, 1, 'not sent again');
  assert.equal(fake.tokenCalls().length, 1, 'no token reissue');
  fake.reply('POST /oauth2/token', { status: 408, body: { error: 'request_timeout', error_description: '지어낸 요청 시간 초과' } });
  const t = await caught(client.token('u2', CREDS_B));
  assert.deepEqual([t.answered, t.refused, t.status, t.code], [true, false, 408, 'request_timeout']);
  assert.equal(fake.tokenCalls().length, 2, 'the token request is not sent again');
});

test('a network error and a timeout are "did not answer", and are not sent again', async () => {
  const { fake, client } = setup({ timeoutMs: 20 });
  // fetch 오류 메시지에는 주소나 내부 사정이 들어 있을 수 있다: 메시지는 정해진 한국어 한 줄만
  fake.reply('POST /api/v1/orders', new TypeError('getaddrinfo ENOTFOUND https://toss.test/api/v1/orders internal-detail'), 'hang');
  const order = { method: 'POST', path: '/api/v1/orders', body: { symbol: '005930' }, account: true } as const;
  const e1 = await caught(client.call('u1', CREDS, 'ORDER', order));
  assert.deepEqual([e1.answered, e1.refused, e1.status], [false, false, null]);
  assert.equal(e1.message, '토스 서버에 연결하지 못했습니다.');
  const e2 = await caught(client.call('u1', CREDS, 'ORDER', order));
  assert.deepEqual([e2.answered, e2.refused, e2.status], [false, false, null]);
  assert.equal(e2.message, '토스 응답 시간 초과');
  assert.equal(fake.to('/api/v1/orders').length, 2);
});

test('a 400 with the Toss envelope is refused and carries the Toss code and message', async () => {
  const { fake, client } = setup();
  fake.reply('POST /api/v1/orders', { status: 400, body: tossErr('invalid-request', '수량이 올바르지 않습니다.') });
  const e = await caught(client.call('u1', CREDS, 'ORDER', { method: 'POST', path: '/api/v1/orders', body: { symbol: '005930' }, account: true }));
  assert.deepEqual([e.answered, e.refused, e.status, e.code], [true, true, 400, 'invalid-request']);
  assert.deepEqual(e.body(), { error: '토스 오류: 수량이 올바르지 않습니다.', brokerCode: 'invalid-request' });
});

test('a field and tick size from the error data join the message; nothing else from the answer passes', async () => {
  const { fake, client } = setup();
  fake.reply('POST /api/v1/orders', {
    status: 400,
    body: tossErr('invalid-request', '주문 가격이 호가 단위에 맞지 않습니다.', { field: 'price', tickSize: '100', nearestPrices: ['50100', '50200'] }),
  });
  const e = await caught(client.call('u1', CREDS, 'ORDER', { method: 'POST', path: '/api/v1/orders', body: { symbol: '005930' }, account: true }));
  assert.deepEqual(e.body(), { error: '토스 오류: 주문 가격이 호가 단위에 맞지 않습니다. (항목: price, 호가 단위: 100)', brokerCode: 'invalid-request' });
});

test('a 4xx without the Toss envelope and an unreadable success are not refusals', async () => {
  const { fake, client } = setup();
  fake.reply(
    'GET /api/v1/prices',
    { status: 403, raw: '<html>blocked</html>' },
    { status: 400, body: { status: 400, error: 'Bad Request' } }, // 토큰 발급이 아닌 곳의 OAuth 같은 모양은 토스 오류가 아니다
    { status: 200, raw: 'not json' },
    { status: 200, body: { data: [] } },
  );
  for (let i = 0; i < 4; i += 1) {
    const e = await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES));
    assert.deepEqual([e.answered, e.refused, e.code], [true, false, null], `answer ${i}`);
  }
  fake.reply('POST /oauth2/token', { status: 200, body: { token_type: 'Bearer', expires_in: 86_400 } }, { status: 200, body: { access_token: 'tok-x', token_type: 'Bearer' } });
  for (const user of ['u2', 'u3']) {
    const e = await caught(client.token(user, CREDS));
    assert.deepEqual([e.answered, e.refused], [true, false], user);
  }
});

test('an access_token that is not printable ASCII without spaces is an unreadable token answer', async () => {
  const { fake, client } = setup();
  const bad = ['tok with space', '토큰', 'tok\tx', 12345, ''];
  for (const access_token of bad) fake.reply('POST /oauth2/token', { status: 200, body: { access_token, token_type: 'Bearer', expires_in: 86_400 } });
  for (const access_token of bad) {
    const e = await caught(client.token('u1', CREDS));
    assert.deepEqual([e.answered, e.refused, e.code], [true, false, null], JSON.stringify(access_token));
  }
  assert.equal(await client.token('u1', CREDS), 'tok-1', 'nothing bad was cached');
});

test('the OAuth error shape is a refusal only when its error is lower-case letters and underscores', async () => {
  const { fake, client } = setup();
  fake.reply(
    'POST /oauth2/token',
    { status: 400, body: { error: 'Invalid Request!', error_description: 'odd' } },
    { status: 400, body: { error: 'invalid-request', error_description: 'odd' } },
    { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed.' } },
  );
  for (const user of ['u1', 'u2']) {
    const e = await caught(client.token(user, CREDS));
    assert.deepEqual([e.answered, e.refused, e.code], [true, false, null], user);
    assert.equal(e.message, '토스 토큰 발급 실패: HTTP 400', user);
  }
  const e = await caught(client.token('u3', CREDS));
  assert.deepEqual([e.refused, e.code], [true, 'invalid_client']);
});

test('a 429 tells the wait from Retry-After and is not sent again', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/prices', {
    status: 429, headers: { 'retry-after': '3' }, body: tossErr('rate-limit-exceeded', '요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.'),
  });
  const e = await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES));
  assert.equal(e.retryAfter, 3);
  assert.equal(e.refused, true);
  assert.equal(e.message, '토스 오류: 요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요. 3초 뒤에 다시 시도하세요.');
  assert.equal(fake.to('/api/v1/prices').length, 1);
});

test('ip-not-allowed and the token access_denied tell how to register the server IP', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/prices', { status: 403, body: tossErr('ip-not-allowed', '허용되지 않은 IP 입니다.') });
  const e1 = await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES));
  assert.deepEqual([e1.refused, e1.code], [true, 'ip-not-allowed']);
  assert.ok(e1.message.includes('WTS 설정 > Open API > 허용 IP 관리'), e1.message);

  fake.reply('POST /oauth2/token', { status: 403, body: { error: 'access_denied', error_description: 'IP address not allowed' } });
  const e2 = await caught(client.token('u2', CREDS_B));
  assert.deepEqual([e2.refused, e2.status, e2.code], [true, 403, 'access_denied']);
  assert.ok(e2.message.startsWith('토스 토큰 발급 실패: IP address not allowed'), e2.message);
  assert.ok(e2.message.includes('WTS 설정 > Open API > 허용 IP 관리'), e2.message);
});

test('the account header is sent only with account: true, as the decimal accountSeq', async () => {
  const { fake, client } = setup();
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  await client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  assert.equal(fake.to('/api/v1/holdings')[0].headers['x-tossinvest-account'], '1');
  assert.equal(fake.to('/api/v1/prices')[0].headers['x-tossinvest-account'], undefined);
  assert.equal(fake.to('/api/v1/accounts')[0].headers['x-tossinvest-account'], undefined);
  assert.equal(fake.to('/api/v1/accounts')[0].headers.authorization, 'Bearer tok-1');
});

test('an 18-digit accountSeq stays exact from the account list to the header', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/accounts', { raw: '{"result":[{"accountNo":"222-22-222222","accountSeq":123456789012345678,"accountType":"BROKERAGE"}]}' });
  assert.deepEqual(await client.accounts('u1', CREDS), [{ accountNo: '222-22-222222', accountSeq: '123456789012345678', accountType: 'BROKERAGE' }]);
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  assert.equal(fake.to('/api/v1/holdings')[0].headers['x-tossinvest-account'], '123456789012345678');
  assert.equal(fake.to('/api/v1/accounts').length, 1, 'the account list is cached');
});

test('a 19-digit (int64) accountSeq stays exact; a BROKERAGE account whose accountSeq the combined key cannot carry is not counted as the only one', async () => {
  const { fake, client } = setup();
  fake.reply('GET /api/v1/accounts', {
    raw: '{"result":[{"accountNo":"222-22-222222","accountSeq":9223372036854775807,"accountType":"BROKERAGE"},{"accountNo":"333-33-333333","accountSeq":12345678901234567890,"accountType":"BROKERAGE"}]}',
  });
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  assert.equal(fake.to('/api/v1/holdings')[0].headers['x-tossinvest-account'], '9223372036854775807');
});

test('several BROKERAGE accounts and no account in the key: refused, nothing sent; the account in the key is used', async () => {
  const { fake, client } = setup();
  fake.accounts = [
    { accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' },
    { accountNo: '222-22-222222', accountSeq: 2, accountType: 'BROKERAGE' },
  ];
  const e = await caught(client.call('u1', CREDS, 'ASSET', HOLDINGS));
  assert.equal(e.refused, true);
  assert.ok(e.message.includes('통합 키를 다시 만들'), e.message);
  assert.equal(fake.to('/api/v1/holdings').length, 0);

  await client.call('u1', { ...CREDS, accountSeq: '2' }, 'ASSET', HOLDINGS);
  assert.equal(fake.to('/api/v1/holdings')[0].headers['x-tossinvest-account'], '2');
});

test('no BROKERAGE account and no account in the key is refused too', async () => {
  const { fake, client } = setup();
  fake.accounts = [];
  const e = await caught(client.accountSeq('u1', CREDS));
  assert.equal(e.refused, true);
  assert.ok(e.message.includes('통합 키를 다시 만들'), e.message);
});

test('an accountSeq that is not in the account list is refused', async () => {
  const { fake, client } = setup();
  const e = await caught(client.call('u1', { ...CREDS, accountSeq: '99' }, 'ASSET', HOLDINGS));
  assert.equal(e.refused, true);
  assert.ok(e.message.startsWith('통합 키의 계좌가 이 키의 계좌 목록에 없습니다'), e.message);
  assert.equal(fake.to('/api/v1/holdings').length, 0);
});

test('an accountSeq in the key that is in the list but not a BROKERAGE account is refused as "no account can be chosen"', async () => {
  const { fake, client } = setup();
  fake.accounts = [
    { accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' },
    { accountNo: '333-33-333333', accountSeq: 3, accountType: 'PENSION_SAVINGS' },
  ];
  const e = await caught(client.call('u1', { ...CREDS, accountSeq: '3' }, 'ASSET', HOLDINGS));
  assert.equal(e.refused, true);
  assert.ok(e.message.startsWith('이 토스증권 키로 쓸 종합매매 계좌를 정할 수 없습니다'), e.message);
  assert.ok(e.message.includes('통합 키를 다시 만들'), e.message);
  assert.equal(fake.to('/api/v1/holdings').length, 0);
});

test('an account row without a numeric accountSeq makes the whole account answer unreadable, and nothing is cached', async () => {
  const { fake, client } = setup();
  const good = { accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' };
  const rows = [
    [good, { accountNo: '222-22-222222', accountType: 'BROKERAGE' }],
    [good, { accountNo: '222-22-222222', accountSeq: null, accountType: 'BROKERAGE' }],
    [good, { accountNo: '222-22-222222', accountSeq: 'abc', accountType: 'BROKERAGE' }],
    [good, { accountNo: '222-22-222222', accountSeq: '', accountType: 'BROKERAGE' }],
    [good, null],
  ];
  for (const result of rows) fake.reply('GET /api/v1/accounts', { body: { result } });
  for (const result of rows) {
    const e = await caught(client.accountSeq('u1', CREDS));
    assert.deepEqual([e.answered, e.refused], [true, false], JSON.stringify(result));
  }
  assert.equal(await client.accountSeq('u1', CREDS), '1');
  assert.equal(fake.to('/api/v1/accounts').length, rows.length + 1);
});

test('the account list is kept for 10 minutes; an account opened later then leads to "make the key again"', async () => {
  let now = 1_000_000;
  const { fake, client } = setup({ now: () => now });
  assert.equal(await client.accountSeq('u1', CREDS), '1');
  fake.accounts = [
    { accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' },
    { accountNo: '222-22-222222', accountSeq: 2, accountType: 'BROKERAGE' },
  ];
  now += 10 * 60_000 - 1;
  assert.equal(await client.accountSeq('u1', CREDS), '1', 'still the cached list');
  assert.equal(fake.to('/api/v1/accounts').length, 1);
  now += 1;
  const e = await caught(client.accountSeq('u1', CREDS));
  assert.equal(e.refused, true);
  assert.ok(e.message.includes('통합 키를 다시 만들'), e.message);
  assert.equal(fake.to('/api/v1/accounts').length, 2);
  assert.equal(fake.tokenCalls().length, 1, 'the token is still valid');
});

test('calls of one user in one group are spaced; other groups and other users are not delayed', async () => {
  const GAP = 150;
  const { fake, client } = setup({ gapsMs: { ...NO_GAPS, ASSET: GAP } });
  await Promise.all([client.accountSeq('u1', CREDS), client.accountSeq('u2', CREDS_B)]);
  fake.sent.length = 0;
  await Promise.all([
    client.call('u1', CREDS, 'ASSET', HOLDINGS),
    client.call('u1', CREDS, 'ASSET', HOLDINGS),
    client.call('u1', CREDS, 'STOCK', STOCKS),
    client.call('u2', CREDS_B, 'ASSET', HOLDINGS),
  ]);
  const who = (s: Sent) => `${s.headers.authorization === 'Bearer tok-1' ? 'u1' : 'u2'} ${s.path}`;
  assert.deepEqual(fake.sent.slice(0, 3).map(who).sort(), ['u1 /api/v1/holdings', 'u1 /api/v1/stocks', 'u2 /api/v1/holdings']);
  assert.equal(who(fake.sent[3]), 'u1 /api/v1/holdings', 'the second call of u1 in ASSET goes last');
  const first = fake.sent.find((s) => who(s) === 'u1 /api/v1/holdings')!;
  assert.ok(fake.sent[3].startedAt - first.endedAt >= GAP - 10, `spaced by ${fake.sent[3].startedAt - first.endedAt} ms`);
});

test('the default gaps are the documented per-second limits, 1000 / limit rounded up plus 10 %', () => {
  assert.deepEqual(TOSS_GAPS_MS, {
    AUTH: 220, ACCOUNT: 1100, ASSET: 220, STOCK: 220, STOCK_ALL: 1100, MARKET_DATA: 74, MARKET_DATA_CHART: 55,
    MARKET_INDICATOR: 110, MARKET_INDICATOR_CHART: 220, ORDER: 110, ORDER_HISTORY: 220, ORDER_INFO: 368,
  });
});

test('dropUser forgets the token and the accounts', async () => {
  const { fake, client } = setup();
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  client.dropUser('u1');
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  assert.equal(fake.tokenCalls().length, 2);
  assert.equal(fake.to('/api/v1/accounts').length, 2);
  assert.deepEqual(fake.to('/api/v1/holdings').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
});

test('a different client id for the same user does not reuse the cached token and accounts', async () => {
  const { fake, client } = setup();
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  await client.call('u1', CREDS_B, 'ASSET', HOLDINGS);
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  assert.equal(fake.tokenCalls().length, 3);
  assert.equal(fake.to('/api/v1/accounts').length, 3);
  assert.deepEqual(fake.tokenCalls().map((t) => new URLSearchParams(t.body).get('client_id')), [CREDS.clientId, CREDS_B.clientId, CREDS.clientId]);
});

const WRONG_SECRET: TossCreds = { ...CREDS, clientSecret: 'made-up-wrong-secret' };
const INVALID_CLIENT = { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed.' } };
const secretsSent = (fake: FakeToss) => fake.tokenCalls().map((t) => new URLSearchParams(t.body).get('client_secret'));

test('a wrong secret with the right client id does not reuse the cached token', async () => {
  const { fake, client } = setup();
  await client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  fake.reply('POST /oauth2/token', INVALID_CLIENT);
  const e = await caught(client.call('u1', WRONG_SECRET, 'MARKET_DATA', PRICES));
  assert.deepEqual([e.refused, e.status, e.code], [true, 401, 'invalid_client']);
  assert.deepEqual(secretsSent(fake), [CREDS.clientSecret, WRONG_SECRET.clientSecret], 'the token endpoint was asked with the wrong secret');
  assert.equal(fake.to('/api/v1/prices').length, 1, 'nothing was sent with the wrong secret');
  await client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  assert.equal(fake.tokenCalls().length, 2, 'the good entry still serves the right secret');
  assert.deepEqual(fake.to('/api/v1/prices').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-1']);
});

test('a wrong secret does not join an in-flight token issue for the right secret', async () => {
  const { fake, client } = setup();
  fake.reply('POST /oauth2/token', { delayMs: 40, body: { access_token: 'tok-right', token_type: 'Bearer', expires_in: 86_400 } }, INVALID_CLIENT);
  const right = client.token('u1', CREDS);
  const wrong = caught(client.token('u1', WRONG_SECRET));
  assert.equal(await right, 'tok-right');
  assert.equal((await wrong).code, 'invalid_client');
  assert.deepEqual(secretsSent(fake), [CREDS.clientSecret, WRONG_SECRET.clientSecret]);
  assert.equal(await client.token('u1', CREDS), 'tok-right', 'the right token is kept');
  assert.equal(fake.tokenCalls().length, 2);
});

test('a wrong secret does not reuse the cached account list, and the good list stays', async () => {
  const { fake, client } = setup();
  assert.equal(await client.accountSeq('u1', CREDS), '1');
  fake.reply('POST /oauth2/token', INVALID_CLIENT);
  const e = await caught(client.accountSeq('u1', WRONG_SECRET));
  assert.equal(e.code, 'invalid_client');
  assert.equal(fake.to('/api/v1/accounts').length, 1);
  assert.equal(await client.accountSeq('u1', CREDS), '1');
  assert.equal(fake.to('/api/v1/accounts').length, 1, 'the good list is still cached');
  assert.equal(fake.tokenCalls().length, 2);
});

test('a different secret that Toss accepts replaces the cached token and account list', async () => {
  const { fake, client } = setup();
  const rotated: TossCreds = { ...CREDS, clientSecret: 'made-up-rotated-secret' };
  await client.call('u1', CREDS, 'ASSET', HOLDINGS);
  await client.call('u1', rotated, 'ASSET', HOLDINGS);
  await client.call('u1', rotated, 'ASSET', HOLDINGS);
  assert.deepEqual(secretsSent(fake), [CREDS.clientSecret, rotated.clientSecret]);
  assert.equal(fake.to('/api/v1/accounts').length, 2);
  assert.deepEqual(fake.to('/api/v1/holdings').map((s) => s.headers.authorization), ['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-2']);
});

test('no key, secret or token appears in any error message or body', async () => {
  const { fake, client } = setup({ timeoutMs: 20 });
  const cases: Array<[string, () => Promise<unknown>]> = [];
  const onPrices = (r: Reply) => () => {
    fake.reply('GET /api/v1/prices', r);
    return client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  };
  const onToken = (r: Reply) => () => {
    fake.reply('POST /oauth2/token', r);
    return client.token('u9', CREDS_B);
  };
  cases.push(['network', onPrices(new TypeError('fetch failed'))]);
  cases.push(['timeout', onPrices('hang')]);
  cases.push(['500', onPrices({ status: 500, body: tossErr('internal-error', '처리 중 문제') })]);
  cases.push(['400', onPrices({ status: 400, body: tossErr('invalid-request', '잘못된 요청', { field: 'symbols' }) })]);
  cases.push(['429', onPrices({ status: 429, headers: { 'retry-after': '1' }, body: tossErr('rate-limit-exceeded', '한도') })]);
  cases.push(['ip', onPrices({ status: 403, body: tossErr('ip-not-allowed', '허용되지 않은 IP') })]);
  cases.push(['unreadable', onPrices({ status: 200, raw: 'oops' })]);
  cases.push(['401 twice', () => {
    fake.reply('GET /api/v1/prices', { status: 401, body: tossErr('token-revoked', 'a') }, { status: 401, body: tossErr('token-revoked', 'b') });
    return client.call('u1', CREDS, 'MARKET_DATA', PRICES);
  }]);
  cases.push(['token 401', onToken({ status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed.' } })]);
  cases.push(['token 403', onToken({ status: 403, body: { error: 'access_denied', error_description: 'IP address not allowed' } })]);
  cases.push(['token 400', onToken({ status: 400, body: { error: 'invalid_request', error_description: 'OAuth 2.0 Parameter: client_secret' } })]);
  cases.push(['not in list', () => client.accountSeq('u1', { ...CREDS, accountSeq: '99' })]);
  cases.push(['several', () => {
    fake.accounts = [{ accountNo: 'a', accountSeq: 1, accountType: 'BROKERAGE' }, { accountNo: 'b', accountSeq: 2, accountType: 'BROKERAGE' }];
    client.dropUser('u1');
    return client.accountSeq('u1', CREDS);
  }]);
  for (const [name, run] of cases) {
    const e = await caught(run());
    const text = `${e.message}\n${JSON.stringify(e.body())}`;
    for (const secret of [CREDS.clientId, CREDS.clientSecret, CREDS_B.clientId, CREDS_B.clientSecret, 'tok-']) {
      assert.ok(!text.includes(secret), `${name}: ${text}`);
    }
  }
  const refusedToken = await caught(onToken({ status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed.' } })());
  assert.deepEqual(refusedToken.body(), { error: '토스 토큰 발급 실패: Client authentication failed.', brokerCode: 'invalid_client' });
  assert.equal(refusedToken.refused, true);
});

// ── 주문 요청 (order: true): 보내기 전에 멈춘 것과 보낸 뒤의 실패 ──────────────────

const ORDER_POST = { method: 'POST', path: '/api/v1/orders', body: { clientOrderId: 'c-made-up-9', symbol: '005930' }, account: true, order: true } as const;
const NOT_SENT = '토스에 주문을 보내지 않았습니다';

/** until 이 참이 될 때까지 조금씩 기다린다 (2초 한도) */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await sleep(5);
  assert.ok(check(), 'condition not reached');
}

test('an order request whose token or account step fails is "not sent": refused, nothing posted, the cause in the message', async () => {
  const cases: [string, (fake: FakeToss) => void, string][] = [
    ['token 5xx', (f) => f.reply('POST /oauth2/token', { status: 500, body: tossErr('internal-error', '처리 중 문제') }), '토큰을 받지 못함'],
    ['token timeout', (f) => f.reply('POST /oauth2/token', 'hang'), '토큰을 받지 못함'],
    ['token refused', (f) => f.reply('POST /oauth2/token', INVALID_CLIENT), '토큰을 받지 못함'],
    ['account list 5xx', (f) => f.reply('GET /api/v1/accounts', { status: 503, body: tossErr('internal-error', '처리 중 문제') }), '주문할 계좌를 정하지 못함'],
    ['several accounts', (f) => {
      f.accounts = [{ accountNo: 'a', accountSeq: 1, accountType: 'BROKERAGE' }, { accountNo: 'b', accountSeq: 2, accountType: 'BROKERAGE' }];
    }, '주문할 계좌를 정하지 못함'],
  ];
  for (const [name, arrange, why] of cases) {
    const { fake, client } = setup({ timeoutMs: 20 });
    arrange(fake);
    const e = await caught(client.call('u1', CREDS, 'ORDER', ORDER_POST));
    assert.deepEqual([e.refused, e.answered, e.status, e.code], [true, false, null, null], name);
    assert.ok(e.message.startsWith(`${NOT_SENT} (${why}). 접수된 주문은 없습니다.`), `${name}: ${e.message}`);
    assert.equal(fake.to('/api/v1/orders').length, 0, name);
    for (const secret of [CREDS.clientId, CREDS.clientSecret, 'tok-', '111-11']) assert.ok(!e.message.includes(secret), `${name}: ${e.message}`);
  }
  // 이유가 무엇인지 알린다: 계좌를 정할 수 없으면 통합 키를 다시 만들라는 말
  const { fake, client } = setup();
  fake.accounts = [];
  const e = await caught(client.call('u1', CREDS, 'ORDER', ORDER_POST));
  assert.ok(e.message.includes('통합 키를 다시 만들'), e.message);
});

test('a cancel or modify request that stops before it is written says the request was not sent and the original order is unchanged', async () => {
  for (const [kind, word] of [['cancel', '취소'], ['modify', '정정']] as const) {
    const { fake, client } = setup();
    fake.reply('POST /oauth2/token', { status: 500, body: tossErr('internal-error', '처리 중 문제') });
    const e = await caught(client.call('u1', CREDS, 'ORDER', { ...ORDER_POST, path: '/api/v1/orders/ord-1/cancel', body: {}, order: kind }));
    assert.deepEqual([e.refused, e.answered], [true, false], kind);
    assert.ok(e.message.startsWith(`토스에 ${word} 요청을 보내지 않았습니다 (토큰을 받지 못함). 원래 주문은 ${word}되지 않고 그대로입니다.`), e.message);
    assert.ok(!e.message.includes('접수된 주문은 없습니다'), e.message);
    assert.equal(fake.sent.filter((s) => s.path.startsWith('/api/v1/orders')).length, 0, kind);
  }
});

test('the same failures on a request that is not an order keep their own error', async () => {
  const { fake, client } = setup();
  fake.reply('POST /oauth2/token', { status: 500, body: tossErr('internal-error', '처리 중 문제') });
  const e = await caught(client.call('u1', CREDS, 'ORDER', { ...ORDER_POST, order: undefined }));
  assert.deepEqual([e.refused, e.status], [false, 500]);
  assert.ok(!e.message.includes(NOT_SENT), e.message);
});

test('an order request still queued behind the user\'s earlier order call when the wait cap passes is "not sent", and the queue keeps working', async () => {
  const { fake, client } = setup({ orderWaitMs: 30 });
  await client.accountSeq('u1', CREDS);
  fake.reply('POST /api/v1/orders', { delayMs: 150, body: { result: { orderId: 'ord-1' } } }, { body: { result: { orderId: 'ord-3' } } });
  const first = client.call('u1', CREDS, 'ORDER', ORDER_POST);
  await until(() => fake.to('/api/v1/orders').length === 1);
  const e = await caught(client.call('u1', CREDS, 'ORDER', { ...ORDER_POST, body: { clientOrderId: 'c-made-up-10' } }));
  assert.deepEqual([e.refused, e.answered], [true, false]);
  assert.ok(e.message.startsWith(`${NOT_SENT} (앞선 주문 요청이 밀려 제때 보내지 못함). 접수된 주문은 없습니다.`), e.message);
  assert.deepEqual(await first, { orderId: 'ord-1' });
  await sleep(20);
  assert.equal(fake.to('/api/v1/orders').length, 1, 'the request that gave up is never sent, even after the queue frees');
  // 그다음 주문은 그대로 나간다
  assert.deepEqual(await client.call('u1', CREDS, 'ORDER', { ...ORDER_POST, body: { clientOrderId: 'c-made-up-11' } }), { orderId: 'ord-3' });
  assert.deepEqual(fake.to('/api/v1/orders').map((s) => JSON.parse(s.body).clientOrderId), ['c-made-up-9', 'c-made-up-11']);
});

test('the wait cap cannot fire once the order request is written: a slow answer is the answer, a hang is "did not answer"', async () => {
  const { fake, client } = setup({ orderWaitMs: 10, timeoutMs: 80 });
  fake.reply('POST /api/v1/orders', { delayMs: 50, body: { result: { orderId: 'ord-slow' } } }, 'hang');
  assert.deepEqual(await client.call('u1', CREDS, 'ORDER', ORDER_POST), { orderId: 'ord-slow' });
  const e = await caught(client.call('u1', CREDS, 'ORDER', ORDER_POST));
  assert.deepEqual([e.refused, e.answered], [false, false]);
  assert.ok(!e.message.includes(NOT_SENT), e.message);
  assert.equal(fake.to('/api/v1/orders').length, 2);
});

test('after a token-retry 401 on an order, a failed reissue or a capped repeat is not "not sent" (a request already left)', async () => {
  const revoked = { status: 401, body: tossErr('token-revoked', '다른 토큰') };
  const reissueFails = setup();
  reissueFails.fake.reply('POST /oauth2/token', { body: { access_token: 'tok-1', token_type: 'Bearer', expires_in: 86_400 } }, { status: 500, body: tossErr('internal-error', '처리 중 문제') });
  reissueFails.fake.reply('POST /api/v1/orders', revoked);
  const e1 = await caught(reissueFails.client.call('u1', CREDS, 'ORDER', ORDER_POST));
  assert.deepEqual([e1.refused, e1.status], [false, 500]);
  assert.ok(!e1.message.includes(NOT_SENT), e1.message);
  assert.equal(reissueFails.fake.to('/api/v1/orders').length, 1);

  // 첫 요청(401)이 오가는 사이 같은 사용자의 다른 주문 호출이 줄을 서서, 다시 보내기는 그 뒤에서 한도를 넘긴다
  const capped = setup({ orderWaitMs: 150 });
  await capped.client.accountSeq('u1', CREDS);
  capped.fake.reply('POST /api/v1/orders', { ...revoked, delayMs: 40 }, { delayMs: 400, body: { result: { orderId: 'ord-other' } } });
  const first = capped.client.call('u1', CREDS, 'ORDER', ORDER_POST);
  await until(() => capped.fake.to('/api/v1/orders').length === 1);
  const other = capped.client.call('u1', CREDS, 'ORDER', { ...ORDER_POST, body: { clientOrderId: 'c-made-up-12' } });
  const e2 = await caught(first);
  assert.deepEqual([e2.refused, e2.answered], [false, false]);
  assert.ok(!e2.message.includes(NOT_SENT), e2.message);
  assert.deepEqual(await other, { orderId: 'ord-other' });
  assert.deepEqual(capped.fake.to('/api/v1/orders').map((s) => JSON.parse(s.body).clientOrderId), ['c-made-up-9', 'c-made-up-12'], 'the repeat never went out');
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

test('a redirect answer is not followed: the client id and secret go to no other address', async () => {
  const { seen, rest, close } = await redirecting();
  try {
    const e = await caught(new TossClient({ rest }).token('u1', CREDS));
    assert.deepEqual([e.answered, e.refused], [false, false]);
    assert.deepEqual(seen, []);
  } finally {
    close();
  }
});

test('keys and the token that Toss repeats in an answer are hidden, and the token itself still works', async () => {
  const { fake, client } = setup();
  const token = 'long-made-up-access-token-1';
  fake.reply('POST /oauth2/token', { body: { access_token: token, token_type: 'Bearer', expires_in: 86_400 } });
  fake.reply('GET /api/v1/prices', { status: 400, body: tossErr('bad', `${CREDS.clientId} ${CREDS.clientSecret} ${token}`) });
  assert.equal((await caught(client.call('u1', CREDS, 'MARKET_DATA', PRICES))).message, '토스 오류: *** *** ***');
  assert.equal(fake.to('/api/v1/prices')[0].headers.authorization, `Bearer ${token}`);

  fake.reply('POST /oauth2/token', { status: 401, body: { error: 'invalid_client', error_description: `${CREDS_B.clientId} ${CREDS_B.clientSecret}` } });
  assert.equal((await caught(client.token('u2', CREDS_B))).message, '토스 토큰 발급 실패: *** ***');
});
