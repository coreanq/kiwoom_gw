import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIpKey, sameOrigin, DailyCounter, turnstileVerifier, makeHasMailDomain, PUBLIC_BODY_LIMIT } from '../src/public-guard.ts';

const h = (o: Record<string, string>) => new Headers(o);

test('uses cf-connecting-ip only', () => {
  assert.equal(clientIpKey(h({ 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.equal(clientIpKey(h({ 'cf-connecting-ip': ' 203.0.113.7 ' })), '203.0.113.7');
  assert.equal(clientIpKey(h({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9' })), null);
  assert.equal(clientIpKey(h({ 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.equal(clientIpKey(h({})), null);
  assert.equal(clientIpKey(h({ 'cf-connecting-ip': '' })), null);
  assert.equal(clientIpKey(h({ 'cf-connecting-ip': 'not an ip' })), null);
});

test('IPv6 addresses in one /64 share a key', () => {
  const k = (ip: string) => clientIpKey(h({ 'cf-connecting-ip': ip }));
  assert.equal(k('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(k('2001:db8:1:2:1::1'), k('2001:db8:1:2:ffff:ffff:ffff:ffff'));
  assert.notEqual(k('2001:db8:1:3::1'), k('2001:db8:1:2::1'));
  // 압축 표기도 같은 /64
  assert.equal(k('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(k('2001:DB8:0:0:5::1'), '2001:db8:0:0::/64');
  assert.equal(k('::1'), '0:0:0:0::/64');
});

test('same-origin check', () => {
  const origin = 'https://kiwoom-gw.example.com';
  assert.equal(sameOrigin(h({ 'sec-fetch-site': 'same-origin' }), origin), true);
  assert.equal(sameOrigin(h({ origin }), origin), true);
  assert.equal(sameOrigin(h({ 'sec-fetch-site': 'cross-site' }), origin), false);
  assert.equal(sameOrigin(h({ 'sec-fetch-site': 'cross-site', origin }), origin), true);
  assert.equal(sameOrigin(h({ origin: 'https://evil.example.org' }), origin), false);
  assert.equal(sameOrigin(h({ origin: 'null' }), origin), false);
  assert.equal(sameOrigin(h({}), origin), false);
});

test('DailyCounter limits per key and resets the next KST day', () => {
  let now = Date.UTC(2026, 11, 11, 3, 0, 0); // KST 12:00
  const c = new DailyCounter(() => now);
  assert.equal(c.hit('a', 3), true);
  assert.equal(c.hit('a', 3), true);
  assert.equal(c.hit('a', 3), true);
  assert.equal(c.hit('a', 3), false);
  assert.equal(c.hit('a', 3), false);
  assert.equal(c.hit('b', 3), true); // 다른 키는 따로
  now = Date.UTC(2026, 11, 11, 14, 59, 59); // KST 23:59:59 같은 날
  assert.equal(c.hit('a', 3), false);
  now = Date.UTC(2026, 11, 11, 15, 0, 0); // KST 다음 날 00:00
  assert.equal(c.hit('a', 3), true);
});

test('DailyCounter prunes old days', () => {
  let now = Date.UTC(2026, 11, 11, 3, 0, 0);
  const c = new DailyCounter(() => now);
  for (let i = 0; i < 100; i++) c.hit(`k${i}`, 1);
  assert.equal(c.size(), 100);
  now += 24 * 3600_000;
  c.hit('fresh', 1);
  assert.equal(c.size(), 1);
});

test('turnstile request shape', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const reply = (body: unknown, status = 200) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  const ok = await turnstileVerifier('secret-fake', reply({ success: true }))('tok-1', '203.0.113.7');
  assert.equal(ok, true);
  assert.equal(calls[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(calls[0].init.method, 'POST');
  const form = new URLSearchParams(String(calls[0].init.body));
  assert.equal(form.get('secret'), 'secret-fake');
  assert.equal(form.get('response'), 'tok-1');
  assert.equal(form.get('remoteip'), '203.0.113.7');
  assert.equal(await turnstileVerifier('s', reply({ success: false, 'error-codes': ['invalid-input-response'] }))('t', 'ip'), false);
  assert.equal(await turnstileVerifier('s', reply({ success: true }, 500))('t', 'ip'), false);
  assert.equal(await turnstileVerifier('s', reply({}))('t', 'ip'), false);
  assert.equal(await turnstileVerifier('s', (async () => { throw new Error('down'); }) as typeof fetch)('t', 'ip'), false);
  // 빈 토큰은 요청도 보내지 않는다
  const n = calls.length;
  assert.equal(await turnstileVerifier('s', reply({ success: true }))('', 'ip'), false);
  assert.equal(calls.length, n);
});

test('hasMailDomain false on NXDOMAIN', async () => {
  const nx = () => Object.assign(new Error('queryMx ENOTFOUND'), { code: 'ENOTFOUND' });
  const dns = (o: { mx?: () => Promise<{ exchange: string }[]>; a?: () => Promise<string[]>; aaaa?: () => Promise<string[]> }) =>
    makeHasMailDomain({
      resolveMx: o.mx ?? (async () => { throw nx(); }),
      resolve4: o.a ?? (async () => { throw nx(); }),
      resolve6: o.aaaa ?? (async () => { throw nx(); }),
    });
  assert.equal(await dns({})('nope.example.invalid'), false);
  assert.equal(await dns({ mx: async () => [{ exchange: 'mx.example.com' }] })('example.com'), true);
  // MX 가 없으면 A, 그다음 AAAA
  assert.equal(await dns({ mx: async () => [], a: async () => ['192.0.2.1'] })('example.com'), true);
  assert.equal(await dns({ aaaa: async () => ['2001:db8::1'] })('example.com'), true);
  assert.equal(await dns({ mx: async () => [], a: async () => [], aaaa: async () => [] })('example.com'), false);
  // Null MX (RFC 7505) 는 메일을 받지 않는다
  assert.equal(await dns({ mx: async () => [{ exchange: '' }], a: async () => ['192.0.2.1'] })('example.com'), false);
  assert.equal(await dns({ mx: async () => [{ exchange: '.' }], a: async () => ['192.0.2.1'] })('example.com'), false);
});

test('body limit is 8 KB', () => {
  assert.equal(PUBLIC_BODY_LIMIT, 8192);
});
