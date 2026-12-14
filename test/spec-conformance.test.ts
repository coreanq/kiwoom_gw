/**
 * 키움 명세 대조: 우리가 보내는 TR 마다 경로, 요청 필드 이름, 읽는 목록 키, 읽는 응답 필드 이름이
 * 키움 명세(test/fixtures/kiwoom-spec.json, 명세 표에서 스크립트로 뽑은 것)에 있는지 본다.
 * 가짜 키움 테스트는 우리 가정을 그대로 되돌려 주기만 하므로, 이름 오타·없는 필드는 여기서 잡는다.
 *
 * 방법: KiwoomClient.call 을 기록하는 것으로 바꿔 끼우고, 응답은 명세 필드로 채운 객체를 Proxy 로 감싸
 * 코드가 읽는 필드 이름을 모두 기록한다. 그리고 모든 기능 주소를 한 번씩 부른다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { KiwoomClient, type KiwoomRequest, type KiwoomResult } from '../src/brokers/kiwoom/client.ts';
import { keyFingerprint, type KiwoomCreds } from '../src/brokers/kiwoom/index.ts';
import type { Mode } from '../src/store.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { ENDPOINTS, currentConsent, kiwoomOnly } from './helpers.ts';

interface TrSpec {
  path: string;
  request: string[];
  /** 요청 필드 중 명세가 필수(Y)로 표시한 것 */
  required: string[];
  response: string[];
  lists: Record<string, string[]>;
}

const SPEC = (JSON.parse(readFileSync(new URL('./fixtures/kiwoom-spec.json', import.meta.url), 'utf8')) as { trs: Record<string, TrSpec> }).trs;

interface Recorded {
  apiId: string;
  path: string;
  body: Record<string, unknown>;
  /** 읽은 필드: 최상위는 "필드", 목록 줄은 "목록키[].필드" */
  reads: Set<string>;
}

/** 읽는 필드를 모두 적어 두는 Proxy. 목록(배열) 안의 줄도 감싼다 */
function watch(obj: Record<string, unknown>, reads: Set<string>, prefix: string): Record<string, unknown> {
  return new Proxy(obj, {
    get(target, key, receiver) {
      if (typeof key === 'symbol' || key === 'then' || key === 'toJSON') return Reflect.get(target, key, receiver);
      reads.add(prefix + key);
      const v = Reflect.get(target, key, receiver);
      if (Array.isArray(v)) {
        return v.map((row) => (row && typeof row === 'object' ? watch(row as Record<string, unknown>, reads, `${key}[].`) : row));
      }
      return v;
    },
  });
}

/** 명세의 응답 필드를 모두 "1" 로 채운 응답을 돌려주고, 보낸 요청과 읽은 필드를 기록한다 */
class RecordingClient extends KiwoomClient {
  calls: Recorded[] = [];

  override async call(_owner: string, _mode: Mode, _creds: KiwoomCreds, req: KiwoomRequest): Promise<KiwoomResult> {
    const rec: Recorded = { apiId: req.apiId, path: req.path, body: { ...req.body }, reads: new Set() };
    this.calls.push(rec);
    const spec = SPEC[req.apiId];
    const data: Record<string, unknown> = {};
    if (spec) {
      for (const f of spec.response) data[f] = '1';
      for (const [key, fields] of Object.entries(spec.lists)) data[key] = [Object.fromEntries(fields.map((f) => [f, '1']))];
    }
    return { data: watch(data, rec.reads, ''), contYn: 'N', nextKey: '' };
  }
}

/** 모든 키움 응답에 붙는 공통 필드 (필드 표에는 없음) */
const ENVELOPE = ['return_code', 'return_msg'];

/**
 * 명세에 없지만 알고 읽는 필드 (읽어도 해가 없는 것만, 이유와 함께).
 * apiId → 읽은 필드("목록키[].필드" 또는 "필드")
 */
const KNOWN_EXTRA_READS: Record<string, Record<string, string>> = {
  ka10076: { 'cntr[].tm': '미체결(ka10075)과 같은 줄 변환(orderRow)을 써서 tm 을 먼저 보고, 없으면 ord_tm 을 읽는다' },
};

type Drive = { method?: 'GET' | 'POST'; path: string; body?: Record<string, unknown> };

/** 모든 기능을 한 번씩 (선택 값도 넣어서) */
const DRIVES: Drive[] = [
  { path: '/api/me' },
  { path: '/api/stocks/005930' },
  { path: `/api/stocks/search?q=${encodeURIComponent('삼성')}` },
  { path: '/api/stocks/005930/chart?period=tick&unit=3' },
  { path: '/api/stocks/005930/chart?period=minute&unit=5&date=20261201' },
  { path: '/api/stocks/005930/chart?period=day&date=20261201' },
  { path: '/api/stocks/005930/chart?period=week' },
  { path: '/api/stocks/005930/chart?period=month' },
  { path: '/api/stocks/005930/chart?period=year' },
  { path: '/api/stocks/005930/orderbook' },
  { path: '/api/stocks/005930/profile' },
  { path: '/api/stocks/005930/investors?date=20261201&by=qty&count=5' },
  { path: '/api/stocks/005930/investors/total?from=20261101&to=20261201&by=amount' },
  { path: '/api/market/investors?investor=institution&market=kospi' },
  { path: '/api/stocks/005930/strength' },
  { path: '/api/stocks/005930/strength?period=day' },
  { path: '/api/stocks/005930/after-hours' },
  { path: '/api/stocks/005930/short?from=20261101&to=20261201' },
  { path: '/api/stocks/005930/credit?date=20261201' },
  ...['change', 'volume', 'amount', 'surge', 'expected', 'credit', 'after-hours', 'after-market', 'foreign', 'institution', 'investor', 'streak']
    .flatMap((k) => [{ path: `/api/rankings/${k}` }, ...(['volume', 'amount', 'credit', 'streak'].includes(k) ? [] : [{ path: `/api/rankings/${k}?direction=down` }])]),
  { path: `/api/themes?q=${encodeURIComponent('반도체')}` },
  { path: '/api/themes?code=005930&days=5' },
  { path: '/api/themes/319?days=3' },
  { path: '/api/sectors?market=kosdaq' },
  { path: '/api/sectors/013/stocks' },
  { path: '/api/sectors/investors?date=20261201&by=qty' },
  ...['info', 'returns', 'daily', 'intraday', 'trades', 'investors', 'intraday-investors', 'nav'].map((v) => ({ path: `/api/etf/069500?view=${v}` })),
  { path: '/api/etfs' },
  { path: `/api/news?q=${encodeURIComponent('외국인')}&code=005930&date=20261201&press=24` },
  { path: '/api/news/20261117-00083000-24-02' },
  { path: '/api/index/001' },
  { path: '/api/index/101/chart?period=day&date=20261201' },
  { path: '/api/index/001/chart?period=minute&unit=5&date=20261201' },
  { path: '/api/balance' },
  { path: '/api/cash' },
  { path: '/api/orders/open' },
  { path: '/api/orders/filled' },
  { path: '/api/orders/1?code=005930' },
  { path: '/api/orders/2?code=005930' },
  { path: '/api/orders/available?code=005930&side=buy&price=75000' },
  { method: 'POST', path: '/api/orders/buy', body: { code: '005930', qty: 1, type: 'limit', price: 75000, confirm: true } },
  { method: 'POST', path: '/api/orders/sell', body: { code: '005930', qty: 1, type: 'market', confirm: true } },
  { method: 'POST', path: '/api/orders/cancel', body: { orderNo: '1', code: '005930', qty: 1, confirm: true } },
  { method: 'POST', path: '/api/orders/modify', body: { orderNo: '1', code: '005930', qty: 1, price: 74000, confirm: true } },
  { path: '/api/orders/filled?date=20261201' },
  { path: '/api/history?from=20261101&to=20261201&type=sell' },
  { path: '/api/pnl?from=20261201&to=20261201' },
  { path: '/api/pnl?from=20261101&to=20261201&code=005930' },
  { path: '/api/pnl/today?code=005930' },
  { path: '/api/journal?date=20261201' },
  { path: '/api/reservations' },
  { path: '/api/reservations?date=20261211' },
  { path: '/api/reservations?registered=20261209' },
  { method: 'POST', path: '/api/reservations/buy', body: { code: '005930', qty: 1, type: 'limit', price: 75000, confirm: true } },
  { method: 'POST', path: '/api/reservations/sell', body: { code: '005930', qty: 1, type: 'market', confirm: true } },
  { method: 'POST', path: '/api/reservations/cancel', body: { seq: '0000003', registeredDate: '20261211', orderDate: '20261211' } },
  { method: 'POST', path: '/api/reservations/cancel', body: { seq: '0000003', registeredDate: '20261211', orderDate: '20261211', confirm: true } },
];

async function runDrives() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-spec-'));
  const store = new Store(join(dir, 'users.json'));
  const client = new RecordingClient(ENDPOINTS, async () => new Response('{}'));
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const app = createApp({
    store, brokers: kiwoomOnly({ client, now: () => Date.UTC(2026, 11, 10, 1, 0), fillCheckWaitsMs: [0], slowTrGapMs: 0 }), orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    now: () => Date.UTC(2026, 11, 10, 1, 0),
  });
  const user = store.createUser({ name: '명세', mode: 'mock', permissions: ['info', 'balance', 'buy', 'sell', 'condition'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() });
  store.updateUser(user.id, { keyPin: keyFingerprint('K') }); // 키가 이미 묶인 사용자 (처음 묶기는 binding.test.ts)
  const headers = { authorization: `Bearer ${token}.K.S`, 'content-type': 'application/json' };
  const statuses: string[] = [];
  for (const d of DRIVES) {
    const r = await app.request(d.path, { method: d.method ?? 'GET', headers, body: d.body ? JSON.stringify(d.body) : undefined });
    if (r.status >= 300) statuses.push(`${d.method ?? 'GET'} ${d.path} → ${r.status} ${await r.text()}`);
  }
  return { calls: client.calls, statuses };
}

/** src 아래 모든 .ts 에서 'ka12345'·'kt12345' 처럼 적힌 TR 번호 */
function trIdsInSource(): Set<string> {
  const ids = new Set<string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts')) for (const m of readFileSync(p, 'utf8').matchAll(/'(k[at]\d{5})'/g)) ids.add(m[1]);
    }
  };
  walk(new URL('../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  return ids;
}

test('every drive succeeds (so each feature really reached Kiwoom in this test)', async () => {
  const { statuses } = await runDrives();
  assert.deepEqual(statuses, []);
});

test('every TR id named in the source is exercised by the drives and is in the spec fixture', async () => {
  const { calls } = await runDrives();
  const called = new Set(calls.map((c) => c.apiId));
  for (const id of trIdsInSource()) {
    assert.ok(SPEC[id], `${id} is in test/fixtures/kiwoom-spec.json`);
    assert.ok(called.has(id), `${id} is called by at least one drive`);
  }
});

test('every TR we send matches the Kiwoom spec: path, request fields, list keys and response fields', async () => {
  const { calls } = await runDrives();
  const problems: string[] = [];
  for (const c of calls) {
    const spec = SPEC[c.apiId];
    if (!spec) {
      problems.push(`${c.apiId}: not in the spec fixture`);
      continue;
    }
    if (spec.path !== c.path) problems.push(`${c.apiId}: path ${c.path}, spec says ${spec.path}`);
    for (const k of Object.keys(c.body)) if (!spec.request.includes(k)) problems.push(`${c.apiId}: request field ${k} is not in the spec`);
    const known = KNOWN_EXTRA_READS[c.apiId] ?? {};
    for (const read of c.reads) {
      if (Object.hasOwn(known, read) || ENVELOPE.includes(read)) continue;
      const m = /^(.+)\[\]\.(.+)$/.exec(read);
      if (m) {
        const fields = spec.lists[m[1]];
        if (!fields) problems.push(`${c.apiId}: list ${m[1]} is not in the spec`);
        else if (!fields.includes(m[2])) problems.push(`${c.apiId}: field ${m[2]} of list ${m[1]} is not in the spec`);
      } else if (!spec.response.includes(read) && !Object.hasOwn(spec.lists, read)) {
        problems.push(`${c.apiId}: response field ${read} is not in the spec`);
      }
    }
  }
  assert.deepEqual([...new Set(problems)], []);
});

test('every TR we send carries every request field the spec marks required', async () => {
  const { calls } = await runDrives();
  const problems: string[] = [];
  for (const c of calls) {
    const spec = SPEC[c.apiId];
    if (!spec) continue;
    assert.ok(Array.isArray(spec.required), `${c.apiId}: the fixture lists required fields (regenerate it)`);
    for (const f of spec.required) if (!Object.hasOwn(c.body, f)) problems.push(`${c.apiId}: required field ${f} is not sent`);
  }
  assert.deepEqual([...new Set(problems)], []);
});

test('the known extra reads are still read (remove an entry once the code stops reading it)', async () => {
  const { calls } = await runDrives();
  for (const [apiId, reads] of Object.entries(KNOWN_EXTRA_READS)) {
    for (const read of Object.keys(reads)) {
      assert.ok(calls.some((c) => c.apiId === apiId && c.reads.has(read)), `${apiId} still reads ${read}`);
    }
  }
});
