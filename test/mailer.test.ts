import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { cloudflareSender, Mailer, type MailMessage, type SendFn } from '../src/mailer.ts';

const BUDGET = { confirm: 50, recover: 20, admin: 30, monthly: 2700 };
/** KST 로 2026-12-11 12:00:00 */
const T0 = Date.UTC(2026, 11, 11, 3, 0, 0);
const MIN = 60_000;
const DAY = 24 * 3600_000;

const msg = (to: string): MailMessage => ({ to, subject: '제목', text: '본문', html: '<p>본문</p>' });

function setup(opts: { budget?: Partial<typeof BUDGET>; send?: SendFn; file?: string } = {}) {
  const file = opts.file ?? join(mkdtempSync(join(tmpdir(), 'kb-mail-')), 'mail.json');
  const clock = { t: T0 };
  const sent: MailMessage[] = [];
  const send: SendFn = opts.send ?? (async (m) => { sent.push(m); return { ok: true, status: 200 }; });
  const make = () => new Mailer({ file, send, now: () => clock.t, budget: { ...BUDGET, ...opts.budget } });
  return { file, clock, sent, mailer: make(), make };
}

test('request shape matches the Cloudflare REST API', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    return new Response(JSON.stringify({ success: true, errors: [], result: { delivered: ['a@example.com'], permanent_bounces: [], queued: [] } }), { status: 200 });
  }) as typeof fetch;
  const send = cloudflareSender({ accountId: 'acc123', apiToken: 'tok-fake', from: 'no-reply@example.com', replyTo: 'op@example.com' }, fetchImpl);
  const r = await send(msg('a@example.com'));
  assert.deepEqual(r, { ok: true, status: 200 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acc123/email/sending/send');
  assert.equal(calls[0].init.method, 'POST');
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('authorization'), 'Bearer tok-fake');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    to: 'a@example.com',
    from: { address: 'no-reply@example.com', name: '키움 중계 서버' },
    reply_to: 'op@example.com',
    subject: '제목',
    text: '본문',
    html: '<p>본문</p>',
  });
});

test('request omits reply_to when there is no operator contact', async () => {
  let body: Record<string, unknown> = {};
  const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init!.body));
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
  await cloudflareSender({ accountId: 'a', apiToken: 't', from: 'no-reply@example.com', replyTo: null }, fetchImpl)(msg('a@example.com'));
  assert.ok(!('reply_to' in body));
});

test('sender is not ok on HTTP errors, success:false or a network failure', async () => {
  const mk = (res: () => Response | Promise<Response>) =>
    cloudflareSender({ accountId: 'a', apiToken: 't', from: 'f@example.com', replyTo: null }, (async () => res()) as typeof fetch);
  assert.deepEqual(await mk(() => new Response('{"success":false,"errors":[{"code":1}]}', { status: 200 }))(msg('a@example.com')), { ok: false, status: 200 });
  assert.deepEqual(await mk(() => new Response('{}', { status: 429 }))(msg('a@example.com')), { ok: false, status: 429 });
  assert.deepEqual(await mk(() => new Response('not json', { status: 200 }))(msg('a@example.com')), { ok: false, status: 200 });
  assert.deepEqual(await mk(() => { throw new Error('down'); })(msg('a@example.com')), { ok: false, status: 0 });
});

test('confirm budget 50 per day then budget', async () => {
  const { mailer, clock } = setup();
  for (let i = 0; i < 50; i++) {
    assert.equal(await mailer.send('confirm', msg(`u${i}@example.com`)), 'sent');
  }
  assert.equal(mailer.allow('confirm', 'u50@example.com'), 'budget');
  assert.equal(await mailer.send('confirm', msg('u50@example.com')), 'budget');
  assert.equal(mailer.stats().sent.confirm, 50);
  // 다음 KST 날
  clock.t += DAY;
  assert.equal(mailer.allow('confirm', 'u50@example.com'), 'ok');
});

test('allow counts nothing', async () => {
  const { mailer } = setup();
  for (let i = 0; i < 5; i++) assert.equal(mailer.allow('confirm', 'a@example.com'), 'ok');
  assert.equal(mailer.stats().monthTotal, 0);
});

test('admin budget is separate', async () => {
  const { mailer } = setup({ budget: { confirm: 1, recover: 1, admin: 2 } });
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'sent');
  assert.equal(await mailer.send('recover', msg('b@example.com')), 'sent');
  assert.equal(await mailer.send('confirm', msg('c@example.com')), 'budget');
  assert.equal(await mailer.send('admin', msg('d@example.com')), 'sent');
  assert.equal(await mailer.send('admin', msg('e@example.com')), 'sent');
  assert.equal(await mailer.send('admin', msg('f@example.com')), 'budget');
  assert.deepEqual(mailer.stats().sent, { confirm: 1, recover: 1, admin: 2 });
});

test('a send that keeps a reserve stops while that many are left today, exactly, even when sent at once; others may use the reserve', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sent: MailMessage[] = [];
  const { mailer } = setup({ send: async (m) => { sent.push(m); await gate; return { ok: true, status: 200 }; } });
  // 운영자 발송 30통 중 마지막 10통은 남긴다: 한꺼번에 25통을 보내도 20통만 나간다
  const outcomes = Promise.all(Array.from({ length: 25 }, (_, i) => mailer.send('admin', msg(`r${i}@example.com`), 10)));
  release();
  const counts = new Map<string, number>();
  for (const o of await outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries(counts), { sent: 20, reserve: 5 });
  assert.equal(mailer.allow('admin', 'x@example.com', 10), 'reserve');
  assert.equal(mailer.allow('admin', 'x@example.com'), 'ok', 'without a reserve the last ten may go');
  assert.equal(await mailer.send('admin', msg('approval@example.com')), 'sent');
  assert.equal(mailer.stats().sent.admin, 21);
});

test('same address: second confirm within 10 minutes is throttled', async () => {
  const { mailer, clock } = setup();
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'sent');
  clock.t += 9 * MIN;
  assert.equal(mailer.allow('confirm', 'a@example.com'), 'throttled');
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'throttled');
  // recover 도 같은 주소 제한을 함께 쓴다
  assert.equal(mailer.allow('recover', 'a@example.com'), 'throttled');
  assert.equal(mailer.allow('confirm', 'A@Example.com'), 'throttled');
  clock.t += 2 * MIN;
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'sent');
  assert.equal(mailer.stats().sent.confirm, 2);
});

test('fourth in a day is throttled', async () => {
  const { mailer, clock } = setup();
  for (let i = 0; i < 3; i++) {
    assert.equal(await mailer.send('confirm', msg('a@example.com')), 'sent');
    clock.t += 11 * MIN;
  }
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'throttled');
  assert.equal(mailer.allow('recover', 'a@example.com'), 'throttled');
  // 다음 날에는 다시 가능
  clock.t += DAY;
  assert.equal(mailer.allow('confirm', 'a@example.com'), 'ok');
});

test('admin mails skip the per-address throttle', async () => {
  const { mailer } = setup();
  for (let i = 0; i < 4; i++) assert.equal(await mailer.send('admin', msg('a@example.com')), 'sent');
  assert.equal(mailer.allow('admin', 'a@example.com'), 'ok');
});

test('monthly cap leaves only admin', async () => {
  const { mailer, clock } = setup({ budget: { monthly: 3 } });
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'sent');
  assert.equal(await mailer.send('recover', msg('b@example.com')), 'sent');
  assert.equal(await mailer.send('admin', msg('c@example.com')), 'sent');
  assert.equal(mailer.stats().monthTotal, 3);
  assert.equal(await mailer.send('confirm', msg('d@example.com')), 'budget');
  assert.equal(await mailer.send('recover', msg('e@example.com')), 'budget');
  assert.equal(await mailer.send('admin', msg('f@example.com')), 'sent');
  // 다음 달에는 풀린다
  clock.t = Date.UTC(2027, 0, 1, 3, 0, 0);
  assert.equal(mailer.stats().month, '2027-01');
  assert.equal(mailer.stats().monthTotal, 0);
  assert.equal(mailer.allow('confirm', 'd@example.com'), 'ok');
});

test('day and month are KST', () => {
  const { mailer, clock } = setup();
  // UTC 12-31 15:30 = KST 01-01 00:30
  clock.t = Date.UTC(2026, 11, 31, 15, 30, 0);
  assert.equal(mailer.stats().day, '2027-01-01');
  assert.equal(mailer.stats().month, '2027-01');
  clock.t = Date.UTC(2026, 11, 31, 14, 59, 0);
  assert.equal(mailer.stats().day, '2026-12-31');
});

test('429 blocks public kinds until KST midnight', async () => {
  let status = 429;
  const { mailer, clock } = setup({ send: async () => ({ ok: status === 200, status }) });
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'failed');
  const midnight = Date.UTC(2026, 11, 11, 15, 0, 0); // KST 12-12 00:00
  assert.equal(mailer.stats().blockedUntil, new Date(midnight).toISOString());
  status = 200;
  assert.equal(mailer.allow('confirm', 'b@example.com'), 'budget');
  assert.equal(mailer.allow('recover', 'c@example.com'), 'budget');
  assert.equal(mailer.allow('admin', 'd@example.com'), 'ok');
  assert.equal(await mailer.send('confirm', msg('b@example.com')), 'budget');
  assert.equal(await mailer.send('admin', msg('d@example.com')), 'sent');
  clock.t = midnight - 1;
  assert.equal(mailer.allow('confirm', 'b@example.com'), 'budget');
  clock.t = midnight;
  assert.equal(mailer.allow('confirm', 'b@example.com'), 'ok');
  assert.equal(mailer.stats().blockedUntil, null);
});

test('failures are not counted and not retried', async () => {
  let calls = 0;
  let res: { ok: boolean; status: number } | Error = { ok: false, status: 503 };
  const { mailer } = setup({ send: async () => { calls++; if (res instanceof Error) throw res; return res; } });
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'failed');
  assert.equal(calls, 1);
  assert.equal(mailer.stats().sent.confirm, 0);
  assert.equal(mailer.stats().blockedUntil, null);
  // 실패는 주소 제한에도 안 들어간다: 바로 다시 요청 가능
  assert.equal(mailer.allow('confirm', 'a@example.com'), 'ok');
  res = new Error('network down');
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'failed');
  assert.equal(calls, 2);
});

const tick = () => new Promise<void>((r) => setImmediate(r));

test('two concurrent sends to the same address: one sent, one throttled', async () => {
  const calls: string[] = [];
  const { mailer } = setup({ send: async (m) => { calls.push(m.to); await tick(); return { ok: true, status: 200 }; } });
  const r = await Promise.all([mailer.send('confirm', msg('a@example.com')), mailer.send('confirm', msg('a@example.com'))]);
  assert.deepEqual([...r].sort(), ['sent', 'throttled']);
  assert.equal(calls.length, 1);
  assert.equal(mailer.stats().sent.confirm, 1);
});

test('two concurrent sends to different addresses with budget 1: one sent, one budget', async () => {
  let calls = 0;
  const { mailer } = setup({ budget: { confirm: 1 }, send: async () => { calls++; await tick(); return { ok: true, status: 200 }; } });
  const r = await Promise.all([mailer.send('confirm', msg('a@example.com')), mailer.send('confirm', msg('b@example.com'))]);
  assert.deepEqual([...r].sort(), ['budget', 'sent']);
  assert.equal(calls, 1);
  assert.equal(mailer.stats().sent.confirm, 1);
  assert.equal(mailer.stats().monthTotal, 1);
});

test('a failed send restores the counters and the address entry', async () => {
  let ok = false;
  const { mailer, clock } = setup({ send: async () => { await tick(); return { ok, status: ok ? 200 : 503 }; } });
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'failed');
  assert.deepEqual(mailer.stats().sent, { confirm: 0, recover: 0, admin: 0 });
  assert.equal(mailer.stats().monthTotal, 0);
  assert.equal(mailer.allow('confirm', 'a@example.com'), 'ok');
  ok = true;
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'sent');
  // 이미 한 번 보낸 주소로의 실패는 이전 기록(마지막 시각·횟수)으로 정확히 되돌린다
  clock.t += 11 * MIN;
  ok = false;
  assert.equal(await mailer.send('confirm', msg('a@example.com')), 'failed');
  assert.equal(mailer.stats().sent.confirm, 1);
  assert.equal(mailer.stats().monthTotal, 1);
  assert.equal(mailer.allow('confirm', 'a@example.com'), 'ok');
});

test('counters survive a restart', async () => {
  const s = setup();
  await s.mailer.send('confirm', msg('a@example.com'));
  await s.mailer.send('recover', msg('b@example.com'));
  const again = s.make();
  assert.deepEqual(again.stats().sent, { confirm: 1, recover: 1, admin: 0 });
  assert.equal(again.stats().monthTotal, 2);
  assert.equal(again.allow('confirm', 'a@example.com'), 'throttled');
});

test('a 429 block survives a restart', async () => {
  const s = setup({ send: async () => ({ ok: false, status: 429 }) });
  await s.mailer.send('confirm', msg('a@example.com'));
  const again = s.make();
  assert.equal(again.allow('confirm', 'z@example.com'), 'budget');
});

test('a corrupt counter file starts fresh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-mail-'));
  const file = join(dir, 'mail.json');
  // 깨진 파일
  writeFileSync(file, '{not json');
  const { mailer } = setup({ file });
  assert.equal(mailer.stats().monthTotal, 0);
});

test('addresses are stored hashed', async () => {
  const { mailer, file } = setup();
  await mailer.send('confirm', msg('Secret.Person@example.com'));
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.toLowerCase().includes('secret.person'));
  assert.ok(!raw.includes('example.com'));
  const hash = createHash('sha256').update('secret.person@example.com').digest('hex');
  assert.ok(raw.includes(hash));
});

test('no real network: the Mailer only calls the injected sender', async () => {
  const { mailer, sent } = setup();
  await mailer.send('admin', msg('a@example.com'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'a@example.com');
});
