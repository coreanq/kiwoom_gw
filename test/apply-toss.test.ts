/**
 * 공개 신청서의 증권사 고르기 (Task 6): 토스 신청 스위치(meta.tossApplyOpen), 고른 증권사의 고지·모드·권한, 신청 메일의 이름.
 * 토스 신청이 닫혀 있으면(기본) /apply 는 키움만 있는 서버와 글자 하나 다르지 않다.
 * 토스는 부르지 않는다 (신청에는 증권사 호출이 없다). 키는 쓰지 않는다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type ApplicationInput } from '../src/store.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp, type Deps } from '../src/app.ts';
import { Mailer, type MailMessage } from '../src/mailer.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TOSS_GAPS_MS, TossClient, type TossGroup } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import { TOSS_NOTICE } from '../src/brokers/toss/notice.ts';
import type { Brokers } from '../src/brokers/types.ts';
import { purgeAndNotify } from '../src/link-mail.ts';
import { NOTICE_ITEMS, NOTICE_VERSION } from '../src/notice.ts';
import { esc } from '../src/pages.ts';
import { ENDPOINTS, FakeKiwoom, tossConsent } from './helpers.ts';

const ORIGIN = 'https://gw.test';
const CONTACT = 'help@example.com';
/** KST 로 2026-12-15 12:00:00 */
const T0 = Date.UTC(2026, 11, 15, 3, 0, 0);
const DAY = 86_400_000;
const NO_GAPS = Object.fromEntries(Object.keys(TOSS_GAPS_MS).map((g) => [g, 0])) as Record<TossGroup, number>;
const TOSS_CLOSED = '지금은 고른 증권사의 신청을 받지 않습니다.';

type Form = Record<string, string | string[]>;

interface Opts {
  /** 토스 신청 스위치 */
  toss?: boolean;
  /** kiwoom: 토스가 이 서버에 없다 */
  only?: 'kiwoom';
  /** Turnstile 확인 중에 할 일 (마지막 await 사이) */
  duringTurnstile?: () => void;
}

function setup(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-apply-toss-'));
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new Store(join(dir, 'users.json'), now);
  store.setMeta({ applyOpen: true, tossApplyOpen: o.toss ?? false });
  const sent: MailMessage[] = [];
  const mailer = new Mailer({
    file: join(dir, 'mail.json'), send: async (m) => { sent.push(m); return { ok: true, status: 200 }; }, now,
    budget: { confirm: 50, recover: 20, admin: 30, monthly: 2700 },
  });
  const turnstile: string[] = [];
  const kiwoom = kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, new FakeKiwoom().fetch), now });
  const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: async () => assert.fail('no Toss call'), gapsMs: NO_GAPS, now }), now });
  const brokers: Brokers = o.only === 'kiwoom' ? { kiwoom } : { kiwoom, toss };
  const deps: Deps = {
    store, brokers, orderLog: new OrderLog(join(dir, 'orders.jsonl')),
    admin: { verify: async () => null },
    site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
    now, mailer,
    verifyTurnstile: async (token) => {
      turnstile.push(token);
      o.duringTurnstile?.();
      return token === 'pass';
    },
    turnstileSiteKey: 'site-key-test',
    hasMailDomain: async () => true,
    operatorContact: CONTACT,
  };
  const app = createApp(deps);
  let ip = 0;
  const post = async (path: string, form: Form = {}) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
    const r = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, 'cf-connecting-ip': `198.51.100.${++ip}` },
      body,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    return r;
  };
  const page = async (path: string) => (await app.request(path)).text();
  return { store, clock, sent, mailer, turnstile, brokers, app, post, page };
}

/** 그 증권사의 고지 항목 전부와 개인정보·나이 체크가 있는 신청서 */
function applyForm(email: string, broker: 'kiwoom' | 'toss' | null, over: Form = {}): Form {
  const items = broker === 'toss' ? TOSS_NOTICE.items : NOTICE_ITEMS;
  const form: Form = {
    email, name: '홍길동', mode: broker === 'toss' ? 'real' : 'mock', perm: ['info', 'balance'], reason: '토스 계좌를 보려고',
    privacy: 'on', age: 'on', 'cf-turnstile-response': 'pass',
  };
  if (broker) form.broker = broker;
  for (const n of items) form[`notice_${n.id}`] = 'on';
  return { ...form, ...over };
}

function tokenIn(m: MailMessage): string | null {
  const x = new RegExp(`${ORIGIN}/l/([A-Za-z0-9_-]+)`).exec(m.text);
  return x ? x[1] : null;
}

function tossInput(email: string): ApplicationInput {
  return {
    email, name: '토스신청자', mode: 'real', permissions: ['info'], reason: '테스트', broker: 'toss',
    consent: { ...tossConsent(), at: new Date(T0).toISOString() },
  };
}

// ── 닫혀 있을 때 (기본) ────────────────────────────────

test('on a Kiwoom-only server /apply is the Kiwoom form with no broker block, whatever the stored Toss switch says', async () => {
  const kiwoomOnly = await setup({ only: 'kiwoom' }).page('/apply');
  assert.ok(kiwoomOnly.includes('<title>키움 중계 서버 사용 신청</title>'));
  assert.ok(kiwoomOnly.includes('<h1>키움 중계 서버 사용 신청</h1>'));
  assert.ok(kiwoomOnly.includes('<button>신청하기</button>'));
  assert.ok(!kiwoomOnly.includes('토스') && !kiwoomOnly.includes('name="broker"') && !kiwoomOnly.includes('신청할 증권사'), 'no broker block, no Toss word');
  const stored = setup({ only: 'kiwoom', toss: true });
  for (const path of ['/apply', '/apply?broker=toss']) assert.equal(await stored.page(path), kiwoomOnly, path);
});

test('with both brokers on the server and Toss applications closed, /apply is named after the server, says it is the Kiwoom form and shows Toss as closed', async () => {
  const s = setup();
  const closed = await s.page('/apply');
  assert.ok(closed.includes('<title>중계 서버 사용 신청</title>'));
  assert.ok(closed.includes('<h1>중계 서버 사용 신청</h1>'));
  assert.ok(!closed.includes('키움 중계 서버 사용 신청'));
  assert.ok(closed.includes('<legend>신청할 증권사</legend>'));
  assert.ok(closed.includes('<span class="on" aria-current="true">키움증권<small>선택됨: 이 신청서</small></span>'), 'the chosen broker');
  assert.ok(closed.includes('<span class="off">토스증권<small>지금은 신청을 받지 않습니다</small></span>'), 'Toss shown as closed');
  assert.ok(!closed.includes('broker=toss'), 'no link to a Toss form');
  assert.ok(closed.includes('이 신청서는 <b>키움증권</b> 신청서입니다. 지금은 키움증권 신청만 받습니다.'));
  assert.ok(closed.includes('<input type="hidden" name="broker" value="kiwoom">'));
  assert.ok(closed.includes('<button>키움증권으로 신청하기</button>'));
  for (const n of NOTICE_ITEMS) assert.ok(closed.includes(`name="notice_${n.id}"`), n.id);
  assert.equal(await s.page('/apply?broker=toss'), closed, 'asking for the Toss form gives the Kiwoom form');
});

test('a Toss application while Toss applications are closed, or while Toss is not on this server, is refused before the address is looked at; nothing is stored or mailed', async () => {
  for (const s of [setup(), setup({ only: 'kiwoom', toss: true })]) {
    const r = await s.post('/apply', applyForm('t@example.com', 'toss'));
    assert.equal(r.status, 503);
    assert.ok((await r.text()).includes(TOSS_CLOSED));
    assert.equal(s.store.listApplications().length, 0);
    assert.equal(s.sent.length, 0);
    assert.equal(s.turnstile.length, 0, 'refused before Turnstile and the address');
  }
});

test('a Toss application is refused when the Toss switch closes during the last await, and nothing is stored', async () => {
  let store!: Store;
  const s = setup({ toss: true, duringTurnstile: () => store.setMeta({ tossApplyOpen: false }) });
  store = s.store;
  const r = await s.post('/apply', applyForm('t@example.com', 'toss'));
  assert.equal(r.status, 503);
  assert.ok((await r.text()).includes(TOSS_CLOSED));
  assert.equal(s.store.listApplications().length, 0);
  assert.equal(s.sent.length, 0);
});

test('a Kiwoom application without a broker field still goes through while Toss is closed, and an unknown broker value is refused', async () => {
  const s = setup();
  assert.equal((await s.post('/apply', applyForm('k@example.com', null))).status, 303);
  assert.equal(s.store.findApplicationByEmail('k@example.com')?.broker, 'kiwoom');
  const bad = await s.post('/apply', applyForm('x@example.com', null, { broker: 'samsung' }));
  assert.equal(bad.status, 400);
  assert.ok((await bad.text()).includes('신청할 증권사를 고르세요.'));
  assert.equal(s.store.findApplicationByEmail('x@example.com'), undefined);
});

// ── 열려 있을 때 ──────────────────────────────────────

test('with Toss applications open, /apply offers the broker choice and shows the Kiwoom form; ?broker=toss shows the Toss form', async () => {
  const s = setup({ toss: true });
  const kiwoom = await s.page('/apply');
  assert.ok(kiwoom.includes('<title>중계 서버 사용 신청</title>'));
  assert.ok(kiwoom.includes('<span class="on" aria-current="true">키움증권<small>선택됨: 이 신청서</small></span>'), 'Kiwoom is the chosen one');
  assert.ok(kiwoom.includes('<a href="/apply?broker=toss">토스증권<small>이 증권사로 바꾸기</small></a>'), 'a way to the Toss form');
  assert.ok(kiwoom.includes('이 신청서는 <b>키움증권</b> 신청서입니다.'));
  assert.ok(kiwoom.includes('<button>키움증권으로 신청하기</button>'));
  assert.ok(kiwoom.includes('<input type="hidden" name="broker" value="kiwoom">'));
  for (const n of NOTICE_ITEMS) assert.ok(kiwoom.includes(`name="notice_${n.id}"`), n.id);
  assert.match(kiwoom, /name="mode" value="mock" checked/);
  assert.match(kiwoom, /name="mode" value="real"/);
  assert.match(kiwoom, /name="perm" value="condition"/);

  const toss = await s.page('/apply?broker=toss');
  assert.ok(toss.includes('<title>중계 서버 사용 신청</title>'));
  assert.ok(toss.includes('<h1>중계 서버 사용 신청</h1>'));
  assert.ok(toss.includes('<span class="on" aria-current="true">토스증권<small>선택됨: 이 신청서</small></span>'), 'Toss is the chosen one');
  assert.ok(toss.includes('<a href="/apply">키움증권<small>이 증권사로 바꾸기</small></a>'), 'a way back to the Kiwoom form');
  assert.ok(toss.includes('이 신청서는 <b>토스증권</b> 신청서입니다.'));
  assert.ok(toss.includes('<button>토스증권으로 신청하기</button>'));
  assert.ok(toss.includes('<input type="hidden" name="broker" value="toss">'));
  for (const n of TOSS_NOTICE.items) {
    assert.ok(toss.includes(`name="notice_${n.id}"`), n.id);
    assert.ok(toss.includes(esc(n.text)), n.id);
  }
  assert.ok(!toss.includes('name="notice_mock-first"'), 'not the Kiwoom notice');
  assert.match(toss, /name="mode" value="real" checked/, 'the one mode Toss offers, chosen');
  assert.doesNotMatch(toss, /value="mock"/, 'no mock trading on Toss');
  assert.doesNotMatch(toss, /value="condition"/, 'no condition permission on Toss');
  assert.match(toss, /name="perm" value="info" checked/);
});

test('a Toss application stores broker toss, real mode, the Toss consent and only Toss permissions, and its confirm mail names the Toss relay server', async () => {
  const s = setup({ toss: true });
  const r = await s.post('/apply', applyForm(' T@Example.com ', 'toss', { perm: ['info', 'buy', 'condition', 'hack'] }));
  assert.equal(r.status, 303);
  const a = s.store.findApplicationByEmail('t@example.com')!;
  assert.equal(a.broker, 'toss');
  assert.equal(a.mode, 'real');
  assert.deepEqual(a.permissions, ['info', 'buy']);
  assert.deepEqual(a.consent, { version: TOSS_NOTICE.version, at: new Date(T0).toISOString(), broker: 'toss' });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 신청 확인');
  assert.ok(s.sent[0].text.startsWith('토스 중계 서버 사용 신청을 확인하려면 아래 링크를 여세요.'));
  assert.equal(s.store.peekLink(tokenIn(s.sent[0])!)?.application?.id, a.id);

  // 키움을 고른 신청은 키움 그대로
  assert.equal((await s.post('/apply', applyForm('k@example.com', 'kiwoom', { mode: 'real' }))).status, 303);
  const k = s.store.findApplicationByEmail('k@example.com')!;
  assert.equal(k.broker, 'kiwoom');
  assert.deepEqual(k.consent, { version: NOTICE_VERSION, at: new Date(T0).toISOString(), broker: 'kiwoom' });
  assert.equal(s.sent[1].subject, '[키움 중계 서버] 신청 확인');
});

test('a Toss application with mock mode or with the Kiwoom notice ticked is refused with the Toss form again, and nothing is stored', async () => {
  const s = setup({ toss: true });
  const mock = await s.post('/apply', applyForm('t@example.com', 'toss', { mode: 'mock' }));
  assert.equal(mock.status, 400);
  const html = await mock.text();
  assert.ok(html.includes('희망 모드를 고르세요.'));
  assert.ok(html.includes('<button>토스증권으로 신청하기</button>'), 'the Toss form again');
  assert.ok(html.includes('value="t@example.com"'));

  const kiwoomNotice: Form = { ...applyForm('t@example.com', 'toss') };
  for (const n of TOSS_NOTICE.items) delete kiwoomNotice[`notice_${n.id}`];
  for (const n of NOTICE_ITEMS) kiwoomNotice[`notice_${n.id}`] = 'on';
  const r = await s.post('/apply', kiwoomNotice);
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes('책임 고지의 모든 항목을 확인해야 신청할 수 있습니다.'));
  assert.equal(s.store.listApplications().length, 0);
  assert.equal(s.sent.length, 0);
});

test('a confirmed Toss application shows the Toss steps; /recover keeps an unconfirmed Toss application as Toss and names it', async () => {
  const s = setup({ toss: true });
  await s.post('/apply', applyForm('t@example.com', 'toss'));
  s.clock.t += 11 * 60_000;
  await s.post('/recover', { email: 't@example.com', purpose: 'reissue', 'cf-turnstile-response': 'pass' });
  assert.equal(s.store.findApplicationByEmail('t@example.com')?.broker, 'toss', '/recover saves the same content, broker included');
  assert.deepEqual(s.store.findApplicationByEmail('t@example.com')?.consent.broker, 'toss');
  assert.equal(s.sent[1].subject, '[토스 중계 서버] 신청 확인');

  const confirmed = await (await s.post(`/l/${tokenIn(s.sent[1])!}`)).text();
  assert.ok(confirmed.includes('토스증권 WTS'), 'the Toss steps while waiting');
  assert.ok(!confirmed.includes('영웅문'));

  // 확인을 마친 신청에 다시 신청하면 그 신청의 증권사 이름으로
  s.clock.t += 11 * 60_000;
  await s.post('/apply', applyForm('t@example.com', 'toss'));
  assert.equal(s.sent[2].subject, '[토스 중계 서버] 신청 확인 중');
});

test('mails to an existing Toss user or a Toss applicant name the Toss relay server: reissue, stop, suspended, auto-reject', async () => {
  const s = setup({ toss: true });
  const active = s.store.createUser({ name: 'a', mode: 'real', permissions: ['info'], broker: 'toss' });
  s.store.updateUser(active.id, { email: 'a@example.com' });
  s.store.issueToken(active.id);
  await s.post('/recover', { email: 'a@example.com', purpose: 'reissue', 'cf-turnstile-response': 'pass' });
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 통합 키 다시 받기');
  assert.ok(s.sent[0].text.startsWith('아래 링크에서 토스증권 키를 다시 넣으면'));
  s.clock.t += 11 * 60_000;
  await s.post('/recover', { email: 'a@example.com', purpose: 'stop', 'cf-turnstile-response': 'pass' });
  assert.equal(s.sent[1].subject, '[토스 중계 서버] 사용 중단 요청');
  s.store.updateUser(active.id, { status: 'suspended' });
  s.clock.t += 11 * 60_000;
  await s.post('/recover', { email: 'a@example.com', purpose: 'reissue', 'cf-turnstile-response': 'pass' });
  assert.equal(s.sent[2].subject, '[토스 중계 서버] 계정 안내');

  const old = s.store.upsertApplication(tossInput('old@example.com'));
  s.store.confirmApplication(old.id);
  s.clock.t += 31 * DAY;
  await purgeAndNotify({ store: s.store, mailer: s.mailer, publicOrigin: ORIGIN, operatorContact: CONTACT });
  assert.equal(s.sent[3].to, 'old@example.com');
  assert.equal(s.sent[3].subject, '[토스 중계 서버] 신청 결과');
});

// ── Fix round 1 ─────────────────────────────────────────

test('resubmitting an unconfirmed application with a different broker makes a new application (the earlier confirm link dies); the same broker keeps the id', async () => {
  const s = setup({ toss: true });
  await s.post('/apply', applyForm('x@example.com', 'kiwoom'));
  const first = s.store.findApplicationByEmail('x@example.com')!;
  const firstLink = tokenIn(s.sent[0])!;
  s.clock.t += 11 * 60_000;
  await s.post('/apply', applyForm('x@example.com', 'kiwoom', { name: '같은증권사' }));
  const same = s.store.findApplicationByEmail('x@example.com')!;
  assert.equal(same.id, first.id, 'same broker: same id (today\'s behaviour; the newer confirm link replaces the earlier one)');
  assert.equal(same.name, '같은증권사');
  assert.equal(s.store.hasLink(firstLink), false);
  const kiwoomLink = tokenIn(s.sent[1])!;
  assert.equal(s.store.peekLink(kiwoomLink)?.application?.id, first.id);

  s.clock.t += 11 * 60_000;
  await s.post('/apply', applyForm('x@example.com', 'toss'));
  const other = s.store.findApplicationByEmail('x@example.com')!;
  assert.equal(other.broker, 'toss');
  assert.notEqual(other.id, first.id, 'another broker: a new application');
  assert.equal(s.store.listApplications().length, 1);
  assert.equal(s.store.hasLink(kiwoomLink), false, 'the earlier confirm link is gone');
  assert.equal((await s.post(`/l/${kiwoomLink}`)).status, 404);
  assert.equal(s.store.peekLink(tokenIn(s.sent[2])!)?.application?.id, other.id);
  assert.equal(s.sent[2].subject, '[토스 중계 서버] 신청 확인');
});

test('/recover for an approved Toss user sends the invite mail under the Toss relay server name', async () => {
  const s = setup({ toss: true });
  const u = s.store.createUser({ name: 'a', mode: 'real', permissions: ['info'], broker: 'toss' });
  s.store.updateUser(u.id, { email: 'a@example.com', status: 'approved' });
  await s.post('/recover', { email: 'a@example.com', purpose: 'reissue', 'cf-turnstile-response': 'pass' });
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 초대 링크');
});

test('/recover for a Toss user on a server without Toss still names the Toss relay server', async () => {
  const s = setup({ only: 'kiwoom' });
  const u = s.store.createUser({ name: 'a', mode: 'real', permissions: ['info'], broker: 'toss' });
  s.store.updateUser(u.id, { email: 'a@example.com' });
  s.store.issueToken(u.id);
  await s.post('/recover', { email: 'a@example.com', purpose: 'reissue', 'cf-turnstile-response': 'pass' });
  assert.equal(s.sent[0].subject, '[토스 중계 서버] 통합 키 다시 받기');
  assert.ok(!s.sent[0].text.includes('키움'), 'no Kiwoom name and no Kiwoom key line');
});
