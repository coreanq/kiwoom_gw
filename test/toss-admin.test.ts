/**
 * 관리 화면의 증권사 (Task 6): 사용자를 만들 때 고르는 증권사, 증권사 바꾸기(POST /admin/users/:id/broker), 토스 공개 신청 스위치,
 * 증권사가 주지 않는 모드·권한, 이 서버에 없는 증권사, 사용자 카드·신청 카드·주문 기록의 증권사, 증권사별 고지 동의 표시.
 * 증권사가 바뀐 뒤: 옛 통합 키는 401 이고 옛 증권사는 불리지 않으며, 키·동의 링크는 쓰이지 않는다 (links.ts 의 다시 확인).
 * 키움·토스는 가짜 fetch 로만 답한다. 키는 지어낸 값이다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, PERMISSIONS, type ApplicationInput, type Mode, type User } from '../src/store.ts';
import { OrderLog, type OrderEntry } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { MAIL_OUTCOME_LABELS } from '../src/admin-pages.ts';
import { cloudflareSender, Mailer, type MailMessage, type SendFn } from '../src/mailer.ts';
import { purgeAndNotify } from '../src/link-mail.ts';
import { BROKER_SHORT_NAMES } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { keyFingerprint, kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TOSS_GAPS_MS, TossClient, type TossGroup } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import { TOSS_NOTICE } from '../src/brokers/toss/notice.ts';
import type { Broker, Brokers } from '../src/brokers/types.ts';
import { NOTICE_ITEMS } from '../src/notice.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, tossConsent } from './helpers.ts';

const ORIGIN = 'https://gw.test';
const CONTACT = 'help@example.com';
/** 토스 고지가 바뀐 지 하루 뒤 */
const DAY = 86_400_000;
const T0 = TOSS_NOTICE.changedAt + DAY;
const NO_GAPS = Object.fromEntries(Object.keys(TOSS_GAPS_MS).map((g) => [g, 0])) as Record<TossGroup, number>;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const TOSS_ID = 'tsck_live_made-up-admin-1';
const TOSS_SECRET = 's_made-up-admin-secret';
const BROKER_CHANGED = '그 사이 이 계정의 증권사가 바뀌어 이 링크는 쓸 수 없으니, 새로 받은 메일의 링크를 열거나 운영자에게 문의하세요.';
const MISSING_TOSS = '이 서버에 연결되지 않은 증권사(토스)입니다. 아무것도 바꾸지 않았고 메일도 보내지 않았습니다.';
const TOSS_NO_MOCK = '토스증권에서는 모의투자를 쓸 수 없습니다. 고를 수 있는 모드: 실전투자.';
const DEAD_KEY = '접속 토큰이 없거나 올바르지 않습니다.';

type Form = Record<string, string | string[]>;

/** 가짜 토스: 토큰은 tsck_live_ 로 시작하는 client_id 와 TOSS_SECRET 에만. gate 가 있으면 토큰 발급을 붙잡는다 */
class FakeToss {
  gate: Promise<void> | null = null;
  waiting = 0;
  tokens = 0;
  accountCalls = 0;
  /** 있으면 계좌 목록을 붙잡는다 */
  accountsGate: Promise<void> | null = null;
  accountsWaiting = 0;
  /** true 면 계좌 목록을 거절한다 */
  accountsFail = false;
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (path === '/oauth2/token') {
      if (this.gate) {
        this.waiting += 1;
        await this.gate;
      }
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (!body.get('client_id')?.startsWith('tsck_live_') || body.get('client_secret') !== TOSS_SECRET) {
        return Response.json({ error: 'invalid_client', error_description: '지어낸 거절' }, { status: 401 });
      }
      this.tokens += 1;
      return Response.json({ access_token: `tok-made-up-${this.tokens}`, token_type: 'Bearer', expires_in: 86_400 });
    }
    if (path === '/api/v1/accounts') {
      this.accountCalls += 1;
      if (this.accountsGate) {
        this.accountsWaiting += 1;
        await this.accountsGate;
      }
      if (this.accountsFail) return Response.json({ error: { requestId: 'r', code: 'forbidden', message: '지어낸 거절' } }, { status: 403 });
      return Response.json({ result: [{ accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' }] });
    }
    return Response.json({ error: { requestId: 'r', code: 'not-found', message: '없음' } }, { status: 404 });
  };
}

/** 붙잡은 것을 풀 때까지 기다리는 약속 */
function held(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise<void>((r) => setImmediate(r));
  assert.ok(cond(), 'the awaited step was reached');
}

/** send: 메일 보내기를 바꿔 끼운다 (보낸 메일은 그래도 sent 에 남는다) */
function setup(o: { only?: 'kiwoom'; mailer?: false; send?: SendFn } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-toss-admin-'));
  const file = join(dir, 'users.json');
  const ordersFile = join(dir, 'orders.jsonl');
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new Store(file, now);
  const kiwoomFake = new FakeKiwoom();
  const tossFake = new FakeToss();
  const kiwoom = kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, kiwoomFake.fetch), now, fillCheckWaitsMs: [0] });
  const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: tossFake.fetch, gapsMs: NO_GAPS, now }), now });
  /** 증권사 메모리를 지운 차례 ("증권사:사용자 id") */
  const drops: string[] = [];
  for (const b of [kiwoom, toss] as Broker<any>[]) {
    const drop = b.dropUser;
    b.dropUser = (id) => {
      drops.push(`${b.id}:${id}`);
      drop(id);
    };
  }
  const brokers: Brokers = o.only === 'kiwoom' ? { kiwoom } : { kiwoom, toss };
  const sent: MailMessage[] = [];
  const mailer = new Mailer({
    file: join(dir, 'mail.json'), send: async (m) => { sent.push(m); return o.send ? o.send(m) : { ok: true, status: 200 }; }, now,
    budget: { confirm: 50, recover: 20, admin: 30, monthly: 2700 },
  });
  const orderLog = new OrderLog(ordersFile);
  const app = createApp({
    store, brokers, orderLog,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
    now,
    mailer: o.mailer === false ? undefined : mailer,
    verifyTurnstile: async () => true,
    turnstileSiteKey: 'site-key-test',
    hasMailDomain: async () => true,
    operatorContact: CONTACT,
  });
  const formBody = (form: Form) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
    return body;
  };
  /** 관리 화면 POST (로그인, 같은 출처) */
  const post = (path: string, form: Form = {}, origin = ORIGIN) => app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin, 'cf-access-jwt-assertion': 'good' },
    body: formBody(form),
  });
  const adminHtml = async () => (await app.request('/admin', { headers: { 'cf-access-jwt-assertion': 'good' } })).text();
  /** 메일 링크 POST (공개) */
  const linkPost = (path: string, form: Form = {}) => app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, 'cf-connecting-ip': '198.51.100.9' },
    body: formBody(form),
  });
  const call = (authorization: string) => app.request('/api/me', { headers: { authorization } });
  /** 메일·동의가 있는 사용자. token: 접속 토큰 발급 (사용 중) */
  const user = (broker: 'kiwoom' | 'toss', u: { email?: string | null; mode?: Mode; token?: boolean; keyPin?: string; perms?: User['permissions'] } = {}) => {
    const made = store.createUser({ name: `${broker}사용자`, mode: u.mode ?? (broker === 'toss' ? 'real' : 'mock'), permissions: u.perms ?? [...PERMISSIONS], broker });
    const email = u.email === undefined ? `${broker}-${made.id.slice(0, 6)}@example.com` : u.email;
    store.updateUser(made.id, { email, consent: broker === 'toss' ? tossConsent() : currentConsent() });
    if (u.keyPin) store.updateUser(made.id, { keyPin: u.keyPin });
    const token = u.token ? store.issueToken(made.id) : null;
    return { user: store.getUser(made.id)!, token };
  };
  const tokenIn = (m: MailMessage) => new RegExp(`${ORIGIN}/l/([A-Za-z0-9_-]+)`).exec(m.text)?.[1] ?? null;
  const fileNow = () => readFileSync(file, 'utf8');
  return {
    store, clock, app, brokers, kiwoomFake, tossFake, drops, sent, mailer, orderLog, ordersFile, post, adminHtml, linkPost, call, user, tokenIn, fileNow,
  };
}

function tossApplication(s: ReturnType<typeof setup>, email: string): string {
  const input: ApplicationInput = {
    email, name: '토스신청자', mode: 'real', broker: 'toss', permissions: ['info', 'balance'], reason: '테스트',
    consent: { ...tossConsent(), at: new Date(T0).toISOString() },
  };
  const a = s.store.upsertApplication(input);
  s.store.confirmApplication(a.id);
  return a.id;
}

/** 그 증권사 고지 전부와 개인정보·나이 체크 */
function consentForm(items: readonly { id: string }[]): Form {
  const f: Form = { privacy: 'on', age: 'on' };
  for (const n of items) f[`notice_${n.id}`] = 'on';
  return f;
}

/** 관리 화면의 사용자 표에서 그 사용자의 줄 */
function cardOf(html: string, id: string): string {
  const start = html.indexOf(`<tr id="user-${id}">`);
  assert.ok(start >= 0, `row of ${id}`);
  return html.slice(start, html.indexOf('</tr>', start));
}

// ── 증권사 바꾸기 ──────────────────────────────────────

test('switching a Kiwoom user to Toss: the old combined key answers 401 without calling Kiwoom, pin, consent and pending links are gone, the order log keeps its lines, both brokers drop the user, and the mail carries the Toss key link', async () => {
  const s = setup();
  const { user: k, token } = s.user('kiwoom', { email: 'k@example.com', token: true, keyPin: keyFingerprint('KEY-1') });
  const oldKey = `Bearer ${token}.KEY-1.SECRET-1`;
  assert.equal((await s.call(oldKey)).status, 200);
  const kiwoomCalls = s.kiwoomFake.calls.length;
  assert.ok(kiwoomCalls > 0);
  const line: OrderEntry = {
    at: new Date(T0).toISOString(), userId: k.id, userName: k.name, email: k.email, mode: 'mock', broker: 'kiwoom',
    side: 'buy', code: '005930', qty: 1, type: 'market', price: null, outcome: 'accepted', orderNo: '1', message: '',
  };
  s.orderLog.append(line);
  const ordersBefore = readFileSync(s.ordersFile, 'utf8');
  const reissue = s.store.createLink('reissue', { userId: k.id }, DAY);
  const consent = s.store.createLink('consent', { userId: k.id }, DAY);

  const r = await s.post(`/admin/users/${k.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' });
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.ok(page.includes('키움증권에서 토스증권으로 바꿨습니다'), 'the result names both brokers');
  assert.ok(page.includes(MAIL_OUTCOME_LABELS.sent));

  const after = s.store.getUser(k.id)!;
  assert.equal(after.broker, 'toss');
  assert.equal(after.mode, 'real');
  assert.equal(after.status, 'approved');
  assert.equal(after.tokenHash, null);
  assert.equal(after.keyPin, null);
  assert.equal(after.consent, null);
  assert.deepEqual(after.permissions, ['info', 'balance', 'buy', 'sell'], 'condition is dropped: Toss has none');
  assert.deepEqual(s.drops, [`kiwoom:${k.id}`, `toss:${k.id}`], 'the old broker, then the new one');
  for (const raw of [reissue, consent]) assert.equal(s.store.hasLink(raw), false, 'pending key and consent links died');

  // 옛 통합 키: 401, 키움은 불리지 않는다
  const old = await s.call(oldKey);
  assert.equal(old.status, 401);
  assert.equal(s.kiwoomFake.calls.length, kiwoomCalls, 'nothing of Kiwoom is called');
  assert.equal(readFileSync(s.ordersFile, 'utf8'), ordersBefore, 'the order log is untouched');
  assert.equal(s.orderLog.recent(10).length, 1);

  // 메일: 토스 서버 이름, 바뀐 이유, 토스 키 문장, 새 키 입력 링크
  assert.equal(s.sent.length, 1);
  const m = s.sent[0];
  assert.equal(m.to, 'k@example.com');
  assert.equal(m.subject, '[토스 중계 서버] 증권사 변경');
  assert.ok(m.text.startsWith('운영자가 이 계정의 증권사를 바꿨습니다. 지금까지 쓰던 통합 키는 더 쓸 수 없습니다.'));
  assert.ok(m.text.includes(s.brokers.toss!.keyEntry.texts.mailKeyLine('invite')));
  assert.ok(m.text.includes('새 통합 키가 나오면 AI 에이전트의 보안 저장소에 넣어 둔 통합 키를 지우고 새 통합 키를 넣으세요.'));
  assert.ok(!m.text.includes('KEY-1') && !m.text.includes(token!), 'no key or token in the mail');

  // 메일의 링크: 토스 키 입력 화면 (토스 고지 동의를 다시 받는다) → 토스 통합 키
  const raw = s.tokenIn(m)!;
  const keyPage = await (await s.app.request(`/l/${raw}`)).text();
  assert.ok(keyPage.includes('<title>중계 서버 통합 키 만들기</title>'));
  assert.ok(keyPage.includes('<p class="broker-tag">증권사: 토스증권</p><h1>'), 'the key page says which broker it is for');
  assert.ok(keyPage.includes('name="clientId"'));
  assert.ok(keyPage.includes('name="notice_real-only"'), 'the Toss notice, since the consent was cleared');
  const reveal = await s.linkPost(`/l/${raw}`, { clientId: TOSS_ID, clientSecret: TOSS_SECRET, ...consentForm(TOSS_NOTICE.items) });
  assert.equal(reveal.status, 200);
  const html = await reveal.text();
  assert.ok(html.includes('<title>중계 서버 통합 키</title>'));
  assert.ok(html.includes('<p class="broker-tag">증권사: 토스증권</p><h1>'), 'the combined key page says which broker it is for');
  const combined = /id="combined-key"[^>]*>([^<]+)</.exec(html)![1];
  const me = await s.call(`Bearer ${combined}`);
  assert.equal(me.status, 200);
  assert.equal('broker' in (await me.json() as object), false, 'me does not name the broker');
  assert.equal(s.kiwoomFake.calls.length, kiwoomCalls, 'still nothing of Kiwoom');
});

test('a switch is refused for the same broker, an unknown, empty or missing broker value, a mode the target does not offer, a broker not on this server and an unknown user; nothing changes and no mail goes out', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { token: true });
  const before = s.fileNow();
  const cases: { form: Form; status: number; text: string }[] = [
    { form: { broker: 'kiwoom', mode: 'mock' }, status: 400, text: '이미 그 증권사를 쓰는 사용자입니다.' },
    { form: { broker: 'samsung', mode: 'real' }, status: 400, text: '증권사를 고르세요.' },
    { form: { broker: '', mode: 'real' }, status: 400, text: '증권사를 고르세요.' },
    { form: { mode: 'real' }, status: 400, text: '증권사를 고르세요.' },
    { form: { broker: 'toss', mode: 'mock' }, status: 400, text: TOSS_NO_MOCK },
    { form: { broker: 'toss', mode: 'paper' }, status: 400, text: '모드를 고르세요.' },
  ];
  for (const c of cases) {
    const r = await s.post(`/admin/users/${k.id}/broker`, { ...c.form, confirm: 'on' });
    assert.equal(r.status, c.status, JSON.stringify(c.form));
    assert.ok((await r.text()).includes(c.text), c.text);
  }
  assert.equal((await s.post('/admin/users/nope/broker', { broker: 'toss', mode: 'real' })).status, 404);
  assert.equal(s.fileNow(), before);

  const only = setup({ only: 'kiwoom' });
  const { user: k2 } = only.user('kiwoom', { token: true });
  const onlyBefore = only.fileNow();
  const r = await only.post(`/admin/users/${k2.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' });
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes(MISSING_TOSS));
  assert.equal(only.fileNow(), onlyBefore);
  for (const x of [s, only]) {
    assert.equal(x.sent.length, 0);
    assert.deepEqual(x.drops, []);
  }
});

test('switching a user without a mail address sends nothing and offers the on-screen key link, which names the new broker', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { email: null, token: true });
  const r = await s.post(`/admin/users/${k.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' });
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.ok(page.includes('메일이 없는 사용자라 메일을 보내지 않았습니다.'));
  assert.ok(page.includes(`action="/admin/users/${k.id}/invite"`), 'the invite button');
  assert.equal(s.sent.length, 0);
  const link = await (await s.post(`/admin/users/${k.id}/invite`)).text();
  assert.ok(link.includes('링크에서 토스증권 키를 넣으면 통합 키가 한 번 나오고'));
});

test('a suspended user stays suspended after a switch; the old key still answers 401 and the mail explains the change', async () => {
  const s = setup();
  const { user: t, token } = s.user('toss', { token: true });
  s.store.updateUser(t.id, { status: 'suspended' });
  const r = await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'real', confirm: 'on' });
  assert.equal(r.status, 200);
  const after = s.store.getUser(t.id)!;
  assert.equal(after.status, 'suspended');
  assert.equal(after.broker, 'kiwoom');
  assert.equal(after.mode, 'real');
  assert.deepEqual(after.permissions, [...PERMISSIONS], 'Kiwoom uses every permission the user had');
  assert.equal((await s.call(`Bearer ${token}.${b64(TOSS_ID)}.${b64(TOSS_SECRET)}`)).status, 401);
  assert.equal(s.tossFake.tokens, 0, 'nothing of Toss is called');
  assert.equal(s.sent[0].subject, '[키움 중계 서버] 증권사 변경');
});

// ── 만들기·고치기·승인 ─────────────────────────────────

test('creating a user takes the broker from the form (none = Kiwoom), refuses a mode the broker does not offer and drops permissions it does not use', async () => {
  const s = setup();
  assert.equal((await s.post('/admin/users', { broker: 'toss', name: '토스', mode: 'real', perm: ['info', 'condition'] })).status, 303);
  const t = s.store.listUsers().find((u) => u.name === '토스')!;
  assert.equal(t.broker, 'toss');
  assert.equal(t.mode, 'real');
  assert.deepEqual(t.permissions, ['info']);
  assert.equal((await s.post('/admin/users', { name: '옛폼', mode: 'mock', perm: ['info', 'condition'] })).status, 303);
  const k = s.store.listUsers().find((u) => u.name === '옛폼')!;
  assert.equal(k.broker, 'kiwoom');
  assert.deepEqual(k.permissions, ['info', 'condition']);

  const count = s.store.listUsers().length;
  const mock = await s.post('/admin/users', { broker: 'toss', name: '모의', mode: 'mock', perm: 'info' });
  assert.equal(mock.status, 400);
  assert.deepEqual(await mock.json(), { error: TOSS_NO_MOCK });
  const unknown = await s.post('/admin/users', { broker: 'samsung', name: 'x', mode: 'real', perm: 'info' });
  assert.equal(unknown.status, 400);
  assert.deepEqual(await unknown.json(), { error: '증권사를 고르세요.' });
  assert.equal(s.store.listUsers().length, count);

  const only = setup({ only: 'kiwoom' });
  const r = await only.post('/admin/users', { broker: 'toss', name: '토스', mode: 'real', perm: 'info' });
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: MISSING_TOSS });
  assert.equal(only.store.listUsers().length, 0);
});

test('editing a user follows the user\'s broker: an unoffered mode is refused, unused permissions are dropped, the broker never changes, and a user of a broker not on this server cannot be edited', async () => {
  const s = setup();
  const { user: t } = s.user('toss');
  const before = s.fileNow();
  const mock = await s.post(`/admin/users/${t.id}`, { name: '고침', mode: 'mock', perm: 'info' });
  assert.equal(mock.status, 400);
  assert.deepEqual(await mock.json(), { error: TOSS_NO_MOCK });
  assert.equal(s.fileNow(), before);
  assert.equal((await s.post(`/admin/users/${t.id}`, { name: '고침', mode: 'real', perm: ['info', 'condition'], broker: 'kiwoom' })).status, 303);
  const after = s.store.getUser(t.id)!;
  assert.equal(after.name, '고침');
  assert.equal(after.broker, 'toss', 'edit never changes the broker');
  assert.deepEqual(after.permissions, ['info']);

  const only = setup({ only: 'kiwoom' });
  const stray = only.store.createUser({ name: '토스', mode: 'real', permissions: ['info'], broker: 'toss' });
  const strayBefore = only.fileNow();
  const r = await only.post(`/admin/users/${stray.id}`, { name: '고침', mode: 'real', perm: 'info' });
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: MISSING_TOSS });
  assert.equal(only.fileNow(), strayBefore);
});

test('approving a Toss application creates a Toss real-mode user without condition, even after Toss applications closed; mock is refused; a broker not on this server is refused and nothing is mailed', async () => {
  const s = setup();
  s.store.setMeta({ applyOpen: true, tossApplyOpen: true });
  const refused = tossApplication(s, 'mock@example.com');
  const mock = await s.post(`/admin/applications/${refused}/approve`, { mode: 'mock', perm: 'info' });
  assert.equal(mock.status, 400);
  assert.ok((await mock.text()).includes(TOSS_NO_MOCK));
  assert.equal(s.store.listApplications().find((a) => a.id === refused)?.state, 'pending', 'the application stays');

  const id = tossApplication(s, 't@example.com');
  s.store.setMeta({ tossApplyOpen: false }); // 저장된 신청은 닫힌 뒤에도 승인할 수 있다
  assert.equal(s.sent.length, 0);
  const r = await s.post(`/admin/applications/${id}/approve`, { mode: 'real', perm: ['info', 'balance', 'condition'] });
  assert.equal(r.status, 200);
  const u = s.store.listUsers().find((x) => x.email === 't@example.com')!;
  assert.equal(u.broker, 'toss');
  assert.equal(u.mode, 'real');
  assert.deepEqual(u.permissions, ['info', 'balance']);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 신청 승인');
  assert.ok(s.sent[0].text.startsWith('토스 중계 서버 사용 신청이 승인되었습니다.'));
  assert.ok(s.sent[0].text.includes(s.brokers.toss!.keyEntry.texts.mailKeyLine('invite')));

  const only = setup({ only: 'kiwoom' });
  const stray = tossApplication(only, 'stray@example.com');
  const no = await only.post(`/admin/applications/${stray}/approve`, { mode: 'real', perm: 'info' });
  assert.equal(no.status, 400);
  assert.ok((await no.text()).includes(MISSING_TOSS));
  assert.equal(only.store.listApplications().find((a) => a.id === stray)?.state, 'pending');
  assert.equal(only.store.listUsers().length, 0);
  assert.equal(only.sent.length, 0);
});

test('a key link, a consent mail or a reissue mail for a user whose broker is not on this server is refused, and nothing is mailed or stored', async () => {
  const s = setup({ only: 'kiwoom' });
  const stray = s.store.createUser({ name: '토스', mode: 'real', permissions: ['info'], broker: 'toss' });
  s.store.updateUser(stray.id, { email: 'stray@example.com', consent: tossConsent() });
  s.store.issueToken(stray.id);
  const before = s.fileNow();
  const invite = await s.post(`/admin/users/${stray.id}/invite`);
  assert.equal(invite.status, 400);
  assert.deepEqual(await invite.json(), { error: MISSING_TOSS });
  for (const path of ['consent-mail', 'reissue-mail']) {
    const r = await s.post(`/admin/users/${stray.id}/${path}`);
    assert.equal(r.status, 400, path);
    assert.ok((await r.text()).includes(MISSING_TOSS), path);
  }
  assert.equal(s.fileNow(), before);
  assert.equal(s.sent.length, 0);
});

// ── 토스 공개 신청 스위치 ──────────────────────────────

test('the Toss apply switch opens and closes Toss on the public form; a bad value or a cross-site POST changes nothing; on a Kiwoom-only server it cannot be turned on, turning it off always works, and the page says Toss is missing', async () => {
  const s = setup();
  s.store.setMeta({ applyOpen: true });
  assert.equal(s.store.meta().tossApplyOpen, false);
  assert.ok((await s.adminHtml()).includes('<td>토스증권</td><td><b>받지 않음</b>'));
  assert.equal((await s.post('/admin/apply/toss', { open: 'on' }, 'https://evil.test')).status, 403);
  assert.equal((await s.post('/admin/apply/toss', { open: 'maybe' })).status, 400);
  assert.equal(s.store.meta().tossApplyOpen, false);
  assert.ok(!(await (await s.app.request('/apply?broker=toss')).text()).includes('토스증권으로 신청하기'));

  assert.equal((await s.post('/admin/apply/toss', { open: 'on' })).status, 303);
  assert.equal(s.store.meta().tossApplyOpen, true);
  assert.ok((await s.adminHtml()).includes('<td>토스증권</td><td><b>받는 중</b></td>'));
  assert.ok((await (await s.app.request('/apply?broker=toss')).text()).includes('<button>토스증권으로 신청하기</button>'));
  assert.equal((await s.post('/admin/apply/toss', { open: 'off' })).status, 303);
  assert.equal(s.store.meta().tossApplyOpen, false);

  const only = setup({ only: 'kiwoom' });
  only.store.setMeta({ applyOpen: true });
  // 토스가 이 서버에 없으면 켜지 못한다. 끄기는 언제나 된다
  const on = await only.post('/admin/apply/toss', { open: 'on' });
  assert.equal(on.status, 400);
  assert.ok((await on.text()).includes('토스증권이 이 서버에 연결되어 있지 않아 토스 신청을 켤 수 없습니다.'));
  assert.equal(only.store.meta().tossApplyOpen, false);
  only.store.setMeta({ tossApplyOpen: true }); // 예전에 켜 둔 값
  assert.match(await only.adminHtml(), /<td>토스증권<\/td><td><b>받지 않음<\/b> <span class="muted">\(토스증권 연결 없음\)<\/span>/);
  assert.equal((await only.post('/admin/apply/toss', { open: 'off' })).status, 303);
  assert.equal(only.store.meta().tossApplyOpen, false);
  assert.match(await setup().adminHtml(), /<td>토스증권<\/td><td><b>받지 않음<\/b> <span class="muted">\(신청 받기가 닫혀 있음, 토스 신청 스위치 꺼짐\)<\/span>/);
});

test('GET on the new admin routes changes nothing', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { token: true });
  const before = s.fileNow();
  for (const path of ['/admin/apply/toss', `/admin/users/${k.id}/broker`]) {
    assert.equal((await s.app.request(path, { headers: { 'cf-access-jwt-assertion': 'good' } })).status, 404, path);
    assert.equal((await s.post(path, path.endsWith('toss') ? { open: 'on' } : { broker: 'toss', mode: 'real' }, 'https://evil.test')).status, 403, path);
  }
  assert.equal(s.fileNow(), before);
});

// ── 관리 화면의 증권사 ─────────────────────────────────

test('the admin page shows each user\'s broker, its modes and permissions, a switch form to the other broker, one add form per broker, the broker of each application and of each order line', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { keyPin: keyFingerprint('KEY-1') });
  const { user: t } = s.user('toss');
  tossApplication(s, 'apply@example.com');
  const base = { at: new Date(T0).toISOString(), userId: k.id, userName: k.name, email: null, side: 'buy' as const, code: '005930', qty: 1, type: 'market' as const, price: null, outcome: 'accepted' as const, orderNo: '1', message: '' };
  s.orderLog.append({ ...base, mode: 'mock' }); // 옛 기록: broker 없음 = 키움
  s.orderLog.append({ ...base, userId: t.id, userName: t.name, mode: 'real', broker: 'toss' });
  const html = await s.adminHtml();

  const kc = cardOf(html, k.id);
  assert.ok(sectionOf(html, 'kiwoom').includes(`<tr id="user-${k.id}">`) && !sectionOf(html, 'toss').includes(`<tr id="user-${k.id}">`), 'in the table of their broker');
  assert.match(kc, /<option value="mock" selected>모의투자<\/option><option value="real">실전투자<\/option>/);
  assert.match(kc, /value="condition"/);
  assert.ok(kc.includes('키움 키 묶임'));
  assert.ok(kc.includes(`action="/admin/users/${k.id}/broker"><input type="hidden" name="broker" value="toss">`), 'a switch to Toss');
  assert.ok(kc.includes('<button>토스증권으로 바꾸기</button>'));

  const tc = cardOf(html, t.id);
  assert.ok(sectionOf(html, 'toss').includes(`<tr id="user-${t.id}">`) && !sectionOf(html, 'kiwoom').includes(`<tr id="user-${t.id}">`), 'in the table of their broker');
  assert.match(tc, /<select name="mode" form="edit-[^"]+"><option value="real" selected>실전투자<\/option><\/select>/, 'only the mode Toss offers');
  assert.doesNotMatch(tc, /value="condition"/, 'no condition on Toss');
  assert.ok(tc.includes('토스 키 안 묶임'));
  assert.ok(tc.includes('<button>키움증권으로 바꾸기</button>'));

  assert.ok(html.includes('<b>사용자 추가 (키움증권)</b>'));
  assert.ok(html.includes('<b>사용자 추가 (토스증권)</b>'));
  assert.ok(html.includes('<input type="hidden" name="broker" value="toss">'));

  const app = html.slice(html.indexOf('apply@example.com'));
  assert.match(app, /<td class="nw">토스증권<\/td>\s*<td class="nw">희망 실전투자/);
  assert.match(app.slice(0, app.indexOf('/reject"')), /<select name="mode"><option value="real" selected>실전투자<\/option><\/select>/);

  assert.ok(html.includes('<th>시각(KST)</th><th>증권사</th>'), 'the order log has a broker column');
  assert.match(html, /<td>키움<\/td>/);
  assert.match(html, /<td>토스<\/td>/);
});

test('the admin consent label follows the user\'s broker notice and counts a consent only for that broker', async () => {
  const s = setup();
  const { user: t } = s.user('toss');
  const { user: k } = s.user('kiwoom');
  const { user: wrongT } = s.user('toss');
  s.store.updateUser(wrongT.id, { consent: currentConsent() }); // 키움 고지에 한 동의 (broker 없음)
  const { user: wrongK } = s.user('kiwoom');
  s.store.updateUser(wrongK.id, { consent: tossConsent() });
  const { user: oldT } = s.user('toss');
  s.store.updateUser(oldT.id, { consent: { ...tossConsent(), version: '2000-01-01' } });
  const html = await s.adminHtml();
  assert.ok(cardOf(html, t.id).includes(`책임 고지 ${TOSS_NOTICE.items.length}개 항목`));
  assert.ok(!cardOf(html, t.id).includes('옛 판'));
  assert.ok(cardOf(html, k.id).includes(`책임 고지 ${NOTICE_ITEMS.length}개 항목`));
  for (const u of [wrongT, wrongK]) assert.ok(cardOf(html, u.id).includes('고지 동의 없음'), u.broker);
  assert.ok(cardOf(html, oldT.id).includes('옛 판이라 다시 동의가 필요합니다'));
});

// ── 증권사가 바뀐 뒤의 링크와 요청 ─────────────────────

test('a key link whose user is switched to another broker while the broker checks the key uses nothing, asks nothing more of the old broker, and says the broker changed', async () => {
  const s = setup();
  const { user: t } = s.user('toss');
  const raw = s.store.createLink('invite', { userId: t.id }, DAY);
  const gate = held();
  s.tossFake.gate = gate.promise;
  const answer = s.linkPost(`/l/${raw}`, { clientId: TOSS_ID, clientSecret: TOSS_SECRET });
  await until(() => s.tossFake.waiting === 1);
  assert.equal((await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).status, 200);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 410);
  assert.ok((await r.text()).includes(BROKER_CHANGED));
  assert.equal(s.tossFake.accountCalls, 0, 'the old broker is not asked for accounts');
  const after = s.store.getUser(t.id)!;
  assert.equal(after.tokenHash, null);
  assert.equal(after.broker, 'kiwoom');
  assert.deepEqual(s.drops, [`toss:${t.id}`, `kiwoom:${t.id}`, `toss:${t.id}`], 'the old broker forgets what the check left behind');
});

test('a consent link whose user is switched to another broker while the form is read records nothing and says the broker changed', async () => {
  const s = setup();
  const { user: t } = s.user('toss');
  s.store.updateUser(t.id, { consent: null });
  const raw = s.store.createLink('consent', { userId: t.id }, DAY);
  assert.ok((await (await s.app.request(`/l/${raw}`)).text()).includes('<title>중계 서버 고지 확인</title>'), 'the consent page is named after the server');
  // 본문을 둘로 나눠 보내고 둘째 조각을 붙잡는다. content-length 를 주면 bodyLimit 은 본문을 미리 읽지 않고, 링크 처리가 본문을 읽는 동안 기다린다
  const gate = held();
  let reading = false;
  let step = 0;
  const enc = new TextEncoder();
  const first = enc.encode('privacy=on&age=on&');
  const rest = enc.encode(new URLSearchParams(consentForm(TOSS_NOTICE.items) as Record<string, string>).toString());
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (step++ === 0) {
        ctrl.enqueue(first);
        return;
      }
      reading = true;
      await gate.promise;
      ctrl.enqueue(rest);
      ctrl.close();
    },
  });
  const answer = s.app.request(`/l/${raw}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded', 'content-length': String(first.length + rest.length), origin: ORIGIN, 'cf-connecting-ip': '198.51.100.9',
    },
    body,
    duplex: 'half',
  } as RequestInit);
  await until(() => reading);
  assert.equal((await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).status, 200);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 410);
  assert.ok((await r.text()).includes(BROKER_CHANGED));
  assert.equal(s.store.getUser(t.id)!.consent, null, 'no consent recorded');
});

test('an API request whose user is switched while the old broker proves the key gets the dead-key answer (401), and the old broker forgets the user again', async () => {
  const s = setup();
  const { user: t, token } = s.user('toss', { token: true });
  const gate = held();
  s.tossFake.gate = gate.promise;
  const answer = s.call(`Bearer ${token}.${b64(TOSS_ID)}.${b64(TOSS_SECRET)}`);
  await until(() => s.tossFake.waiting === 1);
  assert.equal((await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).status, 200);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { error: DEAD_KEY });
  assert.equal(s.store.getUser(t.id)!.keyPin, null, 'nothing bound');
  assert.equal(s.tossFake.accountCalls, 0);
  assert.deepEqual(s.drops, [`toss:${t.id}`, `kiwoom:${t.id}`, `toss:${t.id}`]);
});

test('a user who is really suspended while the broker proves the key still gets 403', async () => {
  const s = setup();
  const { user: t, token } = s.user('toss', { token: true });
  const gate = held();
  s.tossFake.gate = gate.promise;
  const answer = s.call(`Bearer ${token}.${b64(TOSS_ID)}.${b64(TOSS_SECRET)}`);
  await until(() => s.tossFake.waiting === 1);
  assert.equal((await s.post(`/admin/users/${t.id}/suspend`)).status, 303);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: '사용이 정지된 계정입니다. 운영자에게 문의하세요.' });
});

test('GET /me whose key the old broker refuses while the user is switched: the broker-mismatch branch forgets the user in the old broker too and answers 401', async () => {
  const s = setup();
  const { user: t, token } = s.user('toss', { token: true });
  const gate = held();
  s.tossFake.gate = gate.promise;
  const answer = s.call(`Bearer ${token}.${b64(TOSS_ID)}.${b64('s_made-up-wrong-secret')}`);
  await until(() => s.tossFake.waiting === 1);
  assert.equal((await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).status, 200);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { error: DEAD_KEY });
  // 바꾸기(옛·새), 묶기 실패 뒤(catch), 증권사가 다른 갈래 — 옛 증권사는 마지막 둘에서도 지운다
  assert.deepEqual(s.drops, [`toss:${t.id}`, `kiwoom:${t.id}`, `toss:${t.id}`, `toss:${t.id}`]);
});

// ── Fix round 1 ─────────────────────────────────────────

const REAL_FORM = '토스증권에는 모의투자가 없어, 바꾸면 이 계정으로 내는 주문은 모두 실제 주문입니다.';
const REAL_NOW = '모의투자에서 실전투자로 바뀌었습니다. 이제부터 이 계정으로 내는 주문은 모두 실제 주문입니다 (토스증권에는 모의투자가 없습니다).';
const SWITCH_FOOTER = '이 변경을 예상하지 못했다면 운영자에게 문의하세요 (help@example.com).';
const SHARED_FOOTER = '신청하지 않았다면 이 메일을 무시하세요.';

test('the From name of a mail is the recipient\'s relay server: 토스 중계 서버 for a Toss recipient, 키움 중계 서버 (as before) for a Kiwoom one', async () => {
  const bodies: { from: { name: string }; subject: string }[] = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ success: true });
  }) as typeof fetch;
  const send = cloudflareSender({ accountId: 'acc-made-up', apiToken: 'token-made-up', from: 'noreply@example.com', replyTo: null }, fakeFetch);
  const s = setup({ send });
  const toss = tossApplication(s, 't@example.com');
  assert.equal((await s.post(`/admin/applications/${toss}/approve`, { mode: 'real', perm: 'info' })).status, 200);
  const kiwoom = s.store.upsertApplication({
    email: 'k@example.com', name: '키움신청자', mode: 'mock', permissions: ['info'], reason: '테스트', consent: { ...currentConsent() },
  });
  s.store.confirmApplication(kiwoom.id);
  assert.equal((await s.post(`/admin/applications/${kiwoom.id}/approve`, { mode: 'mock', perm: 'info' })).status, 200);
  assert.deepEqual(bodies.map((b) => [b.subject, b.from.name]), [
    ['[토스 중계 서버] 신청 승인', '토스 중계 서버'],
    ['[키움 중계 서버] 신청 승인', '키움 중계 서버'],
  ]);
  assert.ok(!('senderName' in s.sent[1]), 'a Kiwoom mail message is the same object as before');

  // 이 서버에 증권사 목록이 없어도 (server.ts 의 자동 거절) 토스 신청자에게는 토스 이름으로
  tossApplication(s, 'old@example.com');
  s.clock.t += 31 * DAY;
  await purgeAndNotify({ store: s.store, mailer: s.mailer, publicOrigin: ORIGIN, operatorContact: CONTACT });
  const last = bodies.at(-1)!;
  assert.deepEqual([last.subject, last.from.name], ['[토스 중계 서버] 신청 결과', '토스 중계 서버']);
});

test('switching a mock user to Toss says out loud, on the form, the result page and in the mail, that every order is now a real order; a real user switched gets no such line', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { email: 'k@example.com', token: true });
  const card = cardOf(await s.adminHtml(), k.id);
  assert.ok(card.includes(REAL_FORM), 'the confirm text of the switch to Toss');
  const page = await (await s.post(`/admin/users/${k.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' })).text();
  assert.ok(page.includes(REAL_NOW), 'the result page');
  assert.ok(s.sent[0].text.includes(REAL_NOW), 'the mail');
  assert.ok(s.sent[0].text.indexOf(REAL_NOW) < s.sent[0].text.indexOf(`${ORIGIN}/l/`), 'before the link');

  const { user: real } = s.user('kiwoom', { email: 'r@example.com', mode: 'real', token: true });
  const page2 = await (await s.post(`/admin/users/${real.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' })).text();
  assert.ok(!page2.includes(REAL_NOW));
  assert.ok(!s.sent[1].text.includes(REAL_NOW));
  // 키움으로 바꾸는 폼에는 그 줄이 없다
  const { user: t } = s.user('toss');
  assert.ok(!cardOf(await s.adminHtml(), t.id).includes('모의투자가 없어'));
});

test('the switch mail ends with "contact the operator if you did not expect this", not the shared footer; other mails keep their footer', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { email: 'k@example.com', token: true });
  await s.post(`/admin/users/${k.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' });
  const m = s.sent[0];
  assert.ok(m.text.endsWith(SWITCH_FOOTER));
  assert.ok(!m.text.includes(SHARED_FOOTER));
  assert.ok(m.html.endsWith(`<p>${SWITCH_FOOTER}</p>`));
  await s.post(`/admin/users/${k.id}/consent-mail`);
  assert.ok(s.sent[1].text.endsWith(SHARED_FOOTER), 'the consent mail keeps the shared footer');
});

test('a Toss user\'s consent mail names the Toss relay server', async () => {
  const s = setup();
  const { user: t } = s.user('toss', { email: 't@example.com', token: true });
  assert.equal((await s.post(`/admin/users/${t.id}/consent-mail`)).status, 200);
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 고지 확인 요청');
});

test('when the broker is not on this server, mails still name the user\'s own relay server, from a fixed short name per broker id', async () => {
  assert.deepEqual(BROKER_SHORT_NAMES, { kiwoom: '키움', toss: '토스' });
  const both = setup();
  for (const id of ['kiwoom', 'toss'] as const) assert.equal(both.brokers[id]!.shortName, BROKER_SHORT_NAMES[id], id);

  const s = setup({ only: 'kiwoom' });
  const stray = tossApplication(s, 'stray@example.com');
  assert.equal((await s.post(`/admin/applications/${stray}/reject`)).status, 200);
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 신청 결과');
  assert.ok(s.sent[0].text.startsWith('토스 중계 서버 사용 신청이 거절되었고, 신청 내용은 지웠습니다.'));
});

test('a key link whose user is switched while the old broker lists the accounts uses nothing and says the broker changed', async () => {
  const s = setup();
  const { user: t } = s.user('toss');
  const raw = s.store.createLink('invite', { userId: t.id }, DAY);
  const gate = held();
  s.tossFake.accountsGate = gate.promise;
  const answer = s.linkPost(`/l/${raw}`, { clientId: TOSS_ID, clientSecret: TOSS_SECRET });
  await until(() => s.tossFake.accountsWaiting === 1);
  assert.equal((await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).status, 200);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 410);
  assert.ok((await r.text()).includes(BROKER_CHANGED));
  assert.equal(s.store.getUser(t.id)!.tokenHash, null);
  assert.deepEqual(s.drops, [`toss:${t.id}`, `kiwoom:${t.id}`, `toss:${t.id}`]);
});

test('a key link whose user is switched while the old broker refuses the account list also says the broker changed', async () => {
  const s = setup();
  const { user: t } = s.user('toss');
  const raw = s.store.createLink('invite', { userId: t.id }, DAY);
  const gate = held();
  s.tossFake.accountsGate = gate.promise;
  s.tossFake.accountsFail = true;
  const answer = s.linkPost(`/l/${raw}`, { clientId: TOSS_ID, clientSecret: TOSS_SECRET });
  await until(() => s.tossFake.accountsWaiting === 1);
  assert.equal((await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).status, 200);
  gate.release();
  const r = await answer;
  assert.equal(r.status, 410);
  assert.ok((await r.text()).includes(BROKER_CHANGED));
  assert.deepEqual(s.drops, [`toss:${t.id}`, `kiwoom:${t.id}`, `toss:${t.id}`]);
});

// ── Follow-up ───────────────────────────────────────────

const LEFT_KIWOOM = '키움증권에 이미 낸 주문과 예약 주문은 그대로 남아 있고, 이제 이 서버로는 취소할 수 없습니다. 키움증권 앱에서 직접 확인하고 취소하세요.';
const LEFT_TOSS = '토스증권에 이미 낸 주문과 예약 주문은 그대로 남아 있고, 이제 이 서버로는 취소할 수 없습니다. 토스증권 앱에서 직접 확인하고 취소하세요.';

test('on a server without Toss the admin page has no button to turn Toss applications on (the off button stays while the stored switch is on), and a broker not on this server is named by its short name, not its id', async () => {
  const s = setup({ only: 'kiwoom' });
  let html = await s.adminHtml();
  assert.ok(!html.includes('토스 신청 받기 켜기'));
  assert.ok(!html.includes('action="/admin/apply/toss"'));
  assert.ok((await setup().adminHtml()).includes('<input type="hidden" name="open" value="on"><button>토스 신청 받기 켜기</button>'), 'with Toss here the on button shows');
  s.store.setMeta({ tossApplyOpen: true });
  assert.ok((await s.adminHtml()).includes('<input type="hidden" name="open" value="off"><button>토스 신청 받기 끄기</button>'));

  const { user: t } = s.user('toss', { email: 't@example.com', token: true });
  tossApplication(s, 'stray@example.com');
  s.orderLog.append({
    at: new Date(T0).toISOString(), userId: t.id, userName: t.name, email: t.email, mode: 'real', broker: 'toss',
    side: 'buy', code: '005930', qty: 1, type: 'market', price: null, outcome: 'accepted', orderNo: '1', message: '',
  });
  html = await s.adminHtml();
  assert.ok(html.includes('<b class="warn">토스 (이 서버에 없음)</b>'), 'user card and application');
  assert.ok(!html.includes('toss (이 서버에 없음)'));
  assert.ok(cardOf(html, t.id).includes('토스 키 안 묶임'));
  assert.ok(html.includes(`<td>토스</td><td><a href="/admin/users/${t.id}/orders">${t.name}</a></td>`), 'order table');
  const invite = await s.post(`/admin/users/${t.id}/invite`);
  assert.equal(invite.status, 400);
  assert.ok((await invite.text()).includes('이 서버에 연결되지 않은 증권사(토스)입니다.'));
  const page = await (await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).text();
  assert.ok(page.includes('님의 증권사를 토스에서 키움증권으로 바꿨습니다.'));
});

test('switching says that orders and reservations already placed at the old broker stay there and must be checked and cancelled in its own app: on the form (always), the result page and the mail', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom', { email: 'k@example.com', mode: 'real', token: true });
  const { user: t } = s.user('toss');
  const html = await s.adminHtml();
  assert.ok(cardOf(html, k.id).includes(LEFT_KIWOOM), 'form of a Kiwoom user');
  assert.ok(cardOf(html, t.id).includes(LEFT_TOSS), 'form of a Toss user');
  const page = await (await s.post(`/admin/users/${k.id}/broker`, { broker: 'toss', mode: 'real', confirm: 'on' })).text();
  assert.ok(page.includes(LEFT_KIWOOM), 'the result page');
  assert.ok(s.sent[0].text.includes(LEFT_KIWOOM), 'the mail');
  assert.ok(s.sent[0].text.indexOf(LEFT_KIWOOM) < s.sent[0].text.indexOf(`${ORIGIN}/l/`), 'before the link');
  // 메일이 없는 사용자: 결과 화면에는 그래도 있다
  const page2 = await (await s.post(`/admin/users/${t.id}/broker`, { broker: 'kiwoom', mode: 'mock', confirm: 'on' })).text();
  assert.ok(page2.includes(LEFT_TOSS));
});

// ── 증권사별 사용자 구역, 사용자별 주문 기록 ─────────────

function logLine(u: User, broker: 'kiwoom' | 'toss', orderNo: string, outcome: OrderEntry['outcome'] = 'accepted', at = T0): OrderEntry {
  return {
    at: new Date(at).toISOString(), userId: u.id, userName: u.name, email: u.email, mode: u.mode, broker,
    side: 'buy', code: '005930', qty: 1, type: 'market', price: null, outcome, orderNo, message: '',
  };
}

function sectionOf(html: string, id: string): string {
  const start = html.indexOf(`<section id="broker-${id}">`);
  assert.ok(start >= 0, `section of ${id}`);
  return html.slice(start, html.indexOf('</section>', start));
}

const adminGet = (s: ReturnType<typeof setup>, path: string, jwt = 'good') => s.app.request(path, { headers: { 'cf-access-jwt-assertion': jwt } });

test('the admin page puts each user under their broker, with the count, the add form of that broker at the end, and links to the sections', async () => {
  const s = setup();
  const { user: k1 } = s.user('kiwoom');
  const { user: k2 } = s.user('kiwoom');
  const { user: t1 } = s.user('toss');
  s.store.updateUser(k2.id, { status: 'suspended' });
  const html = await s.adminHtml();
  assert.ok(html.includes('<h2>사용자 (전체 3명)</h2>'));
  assert.ok(html.includes('<a href="#broker-kiwoom">키움증권 사용자 2명</a> · <a href="#broker-toss">토스증권 사용자 1명</a> · <a href="#orders">주문 기록</a>'));
  const kiwoom = sectionOf(html, 'kiwoom');
  const toss = sectionOf(html, 'toss');
  assert.ok(html.indexOf('<section id="broker-kiwoom">') < html.indexOf('<section id="broker-toss">'));
  assert.ok(kiwoom.includes('<h3>키움증권<span class="muted">사용자 2명 (정지 1명)</span></h3>'));
  assert.ok(toss.includes('<h3>토스증권<span class="muted">사용자 1명</span></h3>'));
  for (const u of [k1, k2]) {
    assert.ok(kiwoom.includes(`action="/admin/users/${u.id}"`), 'a Kiwoom user under Kiwoom');
    assert.ok(!toss.includes(`action="/admin/users/${u.id}"`), 'not under Toss');
  }
  assert.ok(toss.includes(`action="/admin/users/${t1.id}"`) && !kiwoom.includes(`action="/admin/users/${t1.id}"`), 'the Toss user under Toss only');
  assert.ok(kiwoom.includes('<b>사용자 추가 (키움증권)</b>') && !kiwoom.includes('<b>사용자 추가 (토스증권)</b>'));
  assert.ok(toss.includes('<b>사용자 추가 (토스증권)</b>') && !toss.includes('<b>사용자 추가 (키움증권)</b>'));
  assert.ok(kiwoom.lastIndexOf('action="/admin/users/') < kiwoom.indexOf('<b>사용자 추가 (키움증권)</b>'), 'the add form comes after the cards');
});

test('a broker with no user still has its section and add form; a broker not on this server has a section only while it has users, and no add form', async () => {
  const both = await setup().adminHtml();
  assert.ok(both.includes('<h2>사용자 (전체 0명)</h2>'));
  for (const id of ['kiwoom', 'toss']) assert.ok(sectionOf(both, id).includes('이 증권사의 사용자가 없습니다.'), id);
  assert.ok(sectionOf(both, 'toss').includes('<b>사용자 추가 (토스증권)</b>'));

  const only = setup({ only: 'kiwoom' });
  assert.ok(!(await only.adminHtml()).includes('id="broker-toss"'), 'no Toss section without Toss users');
  const stray = only.user('toss').user;
  const html = await only.adminHtml();
  const toss = sectionOf(html, 'toss');
  assert.ok(toss.includes('<h3><b class="warn">토스 (이 서버에 없음)</b><span class="muted">사용자 1명</span></h3>'));
  assert.ok(toss.includes(`action="/admin/users/${stray.id}"`));
  assert.ok(!html.includes('사용자 추가 (토스증권)'), 'no Toss add form on a server without Toss');
  assert.ok(html.includes('<a href="#broker-toss">토스 사용자 1명</a>'));
});

test('each user has their own order log page: only their lines, both brokers of a switched user, the count on the card, and the name in the all-users table links to it', async () => {
  const s = setup();
  const { user: a } = s.user('kiwoom', { email: 'a@example.com' });
  const { user: b } = s.user('kiwoom', { email: 'b@example.com' });
  s.orderLog.append(logLine(a, 'kiwoom', 'A-1'));
  s.orderLog.append(logLine(b, 'kiwoom', 'B-1'));
  s.orderLog.append(logLine(a, 'toss', 'A-2', 'unknown', T0 + 60_000));
  s.orderLog.append(logLine(a, 'toss', 'A-3', 'rejected', T0 + 120_000));

  const admin = await s.adminHtml();
  assert.ok(cardOf(admin, a.id).includes(`<a href="/admin/users/${a.id}/orders">주문 기록 3건</a>`));
  assert.ok(cardOf(admin, b.id).includes(`<a href="/admin/users/${b.id}/orders">주문 기록 1건</a>`));
  assert.ok(admin.includes('<h2 id="orders">주문 기록 (모든 사용자, 최근 100건)</h2>'));
  assert.ok(admin.includes(`<td><a href="/admin/users/${b.id}/orders">${b.name}</a></td><td>b@example.com</td>`));

  const r = await adminGet(s, `/admin/users/${a.id}/orders`);
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.ok(page.includes(`<title>주문 기록: ${a.name}</title>`));
  assert.ok(page.includes('메일 a@example.com · 키움증권 · 모의투자'));
  assert.ok(page.includes('전체 3건 · 접수 1건 · 거절 1건 · <b class="warn">확인 필요 1건</b>'));
  for (const no of ['A-1', 'A-2', 'A-3']) assert.ok(page.includes(`<td class="no">${no}</td>`), no);
  assert.ok(!page.includes('B-1') && !page.includes('b@example.com'), "none of the other user's lines");
  assert.ok(page.indexOf('A-3') < page.indexOf('A-2') && page.indexOf('A-2') < page.indexOf('A-1'), 'newest first');
  assert.ok(page.includes('<td>키움</td>') && page.includes('<td>토스</td>'), 'the lines of both brokers');
  assert.ok(!page.includes('<th>사용자</th>'), 'no user column on a one-user page');
  assert.ok(page.includes('<a href="/admin">관리 화면으로 돌아가기</a>'));

  const other = await (await adminGet(s, `/admin/users/${b.id}/orders`)).text();
  assert.ok(other.includes('B-1') && !other.includes('A-1'));
  assert.ok(other.includes('전체 1건 · 접수 1건 · 거절 0건 · 확인 필요 0건'));
});

test('the order log page of a user needs the admin login, answers 404 for an id with no user and no lines, and still shows the lines of a deleted user', async () => {
  const s = setup();
  const { user: a } = s.user('kiwoom', { email: 'a@example.com' });
  const { user: quiet } = s.user('kiwoom');
  s.orderLog.append(logLine(a, 'kiwoom', 'A-1'));
  assert.equal((await adminGet(s, `/admin/users/${a.id}/orders`, 'bad')).status, 403);
  assert.equal((await s.app.request(`/admin/users/${a.id}/orders`)).status, 403);
  assert.equal((await adminGet(s, '/admin/users/nope/orders')).status, 404);

  const none = await adminGet(s, `/admin/users/${quiet.id}/orders`);
  assert.equal(none.status, 200);
  const empty = await none.text();
  assert.ok(empty.includes('전체 0건') && empty.includes('아직 주문이 없습니다.'));

  assert.equal((await s.post(`/admin/users/${a.id}/delete`, { confirm: 'on' })).status, 303);
  const gone = await adminGet(s, `/admin/users/${a.id}/orders`);
  assert.equal(gone.status, 200);
  const page = await gone.text();
  assert.ok(page.includes(`<h1>주문 기록: ${a.name}</h1>`), 'the name comes from the lines');
  assert.ok(page.includes('<b class="warn">삭제된 사용자입니다.</b>') && page.includes('<td class="no">A-1</td>'));
});

test('OrderLog.forUser gives the newest lines of one user up to the limit with the total, and both readers skip a line that cannot be read', () => {
  const s = setup();
  const { user: a } = s.user('kiwoom');
  const { user: b } = s.user('kiwoom');
  for (let i = 1; i <= 5; i++) s.orderLog.append(logLine(a, 'kiwoom', `A-${i}`, 'accepted', T0 + i));
  appendFileSync(s.ordersFile, 'not json\n');
  s.orderLog.append(logLine(b, 'kiwoom', 'B-1'));
  const { orders, total } = s.orderLog.forUser(a.id, 2);
  assert.deepEqual(orders.map((o) => o.orderNo), ['A-5', 'A-4']);
  assert.equal(total, 5);
  assert.deepEqual(s.orderLog.forUser('nobody', 10), { orders: [], total: 0 });
  assert.deepEqual([...s.orderLog.countsByUser()].sort(), [[a.id, 5], [b.id, 1]].sort());
});

test('a user page that shows fewer lines than the user has says how many of the total it shows', async () => {
  const s = setup();
  const { user: a } = s.user('kiwoom');
  for (let i = 0; i < 501; i++) s.orderLog.append(logLine(a, 'kiwoom', `N-${i}`, 'accepted', T0 + i));
  const page = await (await adminGet(s, `/admin/users/${a.id}/orders`)).text();
  assert.ok(page.includes('전체 501건 중 최근 500건'));
  assert.ok(page.includes('<td class="no">N-500</td>') && !page.includes('<td class="no">N-0</td>'), 'the oldest line is the one left out');
});

// ── 증권사가 늘어도 같은 모양: 화면의 증권사 표시 ─────────

test('on a server with more than one broker the key, consent and application-received pages are named after the server and say which broker they are for; on a Kiwoom-only server they are as before', async () => {
  const s = setup();
  const k = s.store.createUser({ name: '키움사람', mode: 'mock', permissions: ['info'], broker: 'kiwoom' });
  const keyPage = await (await s.app.request(`/l/${s.store.createLink('invite', { userId: k.id }, DAY)}`)).text();
  assert.ok(keyPage.includes('<title>중계 서버 통합 키 만들기</title>'));
  assert.ok(keyPage.includes('<p class="broker-tag">증권사: 키움증권</p><h1>'));
  const consent = await (await s.app.request(`/l/${s.store.createLink('consent', { userId: k.id }, DAY)}`)).text();
  assert.ok(consent.includes('<title>중계 서버 고지 확인</title>') && consent.includes('<p class="broker-tag">증권사: 키움증권</p><h1>'));
  const { user: t } = s.user('toss');
  s.store.updateUser(t.id, { consent: null });
  const tossConsentPage = await (await s.app.request(`/l/${s.store.createLink('consent', { userId: t.id }, DAY)}`)).text();
  assert.ok(tossConsentPage.includes('<p class="broker-tag">증권사: 토스증권</p><h1>'));

  const only = setup({ only: 'kiwoom' });
  const k2 = only.store.createUser({ name: '키움사람', mode: 'mock', permissions: ['info'], broker: 'kiwoom' });
  const oldKey = await (await only.app.request(`/l/${only.store.createLink('invite', { userId: k2.id }, DAY)}`)).text();
  assert.ok(oldKey.includes('<title>키움 중계 서버 통합 키 만들기</title>'));
  const oldConsent = await (await only.app.request(`/l/${only.store.createLink('consent', { userId: k2.id }, DAY)}`)).text();
  assert.ok(oldConsent.includes('<title>키움 중계 서버 고지 확인</title>'));
  for (const html of [oldKey, oldConsent]) assert.ok(!html.includes('class="broker-tag"'), 'no broker mark with one broker');
});

test('the broker switch forms of a user row are folded under "더 보기" with a line that names the other brokers, and a server with one broker has no such line', async () => {
  const s = setup();
  const { user: k } = s.user('kiwoom');
  const row = cardOf(await s.adminHtml(), k.id);
  const fold = row.indexOf('<details><summary>더 보기</summary>');
  assert.ok(fold >= 0, 'the fold');
  const line = row.indexOf('증권사 바꾸기 (토스증권)');
  const form = row.indexOf(`action="/admin/users/${k.id}/broker"`);
  assert.ok(line > fold && form > line && form < row.indexOf('</details>'), 'the line and the switch form are inside the fold');
  const only = setup({ only: 'kiwoom' });
  const { user: k2 } = only.user('kiwoom');
  const alone = cardOf(await only.adminHtml(), k2.id);
  assert.ok(!alone.includes('증권사 바꾸기') && !alone.includes('/broker"'));
});
