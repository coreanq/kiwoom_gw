import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { Store, type Permission } from '../src/store.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { FakeKiwoom, currentConsent, kiwoomOnly } from './helpers.ts';

/** 키움 WebSocket 흉내: LOGIN → CNSRLST → CNSRREQ(연속조회), PING 도 보낸다 */
class FakeKiwoomWs {
  server: WebSocketServer;
  received: Array<Record<string, unknown>> = [];
  paths: string[] = [];
  pingEchoed = false;
  closedSockets = 0;
  expiredTokens = new Set<string>();
  silent = false;
  searchError: string | null = null;
  /** 응답마다 이만큼 늦게 보낸다 */
  delayMs = 0;
  /** 조건검색이 끝없이 "다음 있음" 으로 답한다 */
  endless = false;

  constructor() {
    this.server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.server.on('connection', (ws: WebSocket, req) => {
      this.paths.push(req.url ?? '');
      let listed = false;
      ws.on('close', () => { this.closedSockets += 1; });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        this.received.push(msg);
        if (this.silent) return;
        const send = (o: unknown) => {
          if (this.delayMs === 0) ws.send(JSON.stringify(o));
          else setTimeout(() => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o)); }, this.delayMs);
        };
        switch (msg.trnm) {
          case 'LOGIN':
            if (this.expiredTokens.has(String(msg.token))) {
              send({ trnm: 'LOGIN', return_code: 100013, return_msg: 'Token이 유효하지 않습니다 CODE=8005' });
            } else {
              send({ trnm: 'PING' });
              send({ trnm: 'LOGIN', return_code: 0, return_msg: '' });
            }
            break;
          case 'PING':
            this.pingEchoed = true;
            break;
          case 'CNSRLST':
            listed = true;
            send({ trnm: 'CNSRLST', return_code: 0, return_msg: '', data: [['0', '급등주'], ['1', '눌림목']] });
            break;
          case 'CNSRREQ':
            if (this.searchError) {
              send({ trnm: 'CNSRREQ', return_code: 1, return_msg: this.searchError });
            } else if (!listed) {
              send({ trnm: 'CNSRREQ', return_code: 1, return_msg: '조건검색 목록 조회를 먼저 하세요' });
            } else if (this.endless) {
              send({ trnm: 'CNSRREQ', seq: msg.seq, return_code: 0, cont_yn: 'Y', next_key: `k${String(msg.next_key)}`,
                data: [{ '9001': 'A005930', '302': '삼성전자', '10': '000075000' }] });
            } else if (msg.next_key !== 'n1') {
              send({ trnm: 'CNSRREQ', seq: msg.seq, return_code: 0, cont_yn: 'Y', next_key: 'n1',
                data: [{ '9001': 'A005930', '302': '삼성전자', '10': '000075000', '11': '-00000100', '12': '-00000130', '13': '010386116' }] });
            } else {
              send({ trnm: 'CNSRREQ', seq: msg.seq, return_code: 0, cont_yn: 'N', next_key: '',
                data: [{ '9001': 'Q500001', '302': '어떤ETN', '10': '-00010000', '11': '000000000', '12': '000001500', '13': '000000010' }] });
            }
            break;
          default:
        }
      });
    });
  }

  url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  trnms(): string[] {
    return this.received.map((m) => String(m.trnm));
  }
}

const servers: FakeKiwoomWs[] = [];
after(() => {
  for (const s of servers) {
    for (const c of s.server.clients) c.terminate();
    s.server.close();
  }
});

async function setup(permissions: Permission[] = ['condition']) {
  const ws = new FakeKiwoomWs();
  servers.push(ws);
  await new Promise((resolve) => ws.server.once('listening', resolve));
  const rest = new FakeKiwoom();
  const endpoints = { real: { rest: 'https://api.test', ws: 'ws://unused' }, mock: { rest: 'https://mockapi.test', ws: ws.url() } };
  const client = new KiwoomClient(endpoints, rest.fetch, { wsBudgetMs: 500 });
  const dir = mkdtempSync(join(tmpdir(), 'kb-cond-'));
  const store = new Store(join(dir, 'users.json'));
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client }), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: 'a', mode: 'mock', permissions });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  const headers = { authorization: `Bearer ${token}.K.S` };
  const get = (p: string) => app.request(p, { headers });
  const post = (p: string) => app.request(p, { method: 'POST', headers });
  return { ws, rest, get, post };
}

test('condition list logs in with the user\'s token and returns seq/name pairs', async () => {
  const { ws, rest, get } = await setup();
  const r = await get('/api/conditions');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { conditions: [{ seq: '0', name: '급등주' }, { seq: '1', name: '눌림목' }] });
  assert.deepEqual(ws.paths, ['/api/dostk/websocket']);
  assert.equal(ws.received[0].trnm, 'LOGIN');
  assert.match(String(ws.received[0].token), /^tok-K-S-/);
  assert.equal(rest.tokenCalls().length, 1);
});

test('server PING is echoed back', async () => {
  const { ws, get } = await setup();
  await get('/api/conditions');
  assert.equal(ws.pingEchoed, true);
});

test('search lists first, follows continuation, and normalizes items', async () => {
  const { ws, post } = await setup();
  const r = await post('/api/conditions/0/search');
  assert.equal(r.status, 200);
  const body = (await r.json()) as { seq: string; items: Array<Record<string, unknown>> };
  assert.equal(body.seq, '0');
  assert.deepEqual(body.items, [
    { code: '005930', name: '삼성전자', price: 75000, change: -100, changeRate: -0.13, volume: 10386116 },
    { code: '500001', name: '어떤ETN', price: 10000, change: 0, changeRate: 1.5, volume: 10 },
  ]);
  assert.deepEqual(ws.trnms(), ['LOGIN', 'PING', 'CNSRLST', 'CNSRREQ', 'CNSRREQ']);
  const reqs = ws.received.filter((m) => m.trnm === 'CNSRREQ');
  assert.deepEqual(reqs[0], { trnm: 'CNSRREQ', seq: '0', search_type: '0', stex_tp: 'K', cont_yn: 'N', next_key: '' });
  assert.equal(reqs[1].cont_yn, 'Y');
  assert.equal(reqs[1].next_key, 'n1');
});

test('each request closes its socket (no session kept open)', async () => {
  const { ws, get, post } = await setup();
  await get('/api/conditions');
  await post('/api/conditions/1/search');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ws.closedSockets, 2);
});

test('expired token at LOGIN: re-issue once and retry', async () => {
  const { ws, rest, get } = await setup();
  ws.expiredTokens.add('tok-K-S-1');
  const r = await get('/api/conditions');
  assert.equal(r.status, 200);
  assert.equal(rest.tokenCalls().length, 2);
});

test('Kiwoom error during search becomes a 422 with its message', async () => {
  const { ws, post } = await setup();
  ws.searchError = '[1999:조건식이 없습니다]';
  const r = await post('/api/conditions/3/search');
  assert.equal(r.status, 422);
  assert.match(((await r.json()) as { error: string }).error, /조건식이 없습니다/);
});

test('no answer from Kiwoom times out instead of hanging', async () => {
  const { ws, get } = await setup();
  ws.silent = true;
  const started = Date.now();
  const r = await get('/api/conditions');
  assert.ok(r.status >= 500);
  assert.ok(Date.now() - started < 3000);
});

test('without condition permission no socket is opened', async () => {
  const { ws, get, post } = await setup(['info']);
  assert.equal((await get('/api/conditions')).status, 403);
  assert.equal((await post('/api/conditions/0/search')).status, 403);
  assert.equal(ws.paths.length, 0);
});

test('bad condition seq is 400', async () => {
  const { ws, post } = await setup();
  assert.equal((await post('/api/conditions/abc/search')).status, 400);
  assert.equal(ws.paths.length, 0);
});

test('the whole search has one time budget, not a fresh timeout per step', async () => {
  const { ws, post } = await setup();
  ws.delayMs = 150; // 4 replies x 150ms = 600ms > 500ms budget, but each step alone is under 500ms
  const started = Date.now();
  const r = await post('/api/conditions/0/search');
  assert.ok(r.status >= 500, `expected a timeout, got ${r.status}`);
  assert.ok(Date.now() - started < 1000);
});

test('search says when it stopped at the page cap while Kiwoom had more', async () => {
  const { ws, post } = await setup();
  ws.endless = true;
  const body = (await (await post('/api/conditions/0/search')).json()) as { items: unknown[]; truncated: boolean };
  assert.equal(ws.received.filter((m) => m.trnm === 'CNSRREQ').length, 10);
  assert.equal(body.items.length, 10);
  assert.equal(body.truncated, true);
});

test('a complete search is not marked truncated', async () => {
  const { post } = await setup();
  const body = (await (await post('/api/conditions/0/search')).json()) as { truncated: boolean };
  assert.equal(body.truncated, false);
});

test('the API reports changes: null on the first search, entered/exited lists afterwards', async () => {
  const { post } = await setup();
  const first = (await (await post('/api/conditions/0/search')).json()) as { changes: unknown };
  assert.equal(first.changes, null);
  const second = (await (await post('/api/conditions/0/search')).json()) as { changes: { since: string; entered: unknown[]; exited: unknown[] } };
  assert.match(second.changes.since, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d KST$/);
  assert.deepEqual(second.changes.entered, []);
  assert.deepEqual(second.changes.exited, []);
});
