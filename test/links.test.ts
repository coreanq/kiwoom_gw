import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type ApplicationInput, type LinkKind, type User } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { AGE_TEXT, NOTICE_ITEMS, NOTICE_VERSION, PRIVACY_CONSENT_TEXT } from '../src/notice.ts';
import { esc } from '../src/pages.ts';
import { ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

const ORIGIN = 'https://gw.test';
const CONTACT = 'help@example.com';
const SERVER_IP = '203.0.113.10';
/** KST 로 2026-12-11 12:00:00 */
const T0 = Date.UTC(2026, 11, 11, 3, 0, 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const CONFIRMED = '신청이 접수되었습니다. 운영자가 확인하면 메일로 알려 드립니다.';
const CANCELLED = '신청을 취소했습니다.';
const STOPPED = '사용을 멈췄습니다. 삭제는 운영자가 처리합니다.';
const SUSPENDED = `사용이 정지된 계정입니다. 운영자에게 문의하세요 (${CONTACT})`;
const KEY_TAKEN = '이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.';
const UNPIN = '운영자에게 키 묶음 해제를 요청하세요';
const KIWOOM_DOWN = '키움이 지금 답하지 않습니다. 잠시 뒤 다시 시도하세요.';
const KEY_REFUSED = '키움에서 이 키를 확인하지 못했습니다. 앱 키와 시크릿 키 칸을 서로 바꿔 넣지 않았는지, 두 값을 빠짐없이 그대로 넣었는지, 키움 앱의 허용 IP 에 이 서버 IP 를 넣었는지 확인하세요.';
const SWAP_HINT = '키움 포털의 App Key 는 위 칸, Secret Key 는 아래 칸에 넣습니다. 두 칸이 바뀌면 키움이 거절합니다.';
const PINNED_SWAP = '앱 키와 시크릿 키 칸을 서로 바꿔 넣지 않았는지 확인하세요.';
const CONSENT_ON_FILE = '신청할 때 동의한 책임 고지와 개인정보 안내가 그대로 적용됩니다.';
const GONE = '만료됐거나 이미 사용된 링크입니다';
/** 접속 토큰.앱 키.시크릿 키 (테스트 키에는 영문·숫자·- 만 쓴다) */
const COMBINED = /kgw_[A-Za-z0-9_-]{40,}\.[A-Za-z0-9-]+\.[A-Za-z0-9-]+/;

const refusedKey = { status: 400, body: { return_code: 3, return_msg: '[8001:앱키가 올바르지 않습니다]' } };

type Form = Record<string, string>;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-links-'));
  const file = join(dir, 'users.json');
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new Store(file, now);
  const fake = new FakeKiwoom();
  /** 키움 토큰 발급을 붙잡아 두는 문 (그 사이 상태를 바꾸는 테스트용) */
  const hold: { gate: Promise<void> | null; waiting: number } = { gate: null, waiting: 0 };
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (hold.gate && String(input).endsWith('/oauth2/token')) {
      hold.waiting += 1;
      await hold.gate;
    }
    return fake.fetch(input, init);
  };
  const client = new KiwoomClient(ENDPOINTS, fetchImpl);
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store,
    brokers: kiwoomOnly({ client, now }),
    orderLog,
    admin: { verify: async (jwt) => (jwt === 'good' ? 'boss@example.com' : null) },
    site: { publicOrigin: ORIGIN, serverIp: SERVER_IP },
    now,
    operatorContact: CONTACT,
  });
  const get = (path: string) => app.request(path);
  const post = (path: string, form: Form = {}, h: { origin?: string | null; ip?: string | null } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    if (h.origin !== null) headers.origin = h.origin ?? ORIGIN;
    if (h.ip !== null) headers['cf-connecting-ip'] = h.ip ?? '198.51.100.7';
    return app.request(path, { method: 'POST', headers, body: new URLSearchParams(form) });
  };
  const api = (token: string, key: string) => app.request('/api/me', { headers: { authorization: `Bearer ${token}.${key}.SECRET-${key}` } });
  return { file, store, fake, clock, hold, client, app, get, post, api };
}

function input(email: string): ApplicationInput {
  return { email, name: '신청자', mode: 'mock', permissions: ['info'], reason: '테스트', consent: { version: NOTICE_VERSION, at: new Date(T0).toISOString() } };
}

/** 고지 항목 전부, 개인정보, 나이 체크 */
function consentForm(): Form {
  const form: Form = { privacy: 'on', age: 'on' };
  for (const n of NOTICE_ITEMS) form[`notice_${n.id}`] = 'on';
  return form;
}

function keysForm(appKey: string, secretKey = `SECRET-${appKey}`): Form {
  return { ...consentForm(), appKey, secretKey };
}

/** 메일이 있는 사용자를 그 상태로. keyPin 을 주면 그 앱 키에 묶는다 */
function userWith(store: Store, email: string, status: User['status'], o: { keyPin?: string } = {}): { user: User; token: string | null } {
  const a = store.upsertApplication(input(email));
  store.confirmApplication(a.id);
  const u = store.approveApplication(a.id, 'mock', ['info', 'balance']);
  const token = status === 'approved' ? null : store.issueToken(u.id);
  if (o.keyPin) store.updateUser(u.id, { keyPin: keyFingerprint(o.keyPin) });
  if (status === 'suspended') store.updateUser(u.id, { status: 'suspended' });
  return { user: store.getUser(u.id)!, token };
}

function pendingApplication(store: Store, email: string) {
  const a = store.upsertApplication(input(email));
  store.confirmApplication(a.id);
  return a;
}

const userLink = (store: Store, kind: LinkKind, user: User) => store.createLink(kind, { userId: user.id }, DAY);

async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ── GET 은 보기만 ─────────────────────────────────────

test('GET never changes state', async () => {
  const s = setup();
  const unconfirmed = s.store.upsertApplication(input('c@example.com'));
  const pending = pendingApplication(s.store, 'p@example.com');
  const approved = userWith(s.store, 'a@example.com', 'approved').user;
  const pinned = userWith(s.store, 'r@example.com', 'active', { keyPin: 'KEY-R' }).user;
  const active = userWith(s.store, 'u@example.com', 'active').user;
  const links: [LinkKind, string][] = [
    ['confirm', s.store.createLink('confirm', { applicationId: unconfirmed.id }, DAY)],
    ['cancel', s.store.createLink('cancel', { applicationId: pending.id }, DAY)],
    ['invite', userLink(s.store, 'invite', approved)],
    ['reissue', userLink(s.store, 'reissue', pinned)],
    ['consent', userLink(s.store, 'consent', active)],
    ['stop', userLink(s.store, 'stop', active)],
  ];
  const before = readFileSync(s.file, 'utf8');
  for (const [kind, raw] of links) {
    for (const path of [`/l/${raw}`, `/l/${raw}`, `/invite/${raw}`]) {
      const r = await s.get(path);
      assert.equal(r.status, 200, `${kind} ${path}`);
      const csp = r.headers.get('content-security-policy') ?? '';
      assert.ok(csp.includes("default-src 'none'") && !csp.includes('challenges.cloudflare.com'), `${kind}: strict CSP, no Turnstile`);
      assert.ok(!csp.includes('script-src'), `${kind}: no script allowed on a link page`);
      assert.equal(r.headers.get('cache-control'), 'no-store, no-transform', kind);
      const html = await r.text();
      assert.ok(html.includes('<form method="post">'), `${kind}: a button that POSTs`);
      if (kind === 'invite' || kind === 'reissue') {
        assert.ok(html.includes('키움 앱 키 (App Key)') && html.includes('키움 시크릿 키 (Secret Key)'), `${kind}: labels name the portal fields`);
        assert.ok(html.includes(SWAP_HINT), `${kind}: warns about swapped fields`);
      }
      assert.ok(!html.includes(raw), `${kind}: the page does not repeat the token`);
      assert.ok(!/kgw_[A-Za-z0-9_-]{20,}/.test(html), `${kind}: no access token on GET`);
    }
  }
  assert.equal(readFileSync(s.file, 'utf8'), before, 'the store file is untouched');
  for (const [kind, raw] of links) assert.equal(s.store.peekLink(raw)?.kind, kind, `${kind} still unused`);
  assert.equal(s.fake.calls.length, 0, 'GET never asks Kiwoom');
});

test('key-entry pages for a user with no consent on record show every notice item, privacy and age', async () => {
  const s = setup();
  const approved = userWith(s.store, 'a@example.com', 'approved').user;
  const active = userWith(s.store, 'u@example.com', 'active').user;
  for (const u of [approved, active]) s.store.updateUser(u.id, { consent: null });
  for (const [kind, user] of [['invite', approved], ['reissue', active]] as const) {
    const html = await (await s.get(`/l/${userLink(s.store, kind, user)}`)).text();
    for (const n of NOTICE_ITEMS) {
      assert.ok(html.includes(`name="notice_${n.id}"`), `${kind} ${n.id}`);
      assert.ok(html.includes(esc(n.text)), `${kind} ${n.id}`);
    }
    assert.ok(html.includes('name="privacy"') && html.includes(esc(PRIVACY_CONSENT_TEXT)), kind);
    assert.ok(html.includes('href="/privacy" target="_blank" rel="noopener"'), `${kind}: privacy opens in a new tab`);
    assert.ok(html.includes('name="age"') && html.includes(esc(AGE_TEXT)), kind);
    assert.match(html, /<input type="text" name="appKey"[^>]*autocomplete="off"[^>]*required/, kind);
    assert.match(html, /<input type="text" name="secretKey"[^>]*autocomplete="off"[^>]*required/, kind);
    assert.ok(html.includes(SERVER_IP), `${kind}: the server IP for the Kiwoom portal`);
    // 저장하는 것(앱 키 지문)을 버튼 위 경고 칸에서 분명히 밝힌다
    const disclosure = html.indexOf('<p class="caution"><b>서버에 저장하는 것: 앱 키의 지문(SHA-256 해시) 하나.</b>');
    assert.ok(disclosure > 0 && disclosure < html.indexOf('<button>'), `${kind}: the fingerprint disclosure sits above the button`);
    assert.ok(html.includes('시크릿 키는 지문에 들어가지 않고'), `${kind}: the secret key is not part of it`);
    assert.ok(html.includes('AI 에이전트가 처음 연결할 때 저장합니다'), `${kind}: says when it is stored`);
    assert.ok(!html.includes('서버에 저장하지 않습니다.'), `${kind}: no blanket "not stored" claim`);
  }
});

// ── 한 번만 ──────────────────────────────────────────

test('a link works once (two POSTs)', async () => {
  const s = setup();
  const active = userWith(s.store, 'u@example.com', 'active').user;
  const stop = userLink(s.store, 'stop', active);
  assert.equal((await s.post(`/l/${stop}`)).status, 200);
  const again = await s.post(`/l/${stop}`);
  assert.equal(again.status, 410);
  assert.ok((await again.text()).includes(GONE));

  const a = s.store.upsertApplication(input('c@example.com'));
  const confirm = s.store.createLink('confirm', { applicationId: a.id }, DAY);
  assert.equal((await s.post(`/l/${confirm}`)).status, 200);
  assert.equal((await s.post(`/l/${confirm}`)).status, 410);

  // 두 탭에서 동시에: 둘 다 키움 확인을 지나도 하나만 통합 키를 받는다
  const { user: pinned } = userWith(s.store, 'r@example.com', 'active', { keyPin: 'KEY-R' });
  const reissue = userLink(s.store, 'reissue', pinned);
  const both = await Promise.all([s.post(`/l/${reissue}`, keysForm('KEY-R')), s.post(`/l/${reissue}`, keysForm('KEY-R'))]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 410]);
  const pages = await Promise.all(both.map((r) => r.text()));
  assert.equal(pages.filter((html) => COMBINED.test(html)).length, 1, 'one combined key');
});

test('a change during the Kiwoom check stops the issue', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'r@example.com', 'active', { keyPin: 'KEY-R' });
  const raw = userLink(s.store, 'reissue', user);
  let release!: () => void;
  s.hold.gate = new Promise((r) => { release = r; });
  const request = s.post(`/l/${raw}`, keysForm('KEY-R'));
  await until(() => s.hold.waiting === 1);
  s.store.updateUser(user.id, { status: 'suspended' });
  release();
  const r = await request;
  assert.equal(r.status, 410, 'answers like a used link');
  assert.ok(!COMBINED.test(await r.text()));
  assert.equal(s.store.findUserByToken(token!)?.id, user.id, 'no new token');
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue', 'the link was not used');
});

// ── 신청 확인과 취소 ──────────────────────────────────

test('confirm makes the application pending and points to /recover for cancelling', async () => {
  const s = setup();
  const a = s.store.upsertApplication({ ...input('c@example.com'), mode: 'real' });
  const raw = s.store.createLink('confirm', { applicationId: a.id }, DAY);
  const r = await s.post(`/l/${raw}`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.ok(html.includes(CONFIRMED));
  assert.ok(html.includes('href="/recover"'), 'cancel through /recover');
  assert.ok(!html.includes('다시 신청하세요'), 'does not send them back to /apply');
  assert.ok(html.includes(SERVER_IP), 'meanwhile: register the server IP');
  assert.ok(html.includes('API 사용신청'), 'meanwhile: apply for the Kiwoom REST API');
  assert.ok(html.includes('실전투자 앱 키와 시크릿 키를 받습니다'), 'the mode they asked for');
  assert.equal(s.store.findApplicationByEmail('c@example.com')?.state, 'pending');
});

test('confirm at the pending cap answers 503 and leaves the link unused', async () => {
  const s = setup();
  const full = Array.from({ length: 30 }, (_, i) => pendingApplication(s.store, `p${i}@example.com`));
  const a = s.store.upsertApplication(input('c@example.com'));
  const raw = s.store.createLink('confirm', { applicationId: a.id }, DAY);
  const r = await s.post(`/l/${raw}`);
  assert.equal(r.status, 503);
  assert.match(await r.text(), /나중에 이 링크를 다시/);
  assert.equal(s.store.findApplicationByEmail('c@example.com')?.state, 'unconfirmed');
  assert.equal(s.store.peekLink(raw)?.kind, 'confirm', 'still usable');

  s.store.deleteApplication(full[0].id);
  assert.equal((await s.post(`/l/${raw}`)).status, 200);
  assert.equal(s.store.findApplicationByEmail('c@example.com')?.state, 'pending');
});

test('cancel deletes the application', async () => {
  const s = setup();
  const a = pendingApplication(s.store, 'p@example.com');
  const raw = s.store.createLink('cancel', { applicationId: a.id }, DAY);
  const r = await s.post(`/l/${raw}`);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes(CANCELLED));
  assert.equal(s.store.findApplicationByEmail('p@example.com'), undefined);
});

// ── 초대·재발급 ───────────────────────────────────────

test('invite for a user with no consent on record needs every consent item and clean keys; a refused form leaves the link unused', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'a@example.com', 'approved');
  s.store.updateUser(user.id, { consent: null });
  const raw = userLink(s.store, 'invite', user);
  const bad: Form[] = [];
  for (const field of [...NOTICE_ITEMS.map((n) => `notice_${n.id}`), 'privacy', 'age']) {
    const form = keysForm('KEY-A');
    delete form[field];
    bad.push(form);
  }
  bad.push({ ...consentForm(), appKey: 'KEY.A', secretKey: 'S' }, { ...consentForm(), appKey: 'KEY-A', secretKey: 'S S' }, consentForm());
  for (const form of bad) {
    const r = await s.post(`/l/${raw}`, form);
    assert.equal(r.status, 400, JSON.stringify(form));
    const html = await r.text();
    assert.ok(html.includes('<form method="post">'), 'the form again');
    assert.ok(!html.includes('KEY-A') && !html.includes('KEY.A'), 'keys are not echoed');
  }
  assert.equal(s.store.peekLink(raw)?.kind, 'invite');
  assert.equal(s.store.getUser(user.id)?.status, 'approved');

  s.clock.t += MIN;
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 200);
  const combined = COMBINED.exec(await r.text())?.[0];
  assert.ok(combined?.endsWith('.KEY-A.SECRET-KEY-A'));
  const now = s.store.getUser(user.id)!;
  assert.equal(now.status, 'active');
  assert.deepEqual(now.consent, { version: NOTICE_VERSION, at: new Date(T0 + MIN).toISOString(), broker: 'kiwoom' });
  assert.equal(s.fake.tokenCalls().length, 1, 'the key is proven here (the refused forms never reached Kiwoom)');
  assert.equal(now.keyPin, null, 'not bound here: binding does that on first use');
});

test('(a) another user\'s app key with a junk secret gets the Kiwoom refusal, never the registered-key answer', async () => {
  const s = setup();
  userWith(s.store, 'owner@example.com', 'active', { keyPin: 'KEY-A' });
  const { user: invitee } = userWith(s.store, 'a@example.com', 'approved');
  const { user: active, token } = userWith(s.store, 'u@example.com', 'active');
  for (const [kind, user] of [['invite', invitee], ['reissue', active]] as const) {
    const raw = userLink(s.store, kind, user);
    s.fake.reply('/oauth2/token', refusedKey);
    const r = await s.post(`/l/${raw}`, keysForm('KEY-A', 'JUNK'));
    assert.equal(r.status, 400, kind);
    const html = await r.text();
    assert.ok(html.includes(KEY_REFUSED), `${kind}: Kiwoom's refusal`);
    assert.ok(!html.includes(KEY_TAKEN) && !html.includes('등록되어 있습니다'), `${kind}: says nothing about other users`);
    assert.ok(!html.includes('owner@example.com') && !html.includes('JUNK'), `${kind}: no other user, no echoed key`);
    assert.ok(html.includes('<form method="post">'), `${kind}: the form again`);
    assert.equal(s.store.peekLink(raw)?.kind, kind, `${kind}: the link was not used`);
  }
  assert.equal(s.fake.tokenCalls().length, 2, 'each attempt was proven first');
  assert.equal(s.store.getUser(invitee.id)?.tokenHash, null);
  assert.equal(s.store.findUserByToken(token!)?.id, active.id, 'token unchanged');
});

test('(b) the real key pair held by another user is refused after the proof, and the link stays unused', async () => {
  const s = setup();
  const owner = userWith(s.store, 'owner@example.com', 'active', { keyPin: 'KEY-A' }).user;
  const { user: invitee } = userWith(s.store, 'a@example.com', 'approved');
  const { user: active, token } = userWith(s.store, 'u@example.com', 'active');
  for (const [kind, user] of [['invite', invitee], ['reissue', active]] as const) {
    const raw = userLink(s.store, kind, user);
    const calls = s.fake.tokenCalls().length;
    const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
    assert.equal(r.status, 400, kind);
    const html = await r.text();
    assert.ok(html.includes(KEY_TAKEN), kind);
    assert.ok(!html.includes('owner@example.com'), `${kind}: does not name the other user`);
    assert.ok(!COMBINED.test(html), `${kind}: no combined key`);
    assert.ok(html.includes('<form method="post">'), `${kind}: the form again`);
    assert.equal(s.fake.tokenCalls().length, calls + 1, `${kind}: proven before the other-user check`);
    assert.equal(s.store.peekLink(raw)?.kind, kind, `${kind}: the link was not used`);
  }
  assert.equal(s.store.getUser(invitee.id)?.tokenHash, null);
  assert.equal(s.store.findUserByToken(token!)?.id, active.id, 'token unchanged');
  assert.equal(s.store.getUser(owner.id)?.keyPin, keyFingerprint('KEY-A'), 'the holder is untouched');
});

test('(c) a pinned user submitting someone else\'s key gets the pinned-key reason, with no Kiwoom call', async () => {
  const s = setup();
  userWith(s.store, 'owner@example.com', 'active', { keyPin: 'KEY-A' });
  const { user, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-U' });
  const raw = userLink(s.store, 'reissue', user);
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(html.includes(UNPIN), 'the pinned-key reason');
  assert.ok(html.includes(PINNED_SWAP), 'the pinned-key reason mentions swapped fields first');
  assert.ok(!html.includes(KEY_TAKEN) && !html.includes('등록되어 있습니다'), 'says nothing about other users');
  assert.equal(s.fake.tokenCalls().length, 0, 'refused before asking Kiwoom');
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue', 'the link was not used');
  assert.equal(s.store.findUserByToken(token!)?.id, user.id, 'token unchanged');
});

test('(d) a Kiwoom outage on an invite answers 503 and keeps the link', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'a@example.com', 'approved');
  const raw = userLink(s.store, 'invite', user);
  s.fake.reply('/oauth2/token', new TypeError('fetch failed'));
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 503);
  const html = await r.text();
  assert.ok(html.includes(KIWOOM_DOWN));
  assert.ok(!html.includes(KEY_REFUSED) && !html.includes(UNPIN), 'no key advice for an outage');
  assert.ok(html.includes('<form method="post">'), 'the form again');
  assert.equal(s.store.peekLink(raw)?.kind, 'invite', 'the link was not used');
  assert.equal(s.store.getUser(user.id)?.tokenHash, null);
});

test('a user stopped or deleted during the Kiwoom check leaves no Kiwoom token in memory', async () => {
  for (const change of ['suspend', 'delete']) {
    const s = setup();
    const { user } = userWith(s.store, 'm@example.com', 'active', { keyPin: 'KEY-M' });
    const raw = userLink(s.store, 'reissue', user);
    let release!: () => void;
    s.hold.gate = new Promise((r) => { release = r; });
    const request = s.post(`/l/${raw}`, keysForm('KEY-M'));
    await until(() => s.hold.waiting === 1);
    if (change === 'suspend') s.store.updateUser(user.id, { status: 'suspended' });
    else s.store.deleteUser(user.id);
    s.client.dropUser(user.id);
    s.hold.gate = null;
    release();
    assert.equal((await request).status, 410, change);
    assert.equal(s.fake.tokenCalls().length, 1);
    await s.client.token(user.id, 'mock', { appKey: 'KEY-M', secretKey: 'SECRET-KEY-M' });
    assert.equal(s.fake.tokenCalls().length, 2, `${change}: the token was kept in memory`);
  }
});

test('a key binding that changes during the Kiwoom check answers like a used link', async () => {
  // 키움 확인 중에 운영자가 묶음을 풀고 다른 사용자의 첫 요청이 그 키를 묶었다: 쓰인 링크처럼 410
  const s = setup();
  for (const kind of ['invite', 'reissue'] as const) {
    const key = `KEY-${kind}`;
    const { user: pinned, token: old } = userWith(s.store, `${kind}@example.com`, 'active', { keyPin: key });
    const other = userWith(s.store, `other-${kind}@example.com`, 'active').user;
    const raw = userLink(s.store, kind, pinned);
    let release!: () => void;
    s.hold.waiting = 0;
    s.hold.gate = new Promise((r) => { release = r; });
    const request = s.post(`/l/${raw}`, keysForm(key));
    await until(() => s.hold.waiting === 1);
    s.store.updateUser(pinned.id, { keyPin: null });
    s.store.updateUser(other.id, { keyPin: keyFingerprint(key) });
    s.hold.gate = null;
    release();
    const r = await request;
    assert.equal(r.status, 410, kind);
    assert.ok(!COMBINED.test(await r.text()), `${kind}: no combined key`);
    assert.equal(s.store.peekLink(raw)?.kind, kind, `${kind}: the link was not used`);
    assert.equal(s.store.findUserByToken(old!)?.id, pinned.id, `${kind}: token unchanged`);
  }
});

test('an admin-created user without email: the invite records consent and the combined key works on /api', async () => {
  const s = setup();
  const admin = (path: string, form: Form = {}) => s.app.request(path, {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': 'good', origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  assert.equal((await admin('/admin/users', { name: '운영자', mode: 'mock', perm: 'info' })).status, 303);
  const user = s.store.listUsers().find((u) => u.name === '운영자')!;
  assert.equal(user.email, null);
  assert.equal(user.consent, null);
  const shown = await (await admin(`/admin/users/${user.id}/invite`)).text();
  const raw = new RegExp(`${ORIGIN}/l/([A-Za-z0-9_-]+)`).exec(shown)![1];

  s.clock.t += MIN;
  const r = await s.post(`/l/${raw}`, keysForm('KEY-OP'));
  assert.equal(r.status, 200);
  const combined = COMBINED.exec(await r.text())![0];
  assert.deepEqual(s.store.getUser(user.id)?.consent, { version: NOTICE_VERSION, at: new Date(T0 + MIN).toISOString(), broker: 'kiwoom' });
  const me = await s.app.request('/api/me', { headers: { authorization: `Bearer ${combined}` } });
  assert.equal(me.status, 200);
  assert.equal(((await me.json()) as { name: string }).name, '운영자');
  assert.equal(s.store.getUser(user.id)?.keyPin, keyFingerprint('KEY-OP'), 'bound on first use');
});

test('reissue with a different key is refused and keeps the old token working', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-A' });
  const raw = userLink(s.store, 'reissue', user);
  const r = await s.post(`/l/${raw}`, keysForm('KEY-B'));
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(html.includes(UNPIN));
  assert.ok(!html.includes('KEY-B'));
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue');
  assert.equal(s.store.findUserByToken(token!)?.id, user.id);
  assert.equal(s.fake.tokenCalls().length, 0, 'refused before asking Kiwoom');
});

test('reissue with the pinned key but Kiwoom refusing the token is refused', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-A' });
  const raw = userLink(s.store, 'reissue', user);
  s.fake.reply('/oauth2/token', refusedKey);
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A', 'WRONG-SECRET'));
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(html.includes(UNPIN));
  assert.ok(!html.includes('WRONG-SECRET'));
  assert.equal(s.fake.tokenCalls().length, 1);
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue');
  assert.equal(s.store.findUserByToken(token!)?.id, user.id);
});

test('reissue success invalidates the old token', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-A' });
  const raw = userLink(s.store, 'reissue', user);
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
  const combined = COMBINED.exec(await r.text())?.[0];
  assert.ok(combined?.endsWith('.KEY-A.SECRET-KEY-A'));
  assert.equal(s.store.findUserByToken(token!), undefined, 'old token gone');
  assert.equal(s.store.findUserByToken(combined!.split('.')[0])?.id, user.id);
  assert.equal(s.fake.tokenCalls().length, 1, 'the pinned key was proven');
  assert.deepEqual(s.store.getUser(user.id)?.consent, { version: NOTICE_VERSION, at: new Date(T0).toISOString() });
  assert.equal(s.store.peekLink(raw), null);
});

test('a redeem that cannot be saved changes nothing: the file, the old token, the link and the consent stay as they were', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-A' });
  const raw = userLink(s.store, 'reissue', user);
  const before = readFileSync(s.file, 'utf8');
  const consent = structuredClone(s.store.getUser(user.id)!.consent);
  s.clock.t += MIN; // 새 동의 시각이 이전과 달라지게
  (s.store as unknown as { save: () => void }).save = () => { throw new Error('disk full'); };
  const original = console.error;
  console.error = () => {};
  let status: number;
  try {
    status = (await s.post(`/l/${raw}`, keysForm('KEY-A'))).status;
  } finally {
    console.error = original;
  }
  assert.equal(status, 500);
  assert.equal(readFileSync(s.file, 'utf8'), before, 'the store file is unchanged');
  assert.equal(s.store.findUserByToken(token!)?.id, user.id, 'no rotated token in memory: the old one still works');
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue', 'the link is not used up in memory either');
  assert.deepEqual(s.store.getUser(user.id)?.consent, consent, 'consent unchanged');
  const reloaded = new Store(s.file, () => s.clock.t);
  assert.equal(reloaded.findUserByToken(token!)?.id, user.id);
  assert.equal(reloaded.peekLink(raw)?.kind, 'reissue');
});

test('a redeem saves once: the link, the new token, the status and the consent go to disk together', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'k@example.com', 'active', { keyPin: 'KEY-A' });
  const raw = userLink(s.store, 'reissue', user);
  s.clock.t += MIN;
  const target = s.store;
  const realSave = (Object.getPrototypeOf(target) as { save: () => void }).save;
  let saves = 0;
  (target as unknown as { save: () => void }).save = () => {
    saves += 1;
    if (saves > 1) throw new Error('disk full'); // 두 번째 저장부터 실패: 한 번에 저장하면 상관없다
    realSave.call(target);
  };
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 200);
  assert.equal(saves, 1, 'one save');
  const combined = COMBINED.exec(await r.text())![0];
  const reloaded = new Store(s.file, () => s.clock.t);
  const saved = reloaded.findUserByToken(combined.split('.')[0]);
  assert.equal(saved?.id, user.id, 'the shown combined key is the saved one');
  assert.equal(saved?.status, 'active');
  assert.deepEqual(saved?.consent, { version: NOTICE_VERSION, at: new Date(T0).toISOString() }, 'the consent from the application is kept');
  assert.equal(reloaded.findUserByToken(token!), undefined, 'the old token is gone on disk too');
  assert.equal(reloaded.peekLink(raw), null, 'the link is used');
});

test('a Kiwoom outage during the key check answers 503 and keeps the link; no unpin advice', async () => {
  const s = setup();
  const { user: pinned, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-R' });
  const raw = userLink(s.store, 'reissue', pinned);
  // 연결 실패, 시간 초과: 키움이 답하지 않았다 (httpStatus 없음)
  for (const outage of [new TypeError('fetch failed'), Object.assign(new Error('timed out'), { name: 'TimeoutError' })]) {
    s.fake.reply('/oauth2/token', outage);
    const r = await s.post(`/l/${raw}`, keysForm('KEY-R'));
    assert.equal(r.status, 503, outage.name);
    const html = await r.text();
    assert.ok(html.includes(KIWOOM_DOWN), outage.name);
    assert.ok(!html.includes(UNPIN), `${outage.name}: no unpin advice`);
    assert.ok(html.includes('<form method="post">'), `${outage.name}: the form again`);
    assert.ok(!html.includes('SECRET-KEY-R'), `${outage.name}: keys are not echoed`);
  }
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue', 'the link was not used');
  assert.equal(s.store.findUserByToken(token!)?.id, pinned.id, 'token unchanged');
  assert.equal(s.fake.tokenCalls().length, 2);

  // 키움이 답하고 거절했으면 (5xx 포함) 오늘 문구 그대로
  s.fake.reply('/oauth2/token', { status: 500, body: { return_code: 1, return_msg: '[1500:내부 오류]' } });
  const refused = await s.post(`/l/${raw}`, keysForm('KEY-R'));
  assert.equal(refused.status, 400);
  assert.ok((await refused.text()).includes(UNPIN));
});

test('a bug during the key check is a 500 that logs only the route and the error name, and keeps the link', async () => {
  const s = setup();
  const { user: pinned, token } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-R' });
  const raw = userLink(s.store, 'reissue', pinned);
  s.client.token = async () => { throw new RangeError(`bug near KEY-R ${raw}`); };
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  let status: number;
  try {
    status = (await s.post(`/l/${raw}`, keysForm('KEY-R'))).status;
  } finally {
    console.error = original;
  }
  assert.equal(status, 500);
  assert.deepEqual(logged, ['[app] POST /l/:token RangeError']);
  assert.equal(s.store.peekLink(raw)?.kind, 'reissue', 'the link was not used');
  assert.equal(s.store.findUserByToken(token!)?.id, pinned.id);
});

// ── 동의, 중단 ────────────────────────────────────────

test('consent link records the version without touching the token', async () => {
  const s = setup();
  const user = s.store.createUser({ name: '관리 화면 사용자', mode: 'mock', permissions: ['info'] });
  const token = s.store.issueToken(user.id);
  const tokenHash = s.store.getUser(user.id)!.tokenHash;
  const raw = userLink(s.store, 'consent', user);
  const page = await (await s.get(`/l/${raw}`)).text();
  for (const n of NOTICE_ITEMS) assert.ok(page.includes(`name="notice_${n.id}"`), n.id);
  assert.ok(page.includes('name="privacy"') && page.includes('name="age"'));
  assert.ok(page.includes('href="/privacy" target="_blank" rel="noopener"'));
  assert.ok(!page.includes('name="appKey"'), 'no key entry');

  const missing = consentForm();
  delete missing.age;
  assert.equal((await s.post(`/l/${raw}`, missing)).status, 400);
  assert.equal(s.store.getUser(user.id)?.consent, null);
  assert.equal(s.store.peekLink(raw)?.kind, 'consent');

  s.clock.t += MIN;
  const r = await s.post(`/l/${raw}`, consentForm());
  assert.equal(r.status, 200);
  assert.match(await r.text(), /동의를 기록했습니다/);
  const now = s.store.getUser(user.id)!;
  assert.deepEqual(now.consent, { version: NOTICE_VERSION, at: new Date(T0 + MIN).toISOString(), broker: 'kiwoom' });
  assert.equal(now.tokenHash, tokenHash);
  assert.equal(s.store.findUserByToken(token)?.id, user.id);
});

test('stop suspends', async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 'u@example.com', 'active');
  const raw = userLink(s.store, 'stop', user);
  const r = await s.post(`/l/${raw}`);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes(STOPPED));
  assert.equal(s.store.getUser(user.id)?.status, 'suspended');
  assert.equal((await s.api(token!, 'KEY-U')).status, 403);
});

// ── 상태별 ────────────────────────────────────────────

test("suspended user's link acts on nothing", async () => {
  const s = setup();
  const { user, token } = userWith(s.store, 's@example.com', 'suspended', { keyPin: 'KEY-S' });
  const before = { ...s.store.getUser(user.id)! };
  const kinds: LinkKind[] = ['invite', 'reissue', 'consent', 'stop'];
  for (const kind of kinds) {
    const raw = userLink(s.store, kind, user);
    for (const r of [await s.get(`/l/${raw}`), await s.post(`/l/${raw}`, keysForm('KEY-S'))]) {
      assert.equal(r.status, 403, kind);
      const html = await r.text();
      assert.ok(html.includes(SUSPENDED), kind);
      assert.ok(!html.includes('<form'), `${kind}: nothing to submit`);
    }
    assert.equal(s.store.peekLink(raw)?.kind, kind, `${kind} unused`);
  }
  assert.deepEqual(s.store.getUser(user.id), before);
  assert.equal(s.store.findUserByToken(token!)?.id, user.id);
  assert.equal(s.fake.calls.length, 0);
});

test("a deleted user's link is 404", async () => {
  const s = setup();
  const { user } = userWith(s.store, 'u@example.com', 'active');
  const raw = userLink(s.store, 'stop', user);
  s.store.deleteUser(user.id);
  for (const r of [await s.get(`/l/${raw}`), await s.post(`/l/${raw}`)]) {
    assert.equal(r.status, 404);
    assert.ok((await r.text()).includes(GONE));
  }
  assert.equal((await s.get('/l/nope')).status, 404);
});

test('an unknown token gives 404 on POST and changes nothing; a used or expired one gives 410', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'u@example.com', 'active');
  const expired = userLink(s.store, 'reissue', user);
  const before = readFileSync(s.file, 'utf8');
  for (const path of ['/l/nope', '/invite/nope', `/l/${'A'.repeat(43)}`]) {
    const r = await s.post(path, keysForm('KEY-A'));
    assert.equal(r.status, 404, path);
    assert.ok((await r.text()).includes(GONE), path);
  }
  assert.equal(readFileSync(s.file, 'utf8'), before, 'the store file is untouched');
  assert.equal(s.fake.calls.length, 0);

  // 남아 있는 기록: 쓰였거나 만료된 링크는 410
  const stop = userLink(s.store, 'stop', user);
  s.store.useLink(stop, 'stop');
  assert.equal((await s.post(`/l/${stop}`)).status, 410);
  s.clock.t += DAY + MIN;
  assert.equal((await s.post(`/l/${expired}`, keysForm('KEY-A'))).status, 410);
  assert.equal(s.store.getUser(user.id)?.status, 'active');
});

// ── 공개 POST 공통 ────────────────────────────────────

test('a link POST from another site or over 8 KB acts on nothing', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'u@example.com', 'active');
  const raw = userLink(s.store, 'stop', user);
  assert.equal((await s.post(`/l/${raw}`, {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await s.post(`/l/${raw}`, {}, { origin: null })).status, 403);
  assert.equal((await s.post(`/l/${raw}`, { pad: 'x'.repeat(9 * 1024) })).status, 413);
  assert.equal(s.store.getUser(user.id)?.status, 'active');
  assert.equal(s.store.peekLink(raw)?.kind, 'stop');
});

test('a link POST without cf-connecting-ip is refused and acts on nothing', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'u@example.com', 'active');
  const raw = userLink(s.store, 'stop', user);
  // 순서: 크기(413) → 같은 출처(403) → 접속 IP(400)
  assert.equal((await s.post(`/l/${raw}`, { pad: 'x'.repeat(9 * 1024) }, { ip: null, origin: 'https://evil.example' })).status, 413);
  assert.equal((await s.post(`/l/${raw}`, {}, { ip: null, origin: 'https://evil.example' })).status, 403);
  for (const ip of [null, 'not-an-ip']) {
    const r = await s.post(`/l/${raw}`, {}, { ip });
    assert.equal(r.status, 400, String(ip));
    assert.match(await r.text(), /접속 정보를 확인할 수 없습니다/);
  }
  assert.equal(s.store.getUser(user.id)?.status, 'active');
  assert.equal(s.store.peekLink(raw)?.kind, 'stop', 'the link was not used');
});

test('the old /invite/ path is the same link page', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'a@example.com', 'approved');
  s.store.updateUser(user.id, { consent: null });
  const code = s.store.createInvite(user.id);
  const html = await (await s.get(`/invite/${code}`)).text();
  for (const n of NOTICE_ITEMS) assert.ok(html.includes(`name="notice_${n.id}"`), n.id);
  assert.equal((await s.post(`/invite/${code}`, { appKey: 'KEY-A', secretKey: 'S' })).status, 400, 'consent needed here too');
  const r = await s.post(`/invite/${code}`, keysForm('KEY-A'));
  assert.equal(r.status, 200);
  assert.ok(COMBINED.test(await r.text()));
});

// ── 로그와 저장 파일 ──────────────────────────────────

test('link token never reaches the store file or the error log', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'u@example.com', 'active');
  const viaL = userLink(s.store, 'stop', user);
  const viaInvite = userLink(s.store, 'consent', user);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  // 저장이 실패하고, 그 오류 메시지에 토큰이 들어 있어도
  (s.store as unknown as { save: () => void }).save = () => {
    throw new Error(`cannot write ${viaL} ${viaInvite}`);
  };
  let statuses: number[];
  try {
    statuses = [(await s.post(`/l/${viaL}`)).status, (await s.post(`/invite/${viaInvite}`, consentForm())).status];
  } finally {
    console.error = original;
  }
  assert.deepEqual(statuses, [500, 500]);
  assert.ok(logged.some((line) => line.includes('/l/:token')), `route pattern logged: ${logged.join(' | ')}`);
  assert.ok(logged.some((line) => line.includes('/invite/:token')), `route pattern logged: ${logged.join(' | ')}`);
  for (const line of logged) {
    assert.ok(!line.includes(viaL) && !line.includes(viaInvite), `no token in the log: ${line}`);
  }
  const onDisk = readFileSync(s.file, 'utf8');
  assert.ok(!onDisk.includes(viaL) && !onDisk.includes(viaInvite), 'no token in the store file');
});

// ── 동의는 한 번 · 통합 키 복사 ───────────────────────

test('a user whose consent is on record for this notice version is not asked again: no checkboxes, and keys alone make the combined key', async () => {
  const s = setup();
  const { user: invitee } = userWith(s.store, 'a@example.com', 'approved');
  const { user: active } = userWith(s.store, 'u@example.com', 'active', { keyPin: 'KEY-B' });
  for (const [kind, user, appKey] of [['invite', invitee, 'KEY-A'], ['reissue', active, 'KEY-B']] as const) {
    const raw = userLink(s.store, kind, user);
    const shown = await (await s.get(`/l/${raw}`)).text();
    assert.ok(!shown.includes('name="privacy"') && !shown.includes('name="notice_') && !shown.includes('name="age"'), `${kind}: no consent checkboxes`);
    assert.ok(shown.includes(CONSENT_ON_FILE) && shown.includes('href="/privacy"'), `${kind}: says the earlier consent applies`);
    s.clock.t += MIN;
    const r = await s.post(`/l/${raw}`, { appKey, secretKey: `SECRET-${appKey}` });
    assert.equal(r.status, 200, kind);
    assert.ok(COMBINED.exec(await r.text())?.[0]?.endsWith(`.${appKey}.SECRET-${appKey}`), kind);
    assert.deepEqual(s.store.getUser(user.id)?.consent, { version: NOTICE_VERSION, at: new Date(T0).toISOString() }, `${kind}: the consent record is the application's`);
  }
});

test('a consent for an older notice version is asked again on the key page', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'a@example.com', 'approved');
  s.store.updateUser(user.id, { consent: { version: '2000-01-01', at: new Date(T0).toISOString() } });
  const raw = userLink(s.store, 'invite', user);
  const shown = await (await s.get(`/l/${raw}`)).text();
  assert.ok(shown.includes('name="privacy"') && !shown.includes(CONSENT_ON_FILE), 'checkboxes again');
  const refused = await s.post(`/l/${raw}`, { appKey: 'KEY-A', secretKey: 'SECRET-KEY-A' });
  assert.equal(refused.status, 400);
  assert.ok((await refused.text()).includes('책임 고지의 모든 항목을 확인해야 합니다.'));
  assert.equal(s.store.peekLink(raw)?.kind, 'invite', 'the link was not used');
  s.clock.t += MIN;
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 200);
  assert.deepEqual(s.store.getUser(user.id)?.consent, { version: NOTICE_VERSION, at: new Date(T0 + MIN).toISOString(), broker: 'kiwoom' });
});

test('the combined key page copies the key on a click and says so: one inline script, allowed by its sha256 hash only', async () => {
  const s = setup();
  const { user } = userWith(s.store, 'a@example.com', 'approved');
  const raw = userLink(s.store, 'invite', user);
  const r = await s.post(`/l/${raw}`, keysForm('KEY-A'));
  assert.equal(r.status, 200);
  const html = await r.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'one inline script');
  assert.ok(!/<script[^>]*\ssrc=/.test(html), 'no external script');
  const hash = createHash('sha256').update(scripts[0][1]).digest('base64');
  const csp = r.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes(`script-src 'sha256-${hash}'`), 'the CSP allows exactly that script');
  assert.ok(csp.includes("default-src 'none'") && !csp.includes("'unsafe-inline' 'self'") && !/script-src[^;]*unsafe/.test(csp), 'nothing else opens');
  assert.match(scripts[0][1], /navigator\.clipboard\.writeText/, 'copies to the clipboard');
  assert.ok(scripts[0][1].includes('복사되었습니다'), 'the copied message');
  assert.ok(!scripts[0][1].includes('kgw_') && !scripts[0][1].includes('KEY-A'), 'the key is not inside the script');
  assert.match(html, /<p[^>]*id="copy-status"[^>]*role="status"/, 'the message is announced');
  assert.ok(html.includes('누르면 복사됩니다'), 'the lead says a click copies');
  assert.match(html, /<div class="key"[^>]*id="combined-key"[^>]*role="button"[^>]*tabindex="0"/, 'the key works as a button, also from the keyboard');
});
