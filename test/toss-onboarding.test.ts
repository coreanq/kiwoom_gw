/**
 * 증권사별 온보딩 (Task 5): 토스 고지와 동의, 토스 키 입력 링크(계좌 고르기 포함), 사용자를 찾은 뒤의 증권사 문구,
 * 사용자를 찾기 전의 중립 문구, 인증 뒤 다시 읽은 사용자의 증권사·모드 재확인.
 * 토스는 가짜 fetch 로만 답한다. 키는 지어낸 값이다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, PERMISSIONS, type Mode, type User } from '../src/store.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { BROKER_UNAVAILABLE_MESSAGE } from '../src/auth.ts';
import { BUY_BLOCKED_MESSAGE, CONSENT_REQUIRED_MESSAGE, NOTICE_TEXT } from '../src/consent.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { KiwoomError } from '../src/brokers/kiwoom/errors.ts';
import { kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TOSS_GAPS_MS, TossClient, type TossGroup } from '../src/brokers/toss/client.ts';
import { TossError } from '../src/brokers/toss/errors.ts';
import { TOSS_KEY_FORMAT_MESSAGE, tossBroker } from '../src/brokers/toss/index.ts';
import { TOSS_NOTICE } from '../src/brokers/toss/notice.ts';
import type { Brokers } from '../src/brokers/types.ts';
import { adminLinkPlan, planFor } from '../src/link-mail.ts';
import { NOTICE_CHANGED_AT, NOTICE_ITEMS, NOTICE_VERSION } from '../src/notice.ts';
import { esc } from '../src/pages.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, tossConsent } from './helpers.ts';

// 토스 고지를 바꾸면 모든 토스 사용자가 다시 동의해야 한다. 소유자의 승인 없이 이 값을 고치지 않는다
const TOSS_NOTICE_ITEMS_SHA256 = '98f0ff71acc2cd03b84216ff337b1c58643be29a6db32341ab8d4038a9acefb7';

const ORIGIN = 'https://gw.test';
const SERVER_IP = '203.0.113.10';
const DAY = 86_400_000;
/** 토스 고지가 바뀐 지 하루 뒤 (유예 안) */
const T0 = TOSS_NOTICE.changedAt + DAY;
const NO_GAPS = Object.fromEntries(Object.keys(TOSS_GAPS_MS).map((g) => [g, 0])) as Record<TossGroup, number>;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
/** 점이 들어 있어도, 시크릿에 HTML 특수 문자가 들어 있어도 깨지지 않아야 한다 */
const ID = 'tsck_live_made-up.client-1';
const SECRET = 's_made-up"<&secret/value=';
const OTHER_ID = 'tsck_live_made-up-other';
const THIRD_ID = 'tsck_live_made-up-third';

const TOSS_DOWN = '토스증권이 지금 답하지 않습니다. 잠시 뒤 다시 시도하세요.';
const TOSS_REFUSED = '토스증권에서 이 키를 확인하지 못했습니다. client_id 와 client_secret 칸을 서로 바꿔 넣지 않았는지, 두 값을 빠짐없이 그대로 넣었는지, 토스증권 WTS 설정 &gt; Open API 메뉴 하단의 허용 IP 관리 에 이 서버 IP 를 넣었는지 확인하세요.';
const TOSS_TAKEN = '이 토스증권 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.';
const TOSS_NOT_PINNED = '이 계정에 등록된 토스증권 키로 확인하지 못했습니다.';
const TOSS_PIN_MISMATCH = '이 접속 토큰에 등록된 토스증권 client_id 와 다릅니다. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.';
const NOT_LISTED = '고른 계좌를 이 키로 쓸 수 없습니다. 계좌를 다시 고르세요.';
const LIST_CHANGED = '계좌 목록이 바뀌어 고른 계좌를 쓸 수 없습니다. 키를 다시 넣으세요.';
const NO_USABLE_ACCOUNT = '이 토스증권 키로 쓸 수 있는 종합매매 계좌를 찾지 못했으니 운영자에게 문의하세요.';
const GONE = '만료됐거나 이미 사용된 링크입니다';
const PICK = '쓸 계좌를 고르세요';

const ACCOUNT_1 = { accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' };
const ACCOUNT_2 = { accountNo: '222-22-222222', accountSeq: 2, accountType: 'BROKERAGE' };
/** accountSeq 20자리 (JSON 숫자로 보낸다): int64 를 넘어 통합 키에 넣을 수 없는 계좌 */
const LONG_SEQ = '12345678901234567890';
const LONG_ACCOUNT = { accountNo: '999-99-999999', accountSeq: LONG_SEQ, accountType: 'BROKERAGE' };

type Form = Record<string, string>;

/** 가짜 토스: 토큰은 tsck_live_ 로 시작하는 client_id 와 SECRET 에만 내준다. down 이면 연결이 안 된다. gate 가 있으면 토큰 발급을 붙잡는다 */
class FakeToss {
  /** accountSeq 를 문자열로 주면 그 숫자 그대로 JSON 숫자로 보낸다 (2^53 을 넘는 값) */
  accounts: unknown[] = [ACCOUNT_1];
  /** 계좌 목록이 이 상태로 답한다 (500: 오류 모양 없음, 403·408·429: 토스 오류 모양) */
  accountsStatus: 500 | 403 | 408 | 429 | null = null;
  /** 토큰 발급이 이 상태로 답한다 (500: 오류 모양 없음, 408·429: OAuth 오류 모양) */
  tokenStatus: 500 | 408 | 429 | null = null;
  down = false;
  gate: Promise<void> | null = null;
  waiting = 0;
  tokens = 0;
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (this.down) throw new TypeError('fetch failed');
    if (path === '/oauth2/token') {
      if (this.gate) {
        this.waiting += 1;
        await this.gate;
      }
      if (this.tokenStatus === 500) return Response.json({ message: '지어낸 장애' }, { status: 500 });
      if (this.tokenStatus === 429) return Response.json({ error: 'too_many_requests', error_description: '지어낸 한도' }, { status: 429 });
      if (this.tokenStatus === 408) return Response.json({ error: 'request_timeout', error_description: '지어낸 시간 초과' }, { status: 408 });
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (!body.get('client_id')?.startsWith('tsck_live_') || body.get('client_secret') !== SECRET) {
        return Response.json({ error: 'invalid_client', error_description: '지어낸 거절' }, { status: 401 });
      }
      this.tokens += 1;
      return Response.json({ access_token: `tok-made-up-${this.tokens}`, token_type: 'Bearer', expires_in: 86_400 });
    }
    if (path === '/api/v1/accounts') {
      if (this.accountsStatus === 500) return Response.json({ message: '지어낸 장애' }, { status: 500 });
      if (this.accountsStatus === 403) return Response.json({ error: { requestId: 'r', code: 'forbidden', message: '지어낸 거절' } }, { status: 403 });
      if (this.accountsStatus === 429) return Response.json({ error: { requestId: 'r', code: 'too-many-requests', message: '지어낸 한도' } }, { status: 429 });
      if (this.accountsStatus === 408) return Response.json({ error: { requestId: 'r', code: 'request-timeout', message: '지어낸 시간 초과' } }, { status: 408 });
      const text = JSON.stringify({ result: this.accounts }).replace(/"accountSeq":"(\d+)"/g, '"accountSeq":$1');
      return new Response(text, { headers: { 'content-type': 'application/json' } });
    }
    return Response.json({ error: { requestId: 'r', code: 'not-found', message: '없음' } }, { status: 404 });
  };
}

function setup(o: { only?: 'kiwoom' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-toss-onboarding-'));
  const file = join(dir, 'users.json');
  const orders = join(dir, 'orders.jsonl');
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new Store(file, now);
  const toss = new FakeToss();
  const kiwoom = kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, new FakeKiwoom().fetch), now, fillCheckWaitsMs: [0] });
  const tossB = tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: toss.fetch, gapsMs: NO_GAPS, now }), now });
  const brokers: Brokers = o.only === 'kiwoom' ? { kiwoom } : { kiwoom, toss: tossB };
  const app = createApp({
    store, brokers, orderLog: new OrderLog(orders),
    admin: { verify: async () => null }, site: { publicOrigin: ORIGIN, serverIp: SERVER_IP }, now, operatorContact: 'help@example.com',
  });
  const post = (path: string, form: Form = {}) => app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, 'cf-connecting-ip': '198.51.100.7' },
    body: new URLSearchParams(form),
  });
  const call = (authorization: string, path = '/api/me', body?: unknown) => app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const user = (broker: 'toss' | 'kiwoom', u: { mode?: Mode; consent?: User['consent']; token?: boolean; keyPin?: string } = {}) => {
    const made = store.createUser({ name: broker === 'toss' ? '토스사용자' : '키움사용자', mode: u.mode ?? 'real', permissions: ['info', 'balance', 'buy', 'sell'], broker });
    store.updateUser(made.id, { consent: u.consent === undefined ? (broker === 'toss' ? tossConsent() : currentConsent()) : u.consent });
    if (u.keyPin) store.updateUser(made.id, { keyPin: u.keyPin });
    const token = u.token ? store.issueToken(made.id) : null;
    return { user: store.getUser(made.id)!, token };
  };
  const link = (kind: 'invite' | 'reissue' | 'consent', u: User) => store.createLink(kind, { userId: u.id }, DAY);
  const unused = (raw: string) => store.peekLink(raw) !== undefined && store.peekLink(raw) !== null;
  const secretsOnDisk = () => [file, orders].map((f) => (existsSync(f) ? readFileSync(f, 'utf8') : '')).join('\n');
  return { store, toss, tossB, kiwoom, brokers, app, post, call, user, link, unused, secretsOnDisk, clock, file };
}

/** 토스 고지 전부, 개인정보, 나이 체크 */
function tossConsentForm(): Form {
  const form: Form = { privacy: 'on', age: 'on' };
  for (const n of TOSS_NOTICE.items) form[`notice_${n.id}`] = 'on';
  return form;
}

const tossKeys = (clientId = ID, clientSecret = SECRET): Form => ({ ...tossConsentForm(), clientId, clientSecret });

/** 통합 키 화면의 키 값 */
function revealedKey(html: string): string {
  const m = /id="combined-key"[^>]*>([^<]+)</.exec(html);
  assert.ok(m, 'no combined key on the page');
  return m[1];
}

const tossFingerprint = (clientId: string) => tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: async () => assert.fail('no fetch'), gapsMs: NO_GAPS }) })
  .fingerprint({ clientId, clientSecret: 'x', accountSeq: null });

// ── 고지 ─────────────────────────────────────────────

test('the Toss notice is the seven approved items, pinned by SHA-256, with its own version and change time', () => {
  assert.equal(TOSS_NOTICE.version, '2026-12-14', 'the Toss notice version changed: every Toss user must consent again; the owner must approve this');
  assert.equal(TOSS_NOTICE.changedAt, Date.parse('2026-12-14T00:00:00+09:00'));
  assert.deepEqual(TOSS_NOTICE.items.map((n) => n.id), ['unaffiliated', 'terms', 'transit', 'real-only', 'single-token', 'liability', 'change']);
  const hash = createHash('sha256').update(JSON.stringify(TOSS_NOTICE.items)).digest('hex');
  assert.equal(hash, TOSS_NOTICE_ITEMS_SHA256, 'the Toss notice text changed: every Toss user must consent again; the owner must approve this');
  assert.notEqual(TOSS_NOTICE.version, NOTICE_VERSION, 'the two notices have their own versions');
});

test('broker.permissions: Toss offers every permission except condition, Kiwoom offers them all', () => {
  const s = setup();
  assert.deepEqual([...s.tossB.permissions], PERMISSIONS.filter((p) => p !== 'condition'));
  assert.deepEqual([...s.kiwoom.permissions], [...PERMISSIONS]);
});

test('a Toss user with no consent on record is refused with 403 before anything else', async () => {
  const s = setup();
  const { token } = s.user('toss', { consent: null, token: true });
  const r = await s.call(`Bearer ${token}.${b64(ID)}.${b64(SECRET)}`);
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: CONSENT_REQUIRED_MESSAGE });
});

test('a consent given for another broker\'s notice is no consent: the same 403 as never consenting, both ways', async () => {
  const s = setup();
  // 사용자마다 다른 키 (같은 키는 한 사용자에게만 묶인다)
  const tossKey = (t: string | null, id: string) => `Bearer ${t}.${b64(id)}.${b64(SECRET)}`;
  const kiwoomKey = (t: string | null, appKey: string) => `Bearer ${t}.${appKey}.SECRET-1`;
  const notice = async (r: Response) => ({ status: r.status, notice: ((await r.json()) as { notice?: string }).notice });
  const noConsent = async (r: Response, what: string) => {
    assert.equal(r.status, 403, what);
    assert.deepEqual(await r.json(), { error: CONSENT_REQUIRED_MESSAGE }, what);
  };

  // 각자 자기 고지의 지금 판: notice 없음 (키움 사용자의 broker 없는 기록은 키움 동의다)
  assert.deepEqual(await notice(await s.call(tossKey(s.user('toss', { token: true }).token, ID))), { status: 200, notice: undefined });
  assert.deepEqual(await notice(await s.call(kiwoomKey(s.user('kiwoom', { token: true }).token, 'KEY-1'))), { status: 200, notice: undefined });
  // 다른 증권사 고지에 한 동의는 동의가 아니다: 동의한 적 없는 사용자와 같은 403 (notice 도 없다)
  await noConsent(await s.call(tossKey(s.user('toss', { token: true, consent: currentConsent() }).token, OTHER_ID)), 'toss user, kiwoom consent');
  await noConsent(await s.call(kiwoomKey(s.user('kiwoom', { token: true, consent: tossConsent() }).token, 'KEY-2')), 'kiwoom user, toss consent');
  // broker 칸이 없는 기록은 키움 고지에 한 동의다: 판이 토스 고지와 같아도 토스 사용자에게는 동의가 아니다
  const noField = { version: TOSS_NOTICE.version, at: '2026-12-14T00:00:00.000Z' };
  await noConsent(await s.call(tossKey(s.user('toss', { token: true, consent: noField }).token, THIRD_ID)), 'toss user, consent without broker');
});

test('the Toss key page and its POST ask consent of a Toss user whose record has the Toss version but no Toss broker', async () => {
  const s = setup();
  const { user } = s.user('toss', { consent: { version: TOSS_NOTICE.version, at: '2026-12-14T00:00:00.000Z' } });
  const raw = s.link('invite', user);
  const page = await (await s.app.request(`/l/${raw}`)).text();
  for (const n of TOSS_NOTICE.items) assert.ok(page.includes(`name="notice_${n.id}"`), n.id);
  const r = await s.post(`/l/${raw}`, { clientId: ID, clientSecret: SECRET });
  assert.equal(r.status, 400, 'consent is asked');
  assert.ok(s.unused(raw));
  assert.equal(s.toss.tokens, 0, 'Toss is not asked before the consent');
  const ok = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(ok.status, 200);
  assert.deepEqual(s.store.getUser(user.id)!.consent, { version: TOSS_NOTICE.version, at: new Date(T0).toISOString(), broker: 'toss' });
});

test('every new consent records its broker, and the field survives a reload of the store', async () => {
  const s = setup();
  const { user } = s.user('toss', { consent: null });
  assert.equal((await s.post(`/l/${s.link('invite', user)}`, tossKeys())).status, 200);
  assert.deepEqual(s.store.getUser(user.id)!.consent, { version: TOSS_NOTICE.version, at: new Date(T0).toISOString(), broker: 'toss' });
  const other = s.user('toss', { consent: currentConsent() }).user;
  s.clock.t += 60_000;
  assert.equal((await s.post(`/l/${s.link('consent', other)}`, tossConsentForm())).status, 200);
  assert.deepEqual(s.store.getUser(other.id)!.consent, { version: TOSS_NOTICE.version, at: new Date(T0 + 60_000).toISOString(), broker: 'toss' });
  const reloaded = new Store(s.file, () => s.clock.t);
  assert.equal(reloaded.getUser(user.id)!.consent!.broker, 'toss');
  assert.equal(reloaded.getUser(other.id)!.consent!.broker, 'toss');
});

test('the 14-day grace counts from each broker\'s own notice change time', async () => {
  const s = setup();
  const old = { version: '2026-01-01', at: '2026-01-02T00:00:00.000Z' };
  const t = s.user('toss', { token: true, consent: { ...old, broker: 'toss' } }).token;
  const k = s.user('kiwoom', { token: true, consent: old }).token;
  // 본문은 틀려도 된다: 동의 확인은 핸들러 전에 한다 (막히지 않으면 본문 오류로 끝나 증권사를 부르지 않는다)
  const buy = {};
  const tossBuy = () => s.call(`Bearer ${t}.${b64(ID)}.${b64(SECRET)}`, '/api/orders/buy', buy);
  const kiwoomBuy = () => s.call(`Bearer ${k}.KEY-1.SECRET-1`, '/api/orders/buy', buy);
  // 토스 고지 +13.5일 = 키움 고지 +14.5일: 키움 사용자만 막힌다
  s.clock.t = TOSS_NOTICE.changedAt + 13.5 * DAY;
  assert.ok(s.clock.t > NOTICE_CHANGED_AT + 14 * DAY);
  const kr = await kiwoomBuy();
  assert.equal(kr.status, 403);
  assert.deepEqual(await kr.json(), { error: BUY_BLOCKED_MESSAGE, notice: NOTICE_TEXT });
  const early = (await (await tossBuy()).json()) as { error?: string; notice?: string };
  assert.notEqual(early.error, BUY_BLOCKED_MESSAGE);
  assert.equal(early.notice, NOTICE_TEXT);
  // 토스 고지 +15일: 토스 사용자도 막힌다
  s.clock.t = TOSS_NOTICE.changedAt + 15 * DAY;
  const tr = await tossBuy();
  assert.equal(tr.status, 403);
  assert.deepEqual(await tr.json(), { error: BUY_BLOCKED_MESSAGE, notice: NOTICE_TEXT });
});

// ── 토스 키 입력 링크 ─────────────────────────────────

test('the Toss key page has the Toss fields, notice and texts, and asks Toss consent of a user who only has a Kiwoom consent', async () => {
  const s = setup();
  const onFile = s.user('toss').user;
  const page = await (await s.app.request(`/l/${s.link('invite', onFile)}`)).text();
  assert.match(page, /name="clientId" id="clientId"/);
  assert.match(page, /name="clientSecret" id="clientSecret"/);
  assert.match(page, /maxlength="200"/);
  assert.ok(!page.includes('name="appKey"'));
  assert.ok(page.includes('신청할 때 동의한 책임 고지와 개인정보 안내가 그대로 적용됩니다.'), 'a current Toss consent is not asked again');
  assert.ok(page.includes(esc('토스증권 WTS 에 로그인해 설정 > Open API 에서 client_id 와 client_secret 을 발급받습니다.')));
  assert.ok(page.includes(esc('설정 > Open API 메뉴 하단의 허용 IP 관리 에 이 서버 IP 를 넣습니다.')));
  assert.ok(page.includes(`<code class="ip">${SERVER_IP}</code>`));
  assert.ok(page.includes('투자자지시 거래소가 통합(SOR)으로 설정되어 있어야 합니다.'));
  assert.ok(page.includes('토스증권에는 모의투자가 없어'));
  assert.ok(page.includes('서버에 저장하는 것: client_id 의 지문(SHA-256 해시) 하나.'));
  assert.ok(!page.includes('키움 포털'), 'no Kiwoom steps on a Toss page');

  const kiwoomConsent = s.user('toss', { consent: currentConsent() }).user;
  const asked = await (await s.app.request(`/l/${s.link('invite', kiwoomConsent)}`)).text();
  for (const n of TOSS_NOTICE.items) assert.ok(asked.includes(`name="notice_${n.id}"`) && asked.includes(esc(n.text)), n.id);
  assert.ok(!asked.includes('name="notice_mock-first"'), 'not the Kiwoom notice');
});

test('a Toss key link with one account gives a combined key of two base64url parts that works on /api/me', async () => {
  const s = setup();
  const { user } = s.user('toss', { consent: currentConsent() });
  const raw = s.link('invite', user);
  const r = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(r.status, 200);
  const html = await r.text();
  const key = revealedKey(html);
  const parts = key.split('.');
  assert.equal(parts.length, 3);
  assert.match(parts[0], /^kgw_/);
  assert.deepEqual(parts.slice(1), [b64(ID), b64(SECRET)]);
  assert.ok(html.includes('<span class="a">토스 client_id</span>.<span class="s">토스 client_secret</span> (client_id'));
  assert.ok(!html.includes('고른 계좌'));
  assert.ok(html.includes('토스 키가 들어 있는 값입니다.'));
  assert.ok(html.includes('stock-openapi-gw 커넥터로 토스 연결을 도와줘.'));
  assert.ok(html.includes(esc('토스증권 WTS 설정 > Open API 메뉴 하단의 허용 IP 관리 에 이 서버 IP 가 들어 있는지 확인합니다.')));
  assert.ok(!s.unused(raw), 'the link is used');
  assert.equal(s.store.getUser(user.id)!.consent!.version, TOSS_NOTICE.version, 'the Toss consent ticked on the page is recorded');
  const me = await s.call(`Bearer ${key}`);
  assert.equal(me.status, 200);
  const body = (await me.json()) as { accounts: string[] };
  assert.deepEqual(body.accounts, ['111-11-111111']);
});

test('several accounts: the first POST shows the pick page with no link use and no token, the final POST gives a key with the account as a third part', async () => {
  const s = setup();
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  const { user } = s.user('toss', { consent: currentConsent() });
  const raw = s.link('invite', user);
  const first = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(first.status, 200);
  const pick = await first.text();
  assert.ok(pick.includes(PICK));
  assert.ok(pick.includes('<input type="radio" name="account" value="1" required> <span>111-11-111111</span>'));
  assert.ok(pick.includes('<input type="radio" name="account" value="2" required> <span>222-22-222222</span>'));
  assert.ok(s.unused(raw), 'showing the pick page does not use the link');
  assert.equal(s.store.getUser(user.id)!.tokenHash, null, 'no token yet');
  assert.equal(s.store.getUser(user.id)!.consent!.version, NOTICE_VERSION, 'nothing recorded yet');

  const final = await s.post(`/l/${raw}`, { ...tossKeys(), account: '2' });
  assert.equal(final.status, 200);
  const html = await final.text();
  const key = revealedKey(html);
  assert.deepEqual(key.split('.').slice(1), [b64(ID), b64(SECRET), '2']);
  assert.ok(html.includes('.<span class="t">고른 계좌</span>'));
  assert.ok(!s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.consent!.version, TOSS_NOTICE.version);
  const me = await s.call(`Bearer ${key}`);
  assert.equal(me.status, 200);
});

test('the pick page carries the typed keys only in hidden inputs, escaped, with no-store headers, and nothing of them is on disk', async () => {
  const s = setup();
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  const { user } = s.user('toss', { consent: currentConsent() });
  const r = await s.post(`/l/${s.link('invite', user)}`, { ...tossKeys(`  ${ID} `, `${SECRET}  `) });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control') ?? '', /no-store/);
  assert.ok(!r.headers.get('set-cookie'), 'no cookie');
  const html = await r.text();
  assert.ok(html.includes(`<input type="hidden" name="clientId" value="${esc(`  ${ID} `)}">`));
  assert.ok(html.includes(`<input type="hidden" name="clientSecret" value="${esc(`${SECRET}  `)}">`));
  assert.ok(!html.includes(SECRET), 'the raw secret (with " < &) never appears unescaped');
  for (const n of TOSS_NOTICE.items) assert.ok(html.includes(`<input type="hidden" name="notice_${n.id}" value="on">`), n.id);
  const outside = html.replace(/<input type="hidden"[^>]*>/g, '');
  for (const v of [ID, esc(ID), esc(SECRET), b64(ID), b64(SECRET)]) assert.ok(!outside.includes(v), `key text outside hidden inputs: ${v === ID ? 'id' : 'secret part'}`);
  const disk = s.secretsOnDisk();
  for (const v of ['made-up', b64(ID), b64(SECRET)]) assert.ok(!disk.includes(v), 'no key text in the store file or the order log');
});

test('a picked account that is not in the account list read again is refused, and the link stays unused', async () => {
  const s = setup();
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  const r = await s.post(`/l/${raw}`, { ...tossKeys(), account: '3' });
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(html.includes(NOT_LISTED));
  assert.ok(html.includes(PICK), 'the pick page again');
  assert.ok(s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.tokenHash, null);
  // 계좌가 하나로 줄었으면 키 화면으로 돌아간다 (다시 넣으면 한 단계로 끝난다)
  const one = setup();
  const u1 = one.user('toss').user;
  const raw1 = one.link('invite', u1);
  const r1 = await one.post(`/l/${raw1}`, { ...tossKeys(), account: '2' });
  assert.equal(r1.status, 400);
  const h1 = await r1.text();
  // 키 화면에는 고를 것이 없다: "다시 고르세요" 대신 계좌 목록이 바뀌었으니 키를 다시 넣으라고 한다
  assert.ok(h1.includes(LIST_CHANGED) && h1.includes('name="clientId" id="clientId"'));
  assert.ok(!h1.includes('다시 고르세요'));
  assert.ok(one.unused(raw1));
});

test('the account list changing between the two steps: the picked account gone while several remain shows the pick page again; at most one left, the key page; the link stays unused', async () => {
  const s = setup();
  const ACCOUNT_3 = { accountNo: '333-33-333333', accountSeq: 3, accountType: 'BROKERAGE' };
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2, ACCOUNT_3];
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  const first = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(first.status, 200);
  assert.ok((await first.text()).includes('value="3"'));
  // 계좌 목록은 10분 기억된다: 그 뒤에 다시 읽은 목록에서 3 이 빠졌다
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  s.clock.t += 11 * 60_000;
  const r = await s.post(`/l/${raw}`, { ...tossKeys(), account: '3' });
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(html.includes(NOT_LISTED) && html.includes(PICK), 'the pick page again');
  assert.ok(html.includes('value="1"') && html.includes('value="2"') && !html.includes('value="3"'), 'with the list read again');
  assert.ok(s.unused(raw));
  // 하나만 남으면 키 화면 (고를 것이 없다)
  s.toss.accounts = [ACCOUNT_1];
  s.clock.t += 11 * 60_000;
  const r2 = await s.post(`/l/${raw}`, { ...tossKeys(), account: '2' });
  assert.equal(r2.status, 400);
  const h2 = await r2.text();
  assert.ok(h2.includes(LIST_CHANGED) && !h2.includes('다시 고르세요') && h2.includes('name="clientId" id="clientId"'));
  assert.ok(s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.tokenHash, null);
});

test('accounts whose id the combined key cannot carry are not offered; when that leaves none, the key is refused, the link stays unused and a reissued user\'s working key keeps working', async () => {
  const s = setup();
  const { user, token } = s.user('toss', { token: true });
  const working = `Bearer ${token}.${b64(ID)}.${b64(SECRET)}`;
  assert.equal((await s.call(working)).status, 200);
  const tokenHash = s.store.getUser(user.id)!.tokenHash;
  // accountSeq 20자리: parseCreds 는 19자리(int64)까지 받는다
  s.toss.accounts = [LONG_ACCOUNT];
  s.clock.t += 11 * 60_000;
  const raw = s.link('reissue', user);
  const r = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(html.includes(NO_USABLE_ACCOUNT), 'the no-account refusal');
  assert.ok(!html.includes(LONG_SEQ));
  assert.ok(s.unused(raw));
  assert.equal((await s.call(working)).status, 200, 'the working key keeps working');
  // 맞는 계좌와 함께 있으면 맞는 계좌만 고르게 한다. 20자리를 억지로 골라도 목록에 없다
  s.toss.accounts = [ACCOUNT_1, LONG_ACCOUNT, ACCOUNT_2];
  s.clock.t += 11 * 60_000;
  const pick = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(pick.status, 200);
  const page = await pick.text();
  assert.ok(page.includes(PICK) && page.includes('value="1"') && page.includes('value="2"'));
  assert.ok(!page.includes(LONG_SEQ));
  const forced = await s.post(`/l/${raw}`, { ...tossKeys(), account: LONG_SEQ });
  assert.equal(forced.status, 400);
  assert.ok((await forced.text()).includes(NOT_LISTED));
  assert.ok(s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.tokenHash, tokenHash, 'the working key is still the one on record');
});

test('a 19-digit (int64) accountSeq is offered and carried in the combined key; one usable account beside an unusable one gives a 2-part key whose account works on /api', async () => {
  const s = setup();
  const INT64_SEQ = '9223372036854775807';
  s.toss.accounts = [ACCOUNT_1, { accountNo: '888-88-888888', accountSeq: INT64_SEQ, accountType: 'BROKERAGE' }];
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  const page = await (await s.post(`/l/${raw}`, tossKeys())).text();
  assert.ok(page.includes(PICK) && page.includes(`value="${INT64_SEQ}"`), 'the 19-digit account is offered');
  const final = await s.post(`/l/${raw}`, { ...tossKeys(), account: INT64_SEQ });
  assert.equal(final.status, 200);
  const key = revealedKey(await final.text());
  assert.equal(key.split('.')[3], INT64_SEQ);
  const me = (await (await s.call(`Bearer ${key}`)).json()) as { accounts: string[] | null; accountsError?: string };
  assert.equal(me.accountsError, undefined);
  assert.deepEqual(me.accounts, ['888-88-888888', '111-11-111111'], 'the account in the key comes first');

  // 넣을 수 없는 계좌(20자리)는 key 입력도 /api 도 세지 않는다: 남은 하나로 정해진다
  const m = setup();
  m.toss.accounts = [ACCOUNT_1, LONG_ACCOUNT];
  const mixed = m.user('toss').user;
  const r = await m.post(`/l/${m.link('invite', mixed)}`, tossKeys());
  assert.equal(r.status, 200);
  const k2 = revealedKey(await r.text());
  assert.equal(k2.split('.').length, 3, 'no account part: only one account can be chosen');
  const me2 = (await (await m.call(`Bearer ${k2}`)).json()) as { accounts: string[] | null; accountsError?: string };
  assert.equal(me2.accountsError, undefined, 'the account calls do not refuse with "cannot choose"');
  assert.equal(me2.accounts?.[0], '111-11-111111', 'the usable account is the one used');
});

test('a picked account whose final key parts parseCreds refuses uses nothing and shows the account refusal', async () => {
  const s = setup();
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  // 증권사가 parseCreds 가 받지 않는 계좌를 내놓은 경우 (토스의 accounts 는 거르므로 대신 넣어 본다)
  (s.tossB.keyEntry as { accounts: unknown }).accounts = async () => [{ id: LONG_SEQ, label: '333-33-333333' }, { id: '1', label: '111-11-111111' }];
  const r = await s.post(`/l/${raw}`, { ...tossKeys(), account: LONG_SEQ });
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes(NOT_LISTED));
  assert.ok(s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.tokenHash, null);
  assert.deepEqual(s.store.getUser(user.id)!.consent, tossConsent(), 'nothing recorded');
});

test('the link is used once: a second final POST, and the loser of two racing final POSTs, get the used-link answer', async () => {
  const s = setup();
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  const form = { ...tossKeys(), account: '1' };
  const [a, b] = await Promise.all([s.post(`/l/${raw}`, form), s.post(`/l/${raw}`, form)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 410]);
  const again = await s.post(`/l/${raw}`, form);
  assert.equal(again.status, 410);
  assert.ok((await again.text()).includes(GONE));
});

test('wrong or swapped Toss keys answer the Toss refusal and leave the link unused, on the first and on the final POST', async () => {
  const s = setup();
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  for (const form of [tossKeys(ID, 'wrong-secret'), tossKeys(SECRET.replace(/["<&]/g, 'x'), ID)]) {
    const r = await s.post(`/l/${raw}`, form);
    assert.equal(r.status, 400);
    assert.ok((await r.text()).includes(TOSS_REFUSED));
    assert.ok(s.unused(raw));
  }
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  const r = await s.post(`/l/${raw}`, { ...tossKeys(ID, 'wrong-secret'), account: '1' });
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes(TOSS_REFUSED));
  assert.ok(s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.tokenHash, null);
});

test('Toss down answers 503 with the Toss text and leaves the link unused, on the first and on the final POST', async () => {
  const s = setup();
  s.toss.accounts = [ACCOUNT_1, ACCOUNT_2];
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  s.toss.down = true;
  const r = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(r.status, 503);
  assert.ok((await r.text()).includes(TOSS_DOWN));
  assert.ok(s.unused(raw));
  // 마지막 POST 에서 토스가 답하지 않아도 (기억한 토큰이 없는 키) 링크는 남는다
  const final = await s.post(`/l/${raw}`, { ...tossKeys(ID, `${SECRET}x`), account: '1' });
  assert.equal(final.status, 503);
  assert.ok(s.unused(raw));
  assert.equal(s.store.getUser(user.id)!.tokenHash, null);
});

test('after the key is proved, an account list that fails without a refusal is the Toss down answer; a refused one is the Toss refusal; the link stays unused', async () => {
  for (const [status, code, text] of [[500, 503, TOSS_DOWN], [403, 400, TOSS_REFUSED]] as const) {
    const s = setup();
    s.toss.accountsStatus = status;
    const { user } = s.user('toss');
    const raw = s.link('invite', user);
    const r = await s.post(`/l/${raw}`, tossKeys());
    assert.equal(r.status, code, String(status));
    assert.ok((await r.text()).includes(text), String(status));
    assert.ok(s.unused(raw));
    assert.equal(s.store.getUser(user.id)!.tokenHash, null);
  }
});

test('a Toss 5xx or 429 during key entry is the Toss down answer with 503, never the key refusal; the link stays unused; a wrong secret is still the refusal', async () => {
  for (const status of [500, 429] as const) {
    const s = setup();
    const { user } = s.user('toss');
    const raw = s.link('invite', user);
    s.toss.tokenStatus = status;
    const r = await s.post(`/l/${raw}`, tossKeys());
    assert.equal(r.status, 503, `token ${status}`);
    const html = await r.text();
    assert.ok(html.includes(TOSS_DOWN) && !html.includes(TOSS_REFUSED), `token ${status}`);
    assert.ok(s.unused(raw), `token ${status}`);
    assert.equal(s.store.getUser(user.id)!.tokenHash, null);
  }
  // 키를 증명한 뒤 계좌 목록의 429
  const s = setup();
  s.toss.accountsStatus = 429;
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  const r = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(r.status, 503, 'accounts 429');
  const html = await r.text();
  assert.ok(html.includes(TOSS_DOWN) && !html.includes(TOSS_REFUSED), 'accounts 429');
  assert.ok(s.unused(raw));
  // 틀린 시크릿은 그대로 키 거절 (400)
  s.toss.accountsStatus = null;
  const wrong = await s.post(`/l/${raw}`, tossKeys(ID, 'wrong-secret'));
  assert.equal(wrong.status, 400);
  assert.ok((await wrong.text()).includes(TOSS_REFUSED));
  assert.ok(s.unused(raw));
});

test('a Toss 408 during key entry, even with the OAuth or Toss error shape, is the Toss down answer with 503, never the key refusal; the link stays unused', async () => {
  // 명세에 408 은 없다: 오류 모양만 맞춘 지어낸 답. 토큰 발급(OAuth 모양)과 키를 증명한 뒤의 계좌 목록(토스 오류 모양)
  for (const step of ['token', 'accounts'] as const) {
    const s = setup();
    const { user } = s.user('toss');
    const raw = s.link('invite', user);
    if (step === 'token') s.toss.tokenStatus = 408;
    else s.toss.accountsStatus = 408;
    const r = await s.post(`/l/${raw}`, tossKeys());
    assert.equal(r.status, 503, step);
    const html = await r.text();
    assert.ok(html.includes(TOSS_DOWN) && !html.includes(TOSS_REFUSED), step);
    assert.ok(s.unused(raw), step);
    assert.equal(s.store.getUser(user.id)!.tokenHash, null, step);
  }
});

test('a pinned Toss user whose key cannot be checked during a Toss outage gets the down text, not the pinned-key text', async () => {
  for (const status of [500, 429] as const) {
    const s = setup();
    const { user } = s.user('toss', { keyPin: tossFingerprint(ID), token: true });
    const raw = s.link('reissue', user);
    s.toss.tokenStatus = status;
    const r = await s.post(`/l/${raw}`, tossKeys());
    assert.equal(r.status, 503, String(status));
    const html = await r.text();
    assert.ok(html.includes(TOSS_DOWN), String(status));
    assert.ok(!html.includes(TOSS_NOT_PINNED), `${status}: not sent to ask for an unpin`);
    assert.ok(s.unused(raw));
  }
});

test('isKeyProblem: Toss counts only a 4xx refusal that is not a rate limit; Kiwoom counts every answered broker error', () => {
  const { tossB, kiwoom } = setup();
  const toss = (status: number | null, refused = true, answered = true) => new TossError('지어낸 오류', { answered, refused, status });
  assert.equal(tossB.isKeyProblem(toss(401)), true);
  assert.equal(tossB.isKeyProblem(toss(403)), true);
  assert.equal(tossB.isKeyProblem(toss(400)), true);
  assert.equal(tossB.isKeyProblem(toss(429)), false, 'rate limit');
  assert.equal(tossB.isKeyProblem(toss(500, false)), false, '5xx');
  assert.equal(tossB.isKeyProblem(toss(503, true)), false, '5xx even if marked refused');
  assert.equal(tossB.isKeyProblem(toss(400, false)), false, 'a 4xx without the Toss envelope');
  assert.equal(tossB.isKeyProblem(toss(null, true)), false, 'a refusal with no HTTP status');
  assert.equal(tossB.isKeyProblem(toss(null, false, false)), false, 'no answer');
  assert.equal(tossB.isKeyProblem(new Error('x')), false);
  assert.equal(kiwoom.isKeyProblem(new KiwoomError('x', null, 500)), true, 'Kiwoom: answered is a key problem, as before');
  assert.equal(kiwoom.isKeyProblem(new KiwoomError('x')), false, 'Kiwoom: no answer');
  assert.equal(kiwoom.isKeyProblem(new Error('x')), false);
});

test('a Toss key held by another Toss user is refused after the proof with the Toss text; a pinned user with another client_id gets the Toss pin text', async () => {
  const s = setup();
  s.user('toss', { keyPin: tossFingerprint(ID) });
  const { user } = s.user('toss');
  const raw = s.link('invite', user);
  const r = await s.post(`/l/${raw}`, tossKeys());
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes(TOSS_TAKEN));
  assert.ok(s.unused(raw));

  const pinned = s.user('toss', { keyPin: tossFingerprint(OTHER_ID) }).user;
  const raw2 = s.link('reissue', pinned);
  const r2 = await s.post(`/l/${raw2}`, tossKeys());
  assert.equal(r2.status, 400);
  assert.ok((await r2.text()).includes(TOSS_NOT_PINNED));
  assert.ok(s.unused(raw2));
  assert.equal(s.toss.tokens, 1, 'the pinned check comes before asking Toss');
});

test('a Toss consent link shows and records the Toss notice', async () => {
  const s = setup();
  const { user } = s.user('toss', { consent: currentConsent(), token: true });
  const raw = s.link('consent', user);
  const page = await (await s.app.request(`/l/${raw}`)).text();
  for (const n of TOSS_NOTICE.items) assert.ok(page.includes(`name="notice_${n.id}"`), n.id);
  const kiwoomForm: Form = { privacy: 'on', age: 'on' };
  for (const n of NOTICE_ITEMS) kiwoomForm[`notice_${n.id}`] = 'on';
  assert.equal((await s.post(`/l/${raw}`, kiwoomForm)).status, 400, 'the Kiwoom items do not answer the Toss notice');
  assert.equal((await s.post(`/l/${raw}`, tossConsentForm())).status, 200);
  assert.equal(s.store.getUser(user.id)!.consent!.version, TOSS_NOTICE.version);
});

test('key and consent links of a user whose broker is not on this server answer 403 on GET and POST', async () => {
  const s = setup({ only: 'kiwoom' });
  const { user } = s.user('toss');
  for (const kind of ['invite', 'reissue', 'consent'] as const) {
    const raw = s.link(kind, user);
    for (const r of [await s.app.request(`/l/${raw}`), await s.post(`/l/${raw}`, tossKeys())]) {
      assert.equal(r.status, 403, kind);
      assert.ok((await r.text()).includes(BROKER_UNAVAILABLE_MESSAGE), kind);
    }
    assert.ok(s.unused(raw));
  }
});

test('a confirm link of an application whose broker is not on this server answers 403 on GET and POST and confirms nothing', async () => {
  const s = setup({ only: 'kiwoom' });
  const a = s.store.upsertApplication({
    email: 't@example.com', name: '신청자', mode: 'real', permissions: ['info'], reason: '테스트', broker: 'toss',
    consent: { version: TOSS_NOTICE.version, at: new Date(T0).toISOString() },
  });
  const raw = s.store.createLink('confirm', { applicationId: a.id }, DAY);
  for (const r of [await s.app.request(`/l/${raw}`), await s.post(`/l/${raw}`)]) {
    assert.equal(r.status, 403);
    assert.ok((await r.text()).includes(BROKER_UNAVAILABLE_MESSAGE));
  }
  assert.ok(s.unused(raw));
  assert.equal(s.store.findApplicationByEmail('t@example.com')!.state, 'unconfirmed');
});

test('the key link refuses a mode the broker does not offer, on GET and POST', async () => {
  const s = setup();
  const { user } = s.user('toss', { mode: 'mock' });
  const raw = s.link('invite', user);
  for (const r of [await s.app.request(`/l/${raw}`), await s.post(`/l/${raw}`, tossKeys())]) {
    assert.equal(r.status, 403);
    assert.ok((await r.text()).includes('토스증권에는 모의투자가 없습니다. 운영자에게 문의하세요.'));
  }
  assert.ok(s.unused(raw));
  assert.equal(s.toss.tokens, 0);
});

// ── /api: 사용자를 찾은 뒤에는 그 증권사의 문구 ─────────────

test('/api messages after the user is known name the user\'s broker: Toss key format, pin mismatch and key taken', async () => {
  const s = setup();
  const { user, token } = s.user('toss', { token: true });
  // me 는 증권사 이름을 말하지 않으니 (me-wording.test.ts) 다른 주소로 본다
  const format = await s.call(`Bearer ${token}.KIWOOM-APP-KEY.KIWOOM-SECRET`, '/api/balance');
  assert.equal(format.status, 400);
  assert.deepEqual(await format.json(), { error: TOSS_KEY_FORMAT_MESSAGE });

  s.store.updateUser(user.id, { keyPin: tossFingerprint(OTHER_ID) });
  const pin = await s.call(`Bearer ${token}.${b64(ID)}.${b64(SECRET)}`, '/api/balance');
  assert.equal(pin.status, 403);
  assert.deepEqual(await pin.json(), { error: TOSS_PIN_MISMATCH });

  s.store.updateUser(user.id, { keyPin: null });
  s.user('toss', { keyPin: tossFingerprint(ID) });
  const taken = await s.call(`Bearer ${token}.${b64(ID)}.${b64(SECRET)}`, '/api/balance');
  assert.equal(taken.status, 403);
  assert.deepEqual(await taken.json(), { error: TOSS_TAKEN });
});

test('a broker or mode changed while the key was being proved is refused with the answers of the first check', async () => {
  for (const change of ['broker', 'mode'] as const) {
    const s = setup();
    const { user, token } = s.user('toss', { token: true });
    let release!: () => void;
    s.toss.gate = new Promise<void>((r) => { release = r; });
    const pending = s.call(`Bearer ${token}.${b64(ID)}.${b64(SECRET)}`, '/api/balance');
    while (s.toss.waiting === 0) await new Promise((r) => setTimeout(r, 5));
    // UserPatch 에는 증권사가 없다: 저장된 기록을 직접 바꾼다 (운영자 화면이 바꾸는 것을 흉내)
    if (change === 'broker') (s.store.getUser(user.id) as { broker: string }).broker = 'kiwoom';
    else s.store.updateUser(user.id, { mode: 'mock' });
    release();
    const r = await pending;
    assert.equal(r.status, 403, change);
    const expected = change === 'broker' ? BROKER_UNAVAILABLE_MESSAGE : '토스증권에는 모의투자가 없습니다. 운영자에게 문의하세요.';
    assert.equal(((await r.json()) as { error: string }).error, expected, change);
    // 증권사가 바뀐 사용자에게는 토스 키를 묶지 않는다 (모드만 바뀐 사용자는 그 증권사 그대로라 묶여도 된다)
    if (change === 'broker') assert.equal(s.store.getUser(user.id)!.keyPin, null, 'no pin for a broker the user no longer has');
  }
});

// ── 키 읽기 (keyEntry.read) ───────────────────────────

test('the Toss key reader trims, names the empty field, refuses what parseCreds would refuse, and its parts round-trip through parseCreds', () => {
  const { tossB } = setup();
  const read = tossB.keyEntry.read;
  const ok = read({ clientId: `  ${ID}\t`, clientSecret: ` ${SECRET} ` });
  assert.ok('parts' in ok);
  assert.deepEqual(tossB.parseCreds(ok.parts), { clientId: ID, clientSecret: SECRET, accountSeq: null });
  assert.deepEqual(tossB.parseCreds(tossB.keyEntry.withAccount!(ok.parts, '7')), { clientId: ID, clientSecret: SECRET, accountSeq: '7' });
  assert.deepEqual(read({ clientId: '   ', clientSecret: SECRET }), { error: '토스 client_id 를 넣으세요.' });
  assert.deepEqual(read({ clientId: ID }), { error: '토스 client_secret 을 넣으세요.' });
  for (const [field, form] of [
    ['client_id', { clientId: 'has space', clientSecret: SECRET }],
    ['client_id', { clientId: '한글키', clientSecret: SECRET }],
    ['client_secret', { clientId: ID, clientSecret: 'tab\tinside' }],
  ] as const) {
    const r = read(form);
    assert.ok('error' in r && r.error.startsWith(`${field} 에는 공백 없이`), `${field}: ${JSON.stringify(r)}`);
  }
});

// ── 메일의 키 문장 ────────────────────────────────────

test('key-link mails for a Toss user carry the Toss key line, and none when the broker is not on the server', () => {
  const s = setup();
  const approved = s.user('toss').user;
  const d = { store: s.store, brokers: s.brokers, operatorContact: null };
  const invite = planFor(d, { state: 'approved', user: approved }, 'reissue')!;
  assert.equal(invite.lines[1], '아래 링크에서 토스증권 client_id 와 client_secret 을 넣으면 AI 에이전트에 넣을 통합 키가 나옵니다.');
  const reissue = planFor(d, { state: 'active', user: approved }, 'reissue')!;
  assert.equal(reissue.lines[0], '아래 링크에서 토스증권 키를 다시 넣으면 새 통합 키가 나오고, 지금 쓰는 통합 키는 더 쓸 수 없게 됩니다.');
  assert.deepEqual(adminLinkPlan('approved', approved, s.brokers).lines, [
    '토스 중계 서버 사용 신청이 승인되었습니다.', '아래 링크에서 토스증권 client_id 와 client_secret 을 넣으면 AI 에이전트에 넣을 통합 키가 나옵니다.',
  ]);
  assert.deepEqual(adminLinkPlan('approved', approved, { kiwoom: s.kiwoom }).lines, ['토스 중계 서버 사용 신청이 승인되었습니다.']);
});
