import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import { serverBrokers } from '../src/server-brokers.ts';
import type { User } from '../src/store.ts';

const REQUIRED = { PUBLIC_ORIGIN: 'https://kiwoom-gw.example.com', SERVER_IP: '203.0.113.10' };

test('defaults: localhost only, official Kiwoom hosts', () => {
  const c = loadConfig(REQUIRED);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8787);
  assert.equal(c.endpoints.real.rest, 'https://api.kiwoom.com');
  assert.equal(c.endpoints.real.ws, 'wss://api.kiwoom.com:10000');
  assert.equal(c.endpoints.mock.rest, 'https://mockapi.kiwoom.com');
  assert.equal(c.endpoints.mock.ws, 'wss://mockapi.kiwoom.com:10000');
});

test('admin emails are split and trimmed', () => {
  const c = loadConfig({ ...REQUIRED, ACCESS_TEAM_DOMAIN: 't.cloudflareaccess.com', ACCESS_AUD: 'a', ADMIN_EMAILS: ' a@x.com , b@y.com ,' });
  assert.deepEqual(c.access, { teamDomain: 't.cloudflareaccess.com', aud: 'a', adminEmails: ['a@x.com', 'b@y.com'] });
});

test('missing public origin or server IP refuses to start', () => {
  assert.throws(() => loadConfig({ SERVER_IP: '1.2.3.4' }), /PUBLIC_ORIGIN/);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://x' }), /SERVER_IP/);
});

test('mail: not configured unless all three EMAIL_* are set; budget defaults', () => {
  const c = loadConfig(REQUIRED);
  assert.equal(c.email, null);
  assert.equal(c.operatorContact, null);
  assert.deepEqual(c.mailBudget, { confirm: 50, recover: 20, admin: 30, monthly: 2700 });
  const part = { EMAIL_ACCOUNT_ID: 'acc', EMAIL_API_TOKEN: 'tok', EMAIL_FROM: 'no-reply@example.com' };
  for (const missing of Object.keys(part)) {
    const env: Record<string, string> = { ...part };
    delete env[missing];
    assert.equal(loadConfig({ ...REQUIRED, ...env }).email, null, missing);
  }
  assert.equal(loadConfig({ ...REQUIRED, ...part, EMAIL_FROM: '  ' }).email, null);
  assert.deepEqual(loadConfig({ ...REQUIRED, ...part }).email, { accountId: 'acc', apiToken: 'tok', from: 'no-reply@example.com' });
});

test('mail budget and operator contact come from the environment', () => {
  const c = loadConfig({ ...REQUIRED, MAIL_DAILY_CONFIRM: '5', MAIL_DAILY_RECOVER: ' 6 ', MAIL_DAILY_ADMIN: '7', MAIL_MONTHLY: '100', OPERATOR_CONTACT: ' op@example.com ' });
  assert.deepEqual(c.mailBudget, { confirm: 5, recover: 6, admin: 7, monthly: 100 });
  assert.equal(c.operatorContact, 'op@example.com');
  assert.throws(() => loadConfig({ ...REQUIRED, MAIL_MONTHLY: 'many' }), /MAIL_MONTHLY/);
  assert.throws(() => loadConfig({ ...REQUIRED, MAIL_DAILY_ADMIN: '-1' }), /MAIL_DAILY_ADMIN/);
});

test('turnstile is null unless both keys are set', () => {
  assert.equal(loadConfig(REQUIRED).turnstile, null);
  assert.equal(loadConfig({ ...REQUIRED, TURNSTILE_SITE_KEY: 's' }).turnstile, null);
  assert.equal(loadConfig({ ...REQUIRED, TURNSTILE_SECRET_KEY: 'k' }).turnstile, null);
  assert.equal(loadConfig({ ...REQUIRED, TURNSTILE_SITE_KEY: ' ', TURNSTILE_SECRET_KEY: 'k' }).turnstile, null);
  assert.deepEqual(loadConfig({ ...REQUIRED, TURNSTILE_SITE_KEY: ' site ', TURNSTILE_SECRET_KEY: 'k' }).turnstile, { siteKey: 'site', secretKey: 'k' });
});

test('there is no setting for a server-held Kiwoom key', () => {
  const c = loadConfig({ ...REQUIRED, KIWOOM_APP_KEY: 'x', KIWOOM_SECRET_KEY: 'y' });
  assert.ok(!JSON.stringify(c).includes('"x"'));
  assert.ok(!JSON.stringify(c).includes('"y"'));
});

test('a Kiwoom address without encryption refuses to start: app keys, secrets and tokens must not travel in clear text', () => {
  for (const [name, plain, secure] of [
    ['KIWOOM_REAL_REST', 'http://k.example.com', 'https://k.example.com'], ['KIWOOM_MOCK_REST', 'http://k.example.com', 'https://k.example.com'],
    ['KIWOOM_REAL_WS', 'ws://k.example.com', 'wss://k.example.com'], ['KIWOOM_MOCK_WS', 'ws://k.example.com', 'wss://k.example.com'],
  ]) {
    assert.throws(() => loadConfig({ ...REQUIRED, [name]: plain }), new RegExp(`^Error: 환경 변수 ${name} 는 ${secure.split('//')[0]}// 로 시작하는 주소여야 합니다`), name);
    assert.ok(JSON.stringify(loadConfig({ ...REQUIRED, [name]: secure }).endpoints).includes(secure), name);
  }
});

// ── 토스증권: 기본으로 켜짐. TOSS_ENABLED 는 비우거나 1(켬), 0(끔)만. 그 밖의 값은 시작하지 않는다 ──

test('Toss is on by default and talks to the official Toss host', () => {
  assert.deepEqual(loadConfig(REQUIRED).toss, { enabled: true, rest: 'https://openapi.tossinvest.com' });
});

test('TOSS_REST is trimmed and loses trailing slashes, like PUBLIC_ORIGIN', () => {
  assert.equal(loadConfig({ ...REQUIRED, TOSS_REST: ' https://toss.example.com/// ' }).toss.rest, 'https://toss.example.com');
  assert.equal(loadConfig({ ...REQUIRED, TOSS_REST: '  ' }).toss.rest, 'https://openapi.tossinvest.com');
});

test('TOSS_REST that is not an https:// address refuses to start: client ids, secrets and tokens must not travel in clear text', () => {
  for (const v of ['http://openapi.tossinvest.com', ' http://toss.example.com/ ', 'openapi.tossinvest.com', 'ftp://toss.example.com', 'HTTP://toss.example.com', 'https:/toss.example.com']) {
    assert.throws(() => loadConfig({ ...REQUIRED, TOSS_REST: v }), /^Error: 환경 변수 TOSS_REST 는 https:\/\/ 로 시작하는 주소여야 합니다/, v);
  }
  assert.equal(loadConfig({ ...REQUIRED, TOSS_REST: 'https://toss.example.com' }).toss.rest, 'https://toss.example.com', 'an https value is taken');
  assert.equal(loadConfig(REQUIRED).toss.rest, 'https://openapi.tossinvest.com', 'the default is unchanged');
});

test('TOSS_ENABLED: unset, empty or 1 turns Toss on; 0 turns it off', () => {
  for (const v of [undefined, '', '  ', '1', ' 1 ']) assert.equal(loadConfig({ ...REQUIRED, TOSS_ENABLED: v }).toss.enabled, true, JSON.stringify(v));
  for (const v of ['0', ' 0 ']) assert.equal(loadConfig({ ...REQUIRED, TOSS_ENABLED: v }).toss.enabled, false, JSON.stringify(v));
});

test('any other TOSS_ENABLED value refuses to start: a typo must not leave a real-money broker on or off by accident', () => {
  for (const v of ['false', 'off', 'no', 'true', 'yes', 'on', '2', '00', '01', '1 0']) {
    assert.throws(() => loadConfig({ ...REQUIRED, TOSS_ENABLED: v }), /^Error: 환경 변수 TOSS_ENABLED 는 0 또는 1 이어야 합니다/, v);
  }
});

test('there is no setting for a server-held Toss key', () => {
  const c = loadConfig({ ...REQUIRED, TOSS_CLIENT_ID: 'made-up-id', TOSS_CLIENT_SECRET: 'made-up-secret' });
  assert.ok(!JSON.stringify(c).includes('made-up-id'));
  assert.ok(!JSON.stringify(c).includes('made-up-secret'));
});

// ── src/server.ts 가 등록하는 증권사 (serverBrokers) ──

test('the server registers Kiwoom and Toss by default, Kiwoom first', () => {
  const brokers = serverBrokers(loadConfig(REQUIRED));
  assert.deepEqual(Object.keys(brokers), ['kiwoom', 'toss']);
  assert.equal(brokers.kiwoom?.name, '키움증권');
  assert.equal(brokers.toss?.name, '토스증권');
});

test('TOSS_ENABLED=0 leaves Toss out of the server: no toss key at all', () => {
  const brokers = serverBrokers(loadConfig({ ...REQUIRED, TOSS_ENABLED: '0' }));
  assert.deepEqual(Object.keys(brokers), ['kiwoom']);
  assert.ok(!('toss' in brokers));
});

test('the registered Toss broker issues its token at TOSS_REST', async () => {
  const urls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response(JSON.stringify({ access_token: 'made-up-token', token_type: 'Bearer', expires_in: 86400 }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const brokers = serverBrokers(loadConfig({ ...REQUIRED, TOSS_REST: 'https://toss.example.com/' }), fakeFetch);
  const toss = brokers.toss!;
  const parts = [Buffer.from('made-up-client', 'utf8').toString('base64url'), Buffer.from('made-up-secret', 'utf8').toString('base64url')];
  await toss.prove({ id: 'u1' } as User, toss.parseCreds(parts));
  assert.deepEqual(urls, ['https://toss.example.com/oauth2/token']);
});

test('PUBLIC_ORIGIN without encryption refuses to start: agents send the combined key to that address', () => {
  for (const v of ['http://gw.example.com', 'gw.example.com']) {
    assert.throws(() => loadConfig({ ...REQUIRED, PUBLIC_ORIGIN: v }), /^Error: 환경 변수 PUBLIC_ORIGIN 은 https:\/\/ 로 시작하는 주소여야 합니다/, v);
  }
  assert.equal(loadConfig({ ...REQUIRED, PUBLIC_ORIGIN: ' https://gw.example.com/ ' }).publicOrigin, 'https://gw.example.com');
});
