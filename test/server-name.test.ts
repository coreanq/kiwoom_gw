/**
 * 사용자의 증권사를 모르는 화면(/recover, /privacy, /admin 제목)에서 서버를 부르는 이름.
 * 증권사가 둘 이상 등록되어 있으면 "중계 서버", 키움만 있으면 예전 그대로 "키움 중계 서버" (가이드와 같은 규칙).
 * 키움만 있는 서버의 화면은 이름 말고는 두 증권사 서버의 화면과 글자 하나 다르지 않다. 증권사는 부르지 않는다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { OrderLog } from '../src/audit.ts';
import { Mailer } from '../src/mailer.ts';
import { Store } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TossClient } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import type { Brokers } from '../src/brokers/types.ts';
import { adminPage } from '../src/pages.ts';
import { ENDPOINTS } from './helpers.ts';

/** KST 로 2026-12-15 12:00:00 */
const T0 = Date.UTC(2026, 11, 15, 3, 0, 0);
const noNetwork = async (): Promise<Response> => assert.fail('no broker call');

/** /recover 가 열리도록 메일과 Turnstile 을 갖춘 서버. only: 'kiwoom' 이면 토스가 이 서버에 없다 */
function pages(only?: 'kiwoom') {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-server-name-'));
  const now = () => T0;
  const store = new Store(join(dir, 'users.json'), now);
  const kiwoom = kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, noNetwork), now });
  const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: noNetwork, now }), now });
  const brokers: Brokers = only === 'kiwoom' ? { kiwoom } : { kiwoom, toss };
  const app = createApp({
    store, brokers, orderLog: new OrderLog(join(dir, 'orders.jsonl')),
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: 'https://gw.test', serverIp: '203.0.113.10' },
    now,
    mailer: new Mailer({ file: join(dir, 'mail.json'), send: async () => ({ ok: true, status: 200 }), now, budget: { confirm: 50, recover: 20, admin: 30, monthly: 2700 } }),
    verifyTurnstile: async () => true,
    turnstileSiteKey: 'site-key-test',
    hasMailDomain: async () => true,
    operatorContact: 'help@example.com',
  });
  const get = async (path: string) => {
    const r = await app.request(path, { headers: { 'cf-access-jwt-assertion': 'good' } });
    assert.equal(r.status, 200, path);
    return r.text();
  };
  return { get };
}

const title = (html: string) => html.match(/<title>([^<]*)<\/title>/)?.[1];

test('with Kiwoom and Toss registered, /recover, /privacy and /admin call the server "중계 서버", never "키움 중계 서버"', async () => {
  const { get } = pages();
  const recover = await get('/recover');
  const privacy = await get('/privacy');
  const admin = await get('/admin');
  assert.equal(title(recover), '중계 서버 링크 다시 받기');
  assert.equal(title(privacy), '중계 서버 개인정보 안내');
  assert.ok(privacy.includes('<p class="lead">중계 서버가 사용 신청과 운영에 쓰는 개인정보입니다.</p>'));
  assert.equal(title(admin), '중계 서버 관리');
  assert.ok(admin.includes('<h1>중계 서버 관리</h1>'));
  for (const [path, html] of [['/recover', recover], ['/privacy', privacy], ['/admin', admin]]) assert.ok(!html.includes('키움 중계 서버'), path);
});

test('with only Kiwoom registered, /recover, /privacy and the /admin title are today\'s: only the name differs from the two-broker pages', async () => {
  const kiwoom = pages('kiwoom');
  const both = pages();
  const recover = await kiwoom.get('/recover');
  const privacy = await kiwoom.get('/privacy');
  const admin = await kiwoom.get('/admin');
  assert.equal(title(recover), '키움 중계 서버 링크 다시 받기');
  assert.equal(title(privacy), '키움 중계 서버 개인정보 안내');
  assert.ok(privacy.includes('<p class="lead">키움 중계 서버가 사용 신청과 운영에 쓰는 개인정보입니다.</p>'));
  assert.equal(title(admin), '키움 중계 서버 관리');
  assert.ok(admin.includes('<h1>키움 중계 서버 관리</h1>'));
  // 이름 말고는 같은 화면 (/admin 은 증권사 칸·만들기 폼이 증권사마다 달라 제목만 본다)
  assert.equal((await both.get('/recover')).replace('<title>중계 서버 ', '<title>키움 중계 서버 '), recover);
  assert.equal(
    (await both.get('/privacy')).replace('<title>중계 서버 ', '<title>키움 중계 서버 ').replace('<p class="lead">중계 서버가 ', '<p class="lead">키움 중계 서버가 '),
    privacy,
  );
});

test('the admin page without a broker list keeps today\'s title', () => {
  const html = adminPage('boss@example.com', [], []);
  assert.equal(title(html), '키움 중계 서버 관리');
  assert.ok(html.includes('<h1>키움 중계 서버 관리</h1>'));
});
