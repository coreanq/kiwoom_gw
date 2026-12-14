/** 실시간 접속 확인(probe): 토큰 만료 시각, 실시간 항목 00 등록 가능 여부, 같은 토큰으로 두 접속. 가짜 소켓으로 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Permission } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { KiwoomError } from '../src/brokers/kiwoom/errors.ts';
import { probeRealtime } from '../src/brokers/kiwoom/probe.ts';
import { SocketTimeout, type Socket } from '../src/brokers/kiwoom/socket.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { keyFingerprint } from '../src/brokers/kiwoom/index.ts';
import { ENDPOINTS, FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

type Msg = Record<string, unknown>;

/** 보낸 것에 바로 답하는 가짜 키움 웹소켓 */
class FakeSock implements Socket {
  sent: unknown[] = [];
  closed = false;
  private inbox: unknown[] = [];
  private failure: Error | null = null;
  private waiter: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private readonly server: FakeServer;

  constructor(server: FakeServer) {
    this.server = server;
  }

  send(m: unknown): void {
    this.sent.push(m);
    this.server.onSend(this, m as Msg);
  }

  next(ms: number): Promise<unknown> {
    if (this.inbox.length > 0) return Promise.resolve(this.inbox.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new SocketTimeout());
      }, ms);
      this.waiter = { resolve, reject, timer };
    });
  }

  close(): void {
    this.closed = true;
  }

  push(m: unknown): void {
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      const w = this.waiter;
      this.waiter = null;
      w.resolve(m);
    } else this.inbox.push(m);
  }

  fail(e: Error): void {
    this.failure = e;
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      const w = this.waiter;
      this.waiter = null;
      w.reject(e);
    }
  }
}

class FakeServer {
  sockets: FakeSock[] = [];
  /** 두 번째 접속이 로그인하면 첫 접속에 SYSTEM 을 보내고 끊는다 */
  displace = false;
  regReply: Msg = { trnm: 'REG', return_code: 0, return_msg: '' };
  loginReply: Msg = { trnm: 'LOGIN', return_code: 0, return_msg: '' };
  /** 첫 접속에 LOGIN 뒤 PING 을 보낸다 */
  ping = false;

  open = async (): Promise<Socket> => {
    const s = new FakeSock(this);
    this.sockets.push(s);
    return s;
  };

  onSend(s: FakeSock, m: Msg): void {
    if (typeof m !== 'object' || m === null) return;
    switch (m.trnm) {
      case 'LOGIN': {
        s.push(this.loginReply);
        const [first] = this.sockets;
        if (s !== first && this.displace) {
          first.push({ trnm: 'SYSTEM', code: 'R10001', message: '동일한 App key로 접속이 되었습니다.' });
          first.fail(new KiwoomError('키움 웹소켓 연결이 끊겼습니다.'));
        }
        if (s !== first && this.ping) first.push({ trnm: 'PING' });
        break;
      }
      case 'REG':
        s.push(this.regReply);
        break;
      case 'REMOVE':
        s.push({ trnm: 'REMOVE', return_code: 0, return_msg: '' });
        break;
    }
  }
}

const env = (server: FakeServer, waitMs = 30) => ({ open: server.open, token: 'TOKEN-1', deadline: Date.now() + 2000, waitMs });

test('both sessions stay logged in: REG 00 accepted and removed, first session not closed', async () => {
  const server = new FakeServer();
  const r = await probeRealtime(env(server));
  assert.deepEqual(r.register, { ok: true, returnCode: 0, message: '', removed: true, removeError: null });
  assert.equal(r.twoSessions.firstLogin.ok, true);
  assert.equal(r.twoSessions.secondLogin.ok, true);
  assert.equal(r.twoSessions.firstClosed, false);
  assert.deepEqual(r.twoSessions.firstMessages, []);
  const [a, b] = server.sockets;
  assert.deepEqual(a.sent, [
    { trnm: 'LOGIN', token: 'TOKEN-1' },
    { trnm: 'REG', grp_no: '1', refresh: '1', data: [{ item: [''], type: ['00'] }] },
    { trnm: 'REMOVE', grp_no: '1', data: [{ item: [''], type: ['00'] }] },
  ]);
  assert.deepEqual(b.sent, [{ trnm: 'LOGIN', token: 'TOKEN-1' }]);
});

test('the second login displacing the first is reported with what Kiwoom sent', async () => {
  const server = new FakeServer();
  server.displace = true;
  const r = await probeRealtime(env(server, 500));
  assert.equal(r.twoSessions.secondLogin.ok, true);
  assert.equal(r.twoSessions.firstClosed, true);
  assert.equal(r.twoSessions.firstError, '키움 웹소켓 연결이 끊겼습니다.');
  assert.deepEqual(r.twoSessions.firstMessages, [{ trnm: 'SYSTEM', code: 'R10001', message: '동일한 App key로 접속이 되었습니다.' }]);
  assert.match(r.twoSessions.explanation, /끊/);
});

test('a refused REG is reported, not removed, and the session check still runs', async () => {
  const server = new FakeServer();
  server.regReply = { trnm: 'REG', return_code: 1, return_msg: '등록 권한이 없습니다' };
  const r = await probeRealtime(env(server));
  assert.equal(r.register.ok, false);
  assert.equal(r.register.returnCode, 1);
  assert.match(r.register.message, /등록 권한이 없습니다/);
  assert.equal(r.register.removed, false);
  assert.ok(!server.sockets[0].sent.some((m) => (m as Msg).trnm === 'REMOVE'));
  assert.equal(r.twoSessions.secondLogin.ok, true);
});

test('a refused first login skips the rest with the reason', async () => {
  const server = new FakeServer();
  server.loginReply = { trnm: 'LOGIN', return_code: 100013, return_msg: 'Token이 유효하지 않습니다 CODE=8005' };
  const r = await probeRealtime(env(server));
  assert.equal(r.twoSessions.firstLogin.ok, false);
  assert.match(String(r.twoSessions.firstLogin.error), /Token/);
  assert.equal(r.register.ok, false);
  assert.equal(server.sockets.length, 1, 'no second session without a first one');
});

test('PING on the first session while waiting is answered and not reported', async () => {
  const server = new FakeServer();
  server.ping = true;
  const r = await probeRealtime(env(server, 50));
  assert.deepEqual(r.twoSessions.firstMessages, []);
  assert.deepEqual(server.sockets[0].sent.at(-1), { trnm: 'PING' });
});

test('the wait never runs past the deadline', async () => {
  const server = new FakeServer();
  const started = Date.now();
  const r = await probeRealtime({ open: server.open, token: 'T', deadline: Date.now() + 100, waitMs: 5000 });
  assert.ok(Date.now() - started < 1000);
  assert.ok(r.twoSessions.waitedMs <= 150);
});

// ── 앱을 거쳐서 ─────────────────────────────────────────

function setupApp(permissions: Permission[] = ['info']) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-probe-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const server = new FakeServer();
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store,
    brokers: kiwoomOnly({
      client: new KiwoomClient(ENDPOINTS, fake.fetch, { openSocket: server.open, wsBudgetMs: 2000 }), fillCheckWaitsMs: [0], probeWaitMs: 20,
    }),
    orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  store.updateUser(user.id, { keyPin: keyFingerprint('APPKEY-1') }); // 키가 이미 묶인 사용자 (처음 묶기는 binding.test.ts)
  const get = (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}.APPKEY-1.SECRET-1` } });
  return { fake, server, get };
}

test('GET /api/probe/realtime reports the token times as Kiwoom gave them and closes every socket', async () => {
  const { get, fake, server } = setupApp();
  const r = await get('/api/probe/realtime');
  assert.equal(r.status, 200);
  const body: any = await r.json();
  const issued = fake.tokenCalls().length;
  assert.equal(issued, 1);
  assert.match(body.token.expiresDt, /^\d{14}$/);
  assert.match(body.token.issuedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} KST$/);
  assert.match(body.token.expiresAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} KST$/);
  assert.equal(body.register.ok, true);
  assert.equal(body.twoSessions.firstClosed, false);
  assert.match(body.explanation, /주문/);
  assert.equal(fake.apiCalls().length, 0, 'no REST call besides the token');
  assert.equal(server.sockets.length, 2);
  assert.ok(server.sockets.every((s) => s.closed), 'every socket is closed');
  assert.ok(!JSON.stringify(body).includes('tok-'), 'the token itself is never shown');
});

test('probe needs the info permission', async () => {
  const { get, fake } = setupApp(['balance']);
  assert.equal((await get('/api/probe/realtime')).status, 403);
  assert.equal(fake.calls.length, 0);
});
