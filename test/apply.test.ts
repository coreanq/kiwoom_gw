import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type ApplicationInput, type LinkKind, type User } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp, type Deps } from '../src/app.ts';
import { Mailer, type MailMessage, type SendFn } from '../src/mailer.ts';
import type { HasMailDomain } from '../src/public-guard.ts';
import { applyBlockers, applyOpen } from '../src/apply.ts';
import { purgeAndNotify } from '../src/link-mail.ts';
import { AGE_TEXT, NOTICE_ITEMS, NOTICE_VERSION, PRIVACY_ITEMS } from '../src/notice.ts';
import { esc } from '../src/pages.ts';
import { ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

const ORIGIN = 'https://gw.test';
const CONTACT = 'help@example.com';
const BUDGET = { confirm: 50, recover: 20, admin: 30, monthly: 2700 };
/** KST 로 2026-12-11 12:00:00 */
const T0 = Date.UTC(2026, 11, 11, 3, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TURNSTILE = 'https://challenges.cloudflare.com';
const IGNORE = '신청하지 않았다면 이 메일을 무시하세요.';

type Form = Record<string, string | string[]>;

interface Opts { open?: boolean; mailer?: boolean; turnstile?: boolean; contact?: boolean; mx?: HasMailDomain }

function setup(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-apply-'));
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new Store(join(dir, 'users.json'), now);
  store.setMeta({ applyOpen: o.open ?? true });
  const sent: MailMessage[] = [];
  /** gate: 보내는 중인 채로 붙잡아 둔다 (풀 때까지 'sent' 를 돌려주지 않는다) */
  const mail: { fail: boolean; gate: Promise<void> | null } = { fail: false, gate: null };
  const send: SendFn = async (m) => {
    if (mail.fail) return { ok: false, status: 500 };
    sent.push(m);
    if (mail.gate) await mail.gate;
    return { ok: true, status: 200 };
  };
  const mailer = new Mailer({ file: join(dir, 'mail.json'), send, now, budget: BUDGET });
  const turnstile: { token: string; ip: string }[] = [];
  const fake = new FakeKiwoom();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const deps: Deps = {
    store,
    brokers: kiwoomOnly({ client: new KiwoomClient(ENDPOINTS, fake.fetch), now }),
    orderLog,
    admin: { verify: async () => null },
    site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
    now,
    mailer: o.mailer === false ? undefined : mailer,
    verifyTurnstile: o.turnstile === false ? undefined : async (token, ip) => {
      turnstile.push({ token, ip });
      return token === 'pass';
    },
    turnstileSiteKey: 'site-key-test',
    hasMailDomain: o.mx ?? (async (domain) => domain !== 'nomail.example'),
    operatorContact: o.contact === false ? null : CONTACT,
  };
  const app = createApp(deps);
  let ipSeq = 0;
  /** 요청마다 다른 IP (IP 한도에 걸리지 않게) */
  const freshIp = () => `198.51.100.${++ipSeq}`;
  /** 메일은 응답 뒤에 나간다: 응답을 받은 다음 발송과 링크 저장이 끝나기를 기다렸다가 돌려준다 */
  const post = async (
    path: string,
    form: Form = {},
    h: { ip?: string | null; origin?: string | null; secFetchSite?: string } = {},
  ) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    const ip = h.ip === undefined ? freshIp() : h.ip;
    if (ip !== null) headers['cf-connecting-ip'] = ip;
    if (h.origin !== null) headers.origin = h.origin ?? ORIGIN;
    if (h.secFetchSite) headers['sec-fetch-site'] = h.secFetchSite;
    const r = await app.request(path, { method: 'POST', headers, body });
    await settle();
    return r;
  };
  return { store, clock, sent, mail, mailer, turnstile, fake, deps, app, post, freshIp };
}

function applyForm(email: string, over: Record<string, string | string[] | undefined> = {}): Form {
  const form: Record<string, string | string[] | undefined> = {
    email,
    name: '홍길동',
    mode: 'mock',
    perm: ['info', 'balance'],
    reason: '내 계좌를 Muse 로 보려고',
    privacy: 'on',
    age: 'on',
    'cf-turnstile-response': 'pass',
  };
  for (const n of NOTICE_ITEMS) form[`notice_${n.id}`] = 'on';
  Object.assign(form, over);
  const out: Form = {};
  for (const [k, v] of Object.entries(form)) if (v !== undefined) out[k] = v;
  return out;
}

const recoverForm = (email: string, purpose = 'reissue'): Form => ({ email, purpose, 'cf-turnstile-response': 'pass' });

function input(email: string, name = '신청자'): ApplicationInput {
  return { email, name, mode: 'mock', permissions: ['info'], reason: '테스트', consent: { version: NOTICE_VERSION, at: new Date(T0).toISOString() } };
}

function pending(store: Store, email: string) {
  const a = store.upsertApplication(input(email));
  store.confirmApplication(a.id);
  return a;
}

/** 메일이 있는 사용자를 그 상태로 만든다. active·suspended 는 접속 토큰도 돌려준다 */
function userWith(store: Store, email: string, status: User['status']): { user: User; token: string | null } {
  const a = pending(store, email);
  const u = store.approveApplication(a.id, 'mock', ['info', 'balance']);
  const token = status === 'approved' ? null : store.issueToken(u.id);
  if (status === 'suspended') store.updateUser(u.id, { status: 'suspended' });
  return { user: store.getUser(u.id)!, token };
}

function tokenIn(m: MailMessage): string | null {
  const x = new RegExp(`${ORIGIN}/l/([A-Za-z0-9_-]+)`).exec(m.text);
  return x ? x[1] : null;
}

function assertSent(r: Response) {
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/apply/sent');
}

/** 지금 대기 중인 promise 작업(가짜 발송, 링크 저장)이 모두 끝나기를 기다린다. 가짜 발송은 타이머를 쓰지 않는다 */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// ── 열림 조건 ─────────────────────────────────────────

test('closed unless mailer, turnstile, contact and the switch are all set', async () => {
  for (const missing of ['open', 'mailer', 'turnstile', 'contact'] as const) {
    const s = setup({ [missing]: false });
    assert.equal(applyOpen(s.deps), false, missing);
    const html = await (await s.app.request('/apply')).text();
    assert.match(html, /지금은 신청을 받지 않습니다/, missing);
    assert.ok(!html.includes('name="email"'), missing);
    const r = await s.post('/apply', applyForm('a@example.com'));
    assert.equal(r.status, 503, missing);
    assert.equal(s.sent.length, 0, missing);
    assert.equal(s.store.listApplications().length, 0, missing);
  }
  const s = setup();
  assert.equal(applyOpen(s.deps), true);
  const html = await (await s.app.request('/apply')).text();
  assert.match(html, /name="email"/);
  assertSent(await s.post('/apply', applyForm('a@example.com')));
  assert.equal(s.sent.length, 1);
});

test('/apply opens with the switch, mail, Turnstile and contact, without PIN_SECRET', async () => {
  const s = setup();
  assert.deepEqual(applyBlockers(s.deps), []);
  const r = await s.app.request('/apply');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /name="email"/);
});

test('the apply form has every notice item, privacy, age and the name help', async () => {
  const s = setup();
  const html = await (await s.app.request('/apply')).text();
  for (const n of NOTICE_ITEMS) {
    assert.ok(html.includes(`name="notice_${n.id}"`), n.id);
    assert.ok(html.includes(esc(n.text)), n.id);
  }
  assert.ok(html.includes('name="privacy"'));
  assert.ok(html.includes('href="/privacy" target="_blank" rel="noopener"'), 'the privacy page opens in a new tab and keeps the form');
  assert.ok(html.includes('name="age"'));
  assert.ok(html.includes(esc(AGE_TEXT)));
  assert.ok(html.includes('이름 (실명 권장)'));
  assert.ok(html.includes('운영자가 신청을 확인하고 주문 기록에서 누구인지 알아보는 데 씁니다. 실명을 권장합니다.'));
  assert.ok(html.includes('data-sitekey="site-key-test"'));
});

// ── 검사 ─────────────────────────────────────────────

test('missing consent item → 400 and no mail', async () => {
  const s = setup();
  for (const field of [...NOTICE_ITEMS.map((n) => `notice_${n.id}`), 'privacy', 'age']) {
    const r = await s.post('/apply', applyForm('a@example.com', { [field]: undefined }));
    assert.equal(r.status, 400, field);
    const html = await r.text();
    assert.ok(html.includes('value="a@example.com"'), `${field}: the form is shown again with what was typed`);
  }
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.listApplications().length, 0);
  assert.equal(s.turnstile.length, 0, 'validation runs before Turnstile');
});

test('bad fields → 400 and no mail', async () => {
  const s = setup();
  const bad: Record<string, string | undefined>[] = [
    { email: 'not-an-email' },
    { name: '' },
    { name: '가'.repeat(31) },
    { name: '\u202E\u0007' },
    { reason: '' },
    { reason: '가'.repeat(201) },
    { mode: 'paper' },
    { perm: undefined },
  ];
  for (const over of bad) {
    const r = await s.post('/apply', applyForm('a@example.com', over));
    assert.equal(r.status, 400, JSON.stringify(over));
  }
  assert.equal(s.sent.length, 0);
});

test('an address longer than 254 characters → 400 and no mail', async () => {
  const s = setup();
  // 254자로 자르면 여전히 메일 주소 모양이다 (a@bbb…b.co): 자른 주소로 보내면 안 된다
  const long = `a@${'b'.repeat(249)}.com`;
  assert.equal(long.length, 255);
  const r = await s.post('/apply', applyForm(long));
  assert.equal(r.status, 400);
  assert.ok((await r.text()).includes(`value="${long.slice(0, 254)}"`), 'the form shows what fits in the field');
  userWith(s.store, long.slice(0, 254), 'active');
  assert.equal((await s.post('/recover', recoverForm(long))).status, 400);
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.listApplications().length, 0);
});

test('failed Turnstile or a domain without mail → 400 and no mail', async () => {
  const s = setup();
  assert.equal((await s.post('/apply', applyForm('a@example.com', { 'cf-turnstile-response': 'bot' }))).status, 400);
  assert.equal((await s.post('/apply', applyForm('a@nomail.example'))).status, 400);
  assert.equal((await s.post('/recover', { ...recoverForm('a@example.com'), 'cf-turnstile-response': 'bot' })).status, 400);
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.listApplications().length, 0);
});

test('an MX lookup that hangs counts as no mail domain after 3 seconds', async (t) => {
  let asked = false;
  const s = setup({ mx: () => { asked = true; return new Promise<boolean>(() => {}); } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = Promise.resolve(s.post('/apply', applyForm('a@slow.example')));
  while (!asked) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(2999);
  await new Promise((r) => setImmediate(r));
  let done = false;
  void request.then(() => { done = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false, 'still waiting just before 3 seconds');
  t.mock.timers.tick(1);
  const r = await request;
  assert.equal(r.status, 400);
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.listApplications().length, 0);
});

test('Turnstile gets the raw cf-connecting-ip', async () => {
  const s = setup();
  await s.post('/apply', applyForm('a@example.com'), { ip: '2001:db8:1:2::abcd' });
  assert.deepEqual(s.turnstile, [{ token: 'pass', ip: '2001:db8:1:2::abcd' }]);
});

// ── 같은 주소 반복 ────────────────────────────────────

test('repeat applications send at most one mail', async () => {
  const s = setup();
  const responses: Response[] = [];
  for (let i = 0; i < 5; i++) {
    s.clock.t += 10_000;
    responses.push(await s.post('/apply', applyForm('Same@Example.com', { name: `이름${i}` })));
  }
  for (const r of responses) assertSent(r);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].to, 'same@example.com');
});

test('a throttled resend leaves the delivered link working', async () => {
  const s = setup();
  for (let i = 0; i < 5; i++) {
    s.clock.t += 10_000;
    assertSent(await s.post('/apply', applyForm('same@example.com', { name: `이름${i}` })));
  }
  assert.equal(s.sent.length, 1);
  const token = tokenIn(s.sent[0]);
  assert.ok(token);
  const found = s.store.peekLink(token);
  assert.equal(found?.kind, 'confirm');
  assert.equal(found?.application?.name, '이름0', 'throttled POSTs did not replace the application');
  assert.equal(s.store.listApplications().length, 1);
  assert.ok(s.store.useLink(token, 'confirm'), 'the link in the one mail still confirms');
});

test('five applications for one address at once send one mail, and its link confirms', async () => {
  const s = setup();
  const responses = await Promise.all(
    Array.from({ length: 5 }, (_, i) => s.post('/apply', applyForm('same@example.com', { name: `이름${i}` }))),
  );
  for (const r of responses) assertSent(r);
  assert.equal(s.sent.length, 1);
  const token = tokenIn(s.sent[0]);
  assert.ok(token);
  assert.equal(s.store.listApplications().length, 1);
  const r = await s.post(`/l/${token}`);
  assert.equal(r.status, 200);
  assert.equal(s.store.findApplicationByEmail('same@example.com')?.state, 'pending');
});

test('a failed send changes nothing', async () => {
  const s = setup();
  s.mail.fail = true;
  assertSent(await s.post('/apply', applyForm('new@example.com')));
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.listApplications().length, 0, 'no application saved');

  s.mail.fail = false;
  assertSent(await s.post('/apply', applyForm('a@example.com', { name: '처음' })));
  const first = tokenIn(s.sent[0]);
  assert.ok(first);
  s.clock.t += 11 * MIN;
  s.mail.fail = true;
  assertSent(await s.post('/apply', applyForm('a@example.com', { name: '두번째' })));
  assert.equal(s.store.findApplicationByEmail('a@example.com')?.name, '처음', 'application not replaced');
  assert.equal(s.store.peekLink(first)?.kind, 'confirm', 'earlier link still works');
});

// ── 상태별 메일 ───────────────────────────────────────

test('pending applicant can cancel from the status mail', async () => {
  const s = setup();
  const a = pending(s.store, 'p@example.com');
  assertSent(await s.post('/apply', applyForm('p@example.com', { name: '다른 이름' })));
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /이미 접수되어 확인 중입니다/);
  const token = tokenIn(s.sent[0]);
  assert.ok(token);
  const found = s.store.peekLink(token);
  assert.equal(found?.kind, 'cancel');
  assert.equal(found?.application?.id, a.id);
  const now = s.store.findApplicationByEmail('p@example.com');
  assert.equal(now?.state, 'pending');
  assert.equal(now?.name, '신청자', 'the pending application is left as it was');

  const r = await s.post(`/l/${token}`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /신청을 취소했습니다/);
  assert.equal(s.store.findApplicationByEmail('p@example.com'), undefined, 'cancelled');
});

test('each state sends the mail from the table', async () => {
  const cases: { state: 'unconfirmed' | 'pending' | User['status']; subject: string; link: LinkKind | null; ttl?: number }[] = [
    { state: 'unconfirmed', subject: '[키움 중계 서버] 신청 확인', link: 'confirm', ttl: DAY },
    { state: 'pending', subject: '[키움 중계 서버] 신청 확인 중', link: 'cancel', ttl: DAY },
    { state: 'approved', subject: '[키움 중계 서버] 초대 링크', link: 'invite', ttl: 7 * DAY },
    { state: 'active', subject: '[키움 중계 서버] 통합 키 다시 받기', link: 'reissue', ttl: DAY },
    { state: 'suspended', subject: '[키움 중계 서버] 계정 안내', link: null },
  ];
  for (const c of cases) {
    const s = setup();
    const email = 'who@example.com';
    let subjectId: string;
    let older: string | null = null;
    if (c.state === 'unconfirmed' || c.state === 'pending') {
      const a = c.state === 'unconfirmed' ? s.store.upsertApplication(input(email)) : pending(s.store, email);
      subjectId = a.id;
      if (c.link) older = s.store.createLink(c.link, { applicationId: a.id }, DAY);
    } else {
      const { user } = userWith(s.store, email, c.state);
      subjectId = user.id;
      if (c.link) older = s.store.createLink(c.link, { userId: user.id }, DAY);
    }

    assertSent(await s.post('/apply', applyForm(email, { name: '새 이름' })));
    assert.equal(s.sent.length, 1, c.state);
    const m = s.sent[0];
    assert.equal(m.to, email);
    assert.equal(m.subject, c.subject, c.state);
    assert.ok(m.text.includes(IGNORE), c.state);
    assert.ok(!m.text.includes('새 이름') && !m.html.includes('새 이름'), `${c.state}: no applicant text in the mail`);
    if (c.link === null) {
      assert.equal(tokenIn(m), null, c.state);
      assert.ok(m.text.includes(CONTACT), `${c.state}: names the operator contact`);
      continue;
    }
    const token = tokenIn(m);
    assert.ok(token, c.state);
    assert.ok(m.html.includes(`${ORIGIN}/l/${token}`), c.state);
    assert.ok(m.text.includes(c.ttl === DAY ? '24시간' : '7일'), `${c.state}: says how long the link lasts`);
    const found = s.store.peekLink(token);
    assert.equal(found?.kind, c.link, c.state);
    assert.equal(found?.user?.id ?? found?.application?.id, subjectId, c.state);
    assert.equal(s.store.peekLink(older!), null, `${c.state}: the older link no longer works`);
    if (c.state === 'unconfirmed') {
      const a = s.store.findApplicationByEmail(email);
      assert.equal(a?.id, subjectId, 'same application id');
      assert.equal(a?.name, '새 이름', 'unconfirmed application takes the new content');
    }
    s.clock.t += c.ttl! - MIN;
    assert.ok(s.store.peekLink(token), `${c.state}: still valid just before ${c.ttl! / DAY} day(s)`);
    s.clock.t += 2 * MIN;
    assert.equal(s.store.peekLink(token), null, `${c.state}: expired after ${c.ttl! / DAY} day(s)`);
  }
});

test('a new address gets a confirm link and an unconfirmed application with the consent', async () => {
  const s = setup();
  assertSent(await s.post('/apply', applyForm(' New@Example.com ', { mode: 'real', perm: ['info', 'buy', 'hack'] })));
  const a = s.store.findApplicationByEmail('new@example.com');
  assert.ok(a);
  assert.equal(a.state, 'unconfirmed');
  assert.equal(a.mode, 'real');
  assert.deepEqual(a.permissions, ['info', 'buy']);
  assert.deepEqual(a.consent, { version: NOTICE_VERSION, at: new Date(T0).toISOString(), broker: 'kiwoom' });
  assert.equal(s.sent[0].subject, '[키움 중계 서버] 신청 확인');
  assert.equal(s.store.peekLink(tokenIn(s.sent[0])!)?.application?.id, a.id);
});

// ── /recover ──────────────────────────────────────────

test('recover with no record sends nothing', async () => {
  const s = setup();
  assertSent(await s.post('/recover', recoverForm('nobody@example.com')));
  assertSent(await s.post('/recover', recoverForm('nobody@example.com', 'stop')));
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.listApplications().length, 0);
});

test('recover mails a reissue or a stop link to an active user', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'u@example.com', 'active');
  assertSent(await s.post('/recover', recoverForm('U@example.com')));
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].subject, '[키움 중계 서버] 통합 키 다시 받기');
  assert.equal(s.store.peekLink(tokenIn(s.sent[0])!)?.kind, 'reissue');
  assert.equal(s.store.peekLink(tokenIn(s.sent[0])!)?.user?.id, user.id);

  s.clock.t += 11 * MIN;
  assertSent(await s.post('/recover', recoverForm('u@example.com', 'stop')));
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].subject, '[키움 중계 서버] 사용 중단 요청');
  assert.equal(s.store.peekLink(tokenIn(s.sent[1])!)?.kind, 'stop');
  assert.equal(s.mailer.stats().sent.recover, 2, 'both use the recover budget');
  assert.equal(s.mailer.stats().sent.confirm, 0);
});

test('recover follows the table for every other state', async () => {
  const cases: { state: 'unconfirmed' | 'pending' | User['status']; link: LinkKind | null }[] = [
    { state: 'unconfirmed', link: 'confirm' },
    { state: 'pending', link: 'cancel' },
    { state: 'approved', link: 'invite' },
    { state: 'suspended', link: null },
  ];
  for (const c of cases) {
    for (const purpose of ['reissue', 'stop']) {
      const s = setup();
      const email = 'who@example.com';
      if (c.state === 'unconfirmed') s.store.upsertApplication(input(email));
      else if (c.state === 'pending') pending(s.store, email);
      else userWith(s.store, email, c.state);
      assertSent(await s.post('/recover', recoverForm(email, purpose)));
      assert.equal(s.sent.length, 1, `${c.state}/${purpose}`);
      const token = tokenIn(s.sent[0]);
      assert.equal(token === null ? null : s.store.peekLink(token)?.kind, c.link, `${c.state}/${purpose}`);
      if (c.state === 'unconfirmed') assert.equal(s.store.findApplicationByEmail(email)?.name, '신청자', 'recover does not touch the application');
    }
  }
});

test('recover restarts the 24 hours of an unconfirmed application', async () => {
  const s = setup();
  assertSent(await s.post('/apply', applyForm('a@example.com')));
  s.clock.t += 23 * HOUR;
  assertSent(await s.post('/recover', recoverForm('a@example.com')));
  assert.equal(s.sent.length, 2);
  const token = tokenIn(s.sent[1]);
  assert.ok(token);
  s.clock.t += 23 * HOUR;
  s.store.purgeExpired(); // 서버는 매시간 정리한다
  const a = s.store.findApplicationByEmail('a@example.com');
  assert.equal(a?.state, 'unconfirmed', 'still there 23 hours after the second mail');
  assert.equal(a?.name, '홍길동', 'same content');
  assert.equal((await s.post(`/l/${token}`)).status, 200, 'the mailed link confirms');
  assert.equal(s.store.findApplicationByEmail('a@example.com')?.state, 'pending');
});

test('the answer does not wait for the mail send', async () => {
  for (const [path, form, kind] of [
    ['/recover', recoverForm('u@example.com'), 'reissue'],
    ['/apply', applyForm('new@example.com'), 'confirm'],
  ] as const) {
    const s = setup();
    userWith(s.store, 'u@example.com', 'active');
    let release!: () => void;
    s.mail.gate = new Promise((resolve) => { release = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<'waited'>((resolve) => { timer = setTimeout(() => resolve('waited'), 500); });
      const answer = await Promise.race([s.post(path, form), late]);
      assert.notEqual(answer, 'waited', `${path}: answered while the mail was still being sent`);
      assertSent(answer as Response);
      assert.equal(s.sent.length, 1, `${path}: the send had started before the answer`);
      const token = tokenIn(s.sent[0])!;
      assert.equal(s.store.peekLink(token), null, `${path}: the link is saved only after the send`);
      release();
      await settle();
      assert.equal(s.store.peekLink(token)?.kind, kind, `${path}: saved once sent`);
    } finally {
      clearTimeout(timer);
      release();
    }
  }
});

test('a mail error still answers 303 and logs no address or link', async () => {
  const s = setup();
  userWith(s.store, 'u@example.com', 'active');
  s.mailer.send = async () => {
    throw new Error('mail.json: disk full');
  };
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    assertSent(await s.post('/recover', recoverForm('u@example.com')));
    assertSent(await s.post('/apply', applyForm('new@example.com')));
  } finally {
    console.error = original;
  }
  assert.ok(logged.length > 0, 'the failure is logged');
  for (const line of logged) {
    assert.ok(!line.includes('@'), `no address in the log: ${line}`);
    assert.ok(!line.includes('/l/'), `no link in the log: ${line}`);
  }
  assert.equal(s.store.listApplications().length, 0);
});

test('recover works while applications are closed', async () => {
  const s = setup({ open: false });
  userWith(s.store, 'u@example.com', 'active');
  const html = await (await s.app.request('/recover')).text();
  assert.match(html, /name="email"/);
  assertSent(await s.post('/recover', recoverForm('u@example.com')));
  assert.equal(s.sent.length, 1);
});

test('recover is closed without mailer, turnstile or contact', async () => {
  for (const missing of ['mailer', 'turnstile', 'contact'] as const) {
    const s = setup({ [missing]: false });
    userWith(s.store, 'u@example.com', 'active');
    const html = await (await s.app.request('/recover')).text();
    assert.ok(!html.includes('name="email"'), missing);
    assert.equal((await s.post('/recover', recoverForm('u@example.com'))).status, 503, missing);
    assert.equal(s.sent.length, 0, missing);
  }
});

// ── 남용 방지 ─────────────────────────────────────────

test('other-site POST is refused', async () => {
  const s = setup();
  userWith(s.store, 'u@example.com', 'active');
  for (const [path, form] of [['/apply', applyForm('a@example.com')], ['/recover', recoverForm('u@example.com')]] as const) {
    assert.equal((await s.post(path, form, { origin: 'https://evil.example' })).status, 403, path);
    assert.equal((await s.post(path, form, { origin: null })).status, 403, path);
    assert.equal((await s.post(path, form, { origin: 'https://evil.example', secFetchSite: 'cross-site' })).status, 403, path);
  }
  assert.equal(s.sent.length, 0);
  assert.equal(s.turnstile.length, 0);
  // Origin 이 없어도 브라우저가 same-origin 이라고 하면 받는다
  assertSent(await s.post('/apply', applyForm('a@example.com'), { origin: null, secFetchSite: 'same-origin' }));
});

test('no cf-connecting-ip → 400', async () => {
  const s = setup();
  userWith(s.store, 'u@example.com', 'active');
  assert.equal((await s.post('/apply', applyForm('a@example.com'), { ip: null })).status, 400);
  assert.equal((await s.post('/recover', recoverForm('u@example.com'), { ip: null })).status, 400);
  assert.equal((await s.post('/apply', applyForm('a@example.com'), { ip: 'not-an-ip' })).status, 400);
  assert.equal(s.sent.length, 0);
  assert.equal(s.turnstile.length, 0);
});

test('fourth application from one IP in a day is refused', async () => {
  const s = setup();
  for (let i = 0; i < 3; i++) assertSent(await s.post('/apply', applyForm(`u${i}@example.com`), { ip: '198.51.100.200' }));
  const r = await s.post('/apply', applyForm('u3@example.com'), { ip: '198.51.100.200' });
  assert.equal(r.status, 429);
  assert.equal(s.sent.length, 3);
  assert.equal(s.store.findApplicationByEmail('u3@example.com'), undefined);

  // 같은 /64 의 IPv6 는 함께 센다
  for (let i = 0; i < 3; i++) assertSent(await s.post('/apply', applyForm(`v${i}@example.com`), { ip: `2001:db8:5:6::${i + 1}` }));
  assert.equal((await s.post('/apply', applyForm('v3@example.com'), { ip: '2001:db8:5:6:ffff::9' })).status, 429);
  assert.equal(s.turnstile.at(-1)?.ip, '2001:db8:5:6:ffff::9', 'Turnstile still got the raw address');

  // 다음 날(한국 시간)에는 다시 받는다
  s.clock.t += DAY;
  assertSent(await s.post('/apply', applyForm('u4@example.com'), { ip: '198.51.100.200' }));
});

test('sixth recover from one IP in a day is refused', async () => {
  const s = setup();
  for (let i = 0; i < 5; i++) assertSent(await s.post('/recover', recoverForm(`n${i}@example.com`), { ip: '198.51.100.201' }));
  assert.equal((await s.post('/recover', recoverForm('n5@example.com'), { ip: '198.51.100.201' })).status, 429);
  // 신청 한도와는 따로 센다
  assertSent(await s.post('/apply', applyForm('a@example.com'), { ip: '198.51.100.201' }));
});

test('pending cap 30', async () => {
  const s = setup();
  for (let i = 0; i < 29; i++) pending(s.store, `p${i}@example.com`);
  assertSent(await s.post('/apply', applyForm('first@example.com')));
  assert.equal(s.sent.length, 1, '29 pending: still open');

  pending(s.store, 'p29@example.com');
  const r = await s.post('/apply', applyForm('second@example.com'));
  assert.equal(r.status, 503);
  assert.equal(s.sent.length, 1);
  assert.equal(s.store.findApplicationByEmail('second@example.com'), undefined);
  // 등록된 주소도 같은 답 (가입 여부를 알 수 없게). 그런 사용자는 /recover 를 쓴다
  userWith(s.store, 'u@example.com', 'active');
  assert.equal((await s.post('/apply', applyForm('u@example.com'))).status, 503);
  assertSent(await s.post('/recover', recoverForm('u@example.com')));
  assert.equal(s.sent.length, 2);
  // 대기 중인 신청자는 /recover 로 취소 링크를 받는다
  assertSent(await s.post('/recover', recoverForm('p0@example.com')));
  assert.equal(s.sent.length, 3);
  assert.equal(s.store.peekLink(tokenIn(s.sent[2])!)?.kind, 'cancel');
});

test('Turnstile CSP only on /apply and /recover', async () => {
  const s = setup();
  const csp = (r: Response) => r.headers.get('content-security-policy') ?? '';
  for (const path of ['/apply', '/recover']) {
    const r = await s.app.request(path);
    assert.equal(r.status, 200, path);
    assert.ok(csp(r).includes(`script-src ${TURNSTILE}`), path);
    assert.ok(csp(r).includes(`frame-src ${TURNSTILE}`), path);
    assert.ok(csp(r).includes("default-src 'none'"), path);
    const html = await r.text();
    assert.ok(html.includes(`<script src="${TURNSTILE}/turnstile/v0/api.js"`), path);
  }
  // 다시 보여 주는 신청서에도 위젯이 있다
  const again = await s.post('/apply', applyForm('a@example.com', { age: undefined }));
  assert.equal(again.status, 400);
  assert.ok(csp(again).includes(`script-src ${TURNSTILE}`));

  for (const path of ['/apply/sent', '/privacy', '/invite/nope', '/admin']) {
    const r = await s.app.request(path);
    assert.ok(csp(r).includes("default-src 'none'"), path);
    assert.ok(!csp(r).includes(TURNSTILE), path);
  }
  const closed = setup({ open: false });
  assert.ok(!csp(await closed.app.request('/apply')).includes(TURNSTILE), 'closed page has no widget');
});

test('body over 8 KB → 413', async () => {
  const s = setup();
  userWith(s.store, 'u@example.com', 'active');
  const big = 'x'.repeat(9 * 1024);
  assert.equal((await s.post('/apply', applyForm('a@example.com', { reason: big }))).status, 413);
  assert.equal((await s.post('/recover', { ...recoverForm('u@example.com'), pad: big })).status, 413);
  assert.equal(s.sent.length, 0);
  assert.equal(s.turnstile.length, 0);
});

test('name with <form> is escaped', async () => {
  const s = setup();
  const evil = '<form action="https://evil.example"><button>x';
  const r = await s.post('/apply', applyForm('a@example.com', { name: evil, reason: evil, age: undefined }));
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(!html.includes('<form action="https://evil.example">'));
  assert.ok(!html.includes('<button>x'));
  assert.ok(html.includes(esc(evil)));
});

test('control and bidi characters are stripped from name and reason', async () => {
  const s = setup();
  assertSent(await s.post('/apply', applyForm('a@example.com', { name: 'A\u202Eb\u0007c\u2066', reason: 'r\u0000e\u007Fa\u202Asons' })));
  const a = s.store.findApplicationByEmail('a@example.com');
  assert.equal(a?.name, 'Abc');
  assert.equal(a?.reason, 'reasons');
});

test('the sent page tells the person to open the link in the mail', async () => {
  const s = setup();
  const r = await s.app.request('/apply/sent');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /메일을 보냈습니다/);
  assert.match(html, /메일의 링크를 여세요/);
});

test('privacy page lists the items and the operator contact', async () => {
  const s = setup();
  const r = await s.app.request('/privacy');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.ok(PRIVACY_ITEMS.length >= 4);
  for (const item of PRIVACY_ITEMS) {
    assert.ok(html.includes(esc(item.title)), item.title);
    assert.ok(html.includes(esc(item.text)), item.title);
  }
  assert.ok(html.includes(CONTACT));
  assert.match(html, /Cloudflare/);
  // /recover 의 중단 요청 링크는 사용 중인 사용자에게만 간다. 나머지는 문의처로
  const rights = PRIVACY_ITEMS.find((item) => item.title === '권리')!.text;
  assert.match(rights, /사용 중인 사용자는[^.]*\/recover/);
  assert.match(rights, /아직 키를 넣지 않은 경우와 그 밖의 요청은 아래 문의처로/);
  assert.ok(!rights.includes('겹쳐'), 'no stopped-for-overlap state any more');
});

// ── 키 거절과 자동 거절 ───────────────────────────────

test('a key pinned to someone else stops nobody and mails nobody', async () => {
  const s = setup();
  const api = (token: string, key: string) => s.app.request('/api/stocks/005930', { headers: { authorization: `Bearer ${token}.${key}.SECRET-${key}` } });
  const a = userWith(s.store, 'a@example.com', 'active');
  const b = userWith(s.store, 'b@example.com', 'active');
  assert.equal((await api(a.token!, 'KEY-A')).status, 200);
  assert.equal((await api(b.token!, 'KEY-A')).status, 403);
  await settle();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.sent.length, 0);
  assert.equal(s.mailer.stats().sent.admin, 0);
  for (const u of [a.user, b.user]) assert.equal(s.store.getUser(u.id)?.status, 'active');
});

test('auto-rejected applications get a rejection mail', async () => {
  const s = setup();
  pending(s.store, 'old@example.com');
  s.store.upsertApplication(input('unconfirmed@example.com'));
  s.clock.t += 31 * DAY;
  await purgeAndNotify({ store: s.store, mailer: s.mailer, publicOrigin: ORIGIN, operatorContact: CONTACT });
  assert.equal(s.store.listApplications().length, 0);
  assert.equal(s.sent.length, 1, 'only the pending one was rejected; the unconfirmed one just expired');
  assert.equal(s.sent[0].to, 'old@example.com');
  assert.equal(s.sent[0].subject, '[키움 중계 서버] 신청 결과');
  assert.equal(tokenIn(s.sent[0]), null);
  assert.equal(s.mailer.stats().sent.admin, 1);
});
