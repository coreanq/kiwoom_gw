/** 증권사가 답에 키와 토큰을 그대로 되돌려 보내도 응답, 주문 기록 파일, 사용자 파일, 운영자 화면 어디에도 남지 않는다 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { OrderLog } from '../src/audit.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TossClient } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import { Store } from '../src/store.ts';
import { currentConsent, ENDPOINTS, kstPlus, tossConsent } from './helpers.ts';

const KEY = 'made-up-public-key-0001';
const SECRET = 'made-up-secret-key-0001';
const TOKEN = 'made-up-broker-token-0001';
const ECHO = `${KEY} / ${SECRET} / ${TOKEN}`;

test('keys and tokens a broker repeats in its answers stay out of replies, the stored files and the operator page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-residue-'));
  const store = new Store(join(dir, 'users.json'));
  let kiwoomCode = 0;
  const kiwoomFetch = (async (url: string) => Response.json(url.endsWith('/oauth2/token')
    ? { token: TOKEN, expires_dt: kstPlus(86_400_000), return_code: 0, return_msg: ECHO }
    : { return_code: kiwoomCode, return_msg: ECHO, ord_no: '0000001' })) as typeof fetch;
  const tossFetch = (async (url: string) => {
    if (url.endsWith('/oauth2/token')) return Response.json({ access_token: TOKEN, token_type: 'Bearer', expires_in: 86_400 });
    if (url.endsWith('/api/v1/accounts')) return Response.json({ result: [{ accountNo: '111-11-111111', accountSeq: 1, accountType: 'BROKERAGE' }] });
    return Response.json({ error: { code: 'bad-request', message: ECHO } }, { status: 400 });
  }) as typeof fetch;
  const app = createApp({
    store,
    brokers: {
      kiwoom: kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, kiwoomFetch, { openSocket: async () => { throw new Error('없음'); } }), fillCheckWaitsMs: [0] }),
      toss: tossBroker({ client: new TossClient({ rest: 'https://toss.test', fetch: tossFetch }), fillCheckWaitsMs: [0] }),
    },
    orderLog: new OrderLog(join(dir, 'orders.jsonl')),
    admin: { verify: async () => 'boss@example.com' }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const join64 = (parts: string[]) => parts.map((p) => Buffer.from(p).toString('base64url')).join('.');
  const seen: string[] = [];
  const buy = async (broker: 'kiwoom' | 'toss', qty: number) => {
    const user = store.createUser({ name: broker, mode: broker === 'toss' ? 'real' : 'mock', permissions: ['buy'], broker });
    const { token } = store.redeemInvite(store.createInvite(user.id))!;
    store.updateUser(user.id, { consent: broker === 'toss' ? tossConsent() : currentConsent() });
    const keys = broker === 'toss' ? join64([KEY, SECRET]) : `${KEY}.${SECRET}`;
    const r = await app.request('/api/orders/buy', {
      method: 'POST', headers: { authorization: `Bearer ${token}.${keys}`, 'content-type': 'application/json' },
      body: JSON.stringify({ code: '005930', qty, type: 'market', confirm: true, waitSeconds: 0 }),
    });
    const text = await r.text();
    seen.push(text);
    store.deleteUser(user.id); // 같은 키를 다음 사용자가 쓸 수 있게
    return JSON.parse(text).outcome as string;
  };

  assert.equal(await buy('kiwoom', 1), 'accepted');
  kiwoomCode = 20;
  assert.equal(await buy('kiwoom', 2), 'rejected');
  assert.equal(await buy('toss', 3), 'rejected');

  const log = readFileSync(join(dir, 'orders.jsonl'), 'utf8');
  assert.equal(log.match(/\*\*\* \/ \*\*\* \/ \*\*\*/g)?.length, 3, 'the three answers were logged, with the keys hidden');
  for (const f of readdirSync(dir)) seen.push(readFileSync(join(dir, f), 'utf8'));
  seen.push(await (await app.request('/admin', { headers: { 'cf-access-jwt-assertion': 'x' } })).text());
  assert.match(seen.at(-1)!, /\*\*\* \/ \*\*\*/, 'the operator page shows the logged answers');
  for (const text of seen) {
    for (const secret of [KEY, SECRET, TOKEN, join64([KEY]), join64([SECRET])]) assert.ok(!text.includes(secret), `${secret} in ${text.slice(0, 300)}`);
  }
});
