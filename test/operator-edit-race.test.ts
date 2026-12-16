/**
 * 운영자가 사용자를 고치는 일이, 그 사용자의 첫 요청이 증권사의 키 증명을 기다리는 사이에 일어나는 경우.
 * 요청은 증명 뒤에 사용자를 다시 읽으므로, 그사이 빠진 권한으로 주문이 나가지 않고 바뀐 모드로 기록된다.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type UserPatch } from '../src/store.ts';
import { FEATURES, type FeatureTable } from '../src/brokers/features.ts';
import { KIWOOM_ONBOARDING } from '../src/brokers/kiwoom/onboarding.ts';
import type { Broker } from '../src/brokers/types.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { currentConsent, ENDPOINTS, FakeKiwoom, kiwoomOnly } from './helpers.ts';

/** 키 증명(prove) 도중에 운영자의 수정(edit)이 끼어드는 증권사 */
function setup(edit: UserPatch) {
  const dir = mkdtempSync(join(tmpdir(), 'kgw-race-'));
  const store = new Store(join(dir, 'users.json'));
  const orderLog = new OrderLog(join(dir, 'orders.jsonl'));
  const seen = { sends: 0, mode: null as string | null };
  const features = Object.fromEntries(Object.keys(FEATURES).map((f) => [f, true])) as FeatureTable;
  const broker: Broker<{ key: string }> = {
    id: 'kiwoom',
    name: '가짜증권',
    shortName: '가짜',
    modes: ['mock', 'real'],
    ...KIWOOM_ONBOARDING,
    parseCreds: ([key]) => ({ key: key! }),
    fingerprint: (creds) => `fp:${creds.key}`,
    prove: async (user) => {
      store.updateUser(user.id, edit);
    },
    dropUser: () => {},
    features,
    ops: {
      beginOrder: async (ctx) => {
        seen.mode = ctx.user.mode;
        return {
          send: async () => {
            seen.sends += 1;
            return { orderNo: 'X-1', message: '접수' };
          },
          fill: async () => ({ status: 'filled' }),
          close() {},
        };
      },
    },
  };
  const app = createApp({
    store, brokers: { kiwoom: broker }, orderLog,
    admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
  });
  const user = store.createUser({ name: '첫요청', mode: 'real', permissions: ['info', 'buy'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  store.updateUser(user.id, { consent: currentConsent() }); // 키가 아직 묶이지 않아 첫 요청이 키를 증명한다
  const buy = () => app.request('/api/orders/buy', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}.KEY.SECRET`, 'content-type': 'application/json' },
    body: JSON.stringify({ code: '005930', qty: 1, type: 'market', confirm: true }),
  });
  return { buy, seen, orderLog };
}

test('a permission the operator removes during the first key proof stops that request', async () => {
  const t = setup({ permissions: ['info'] });
  const r = await t.buy();
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: "이 계정에는 'buy' 권한이 없습니다." });
  assert.equal(t.seen.sends, 0);
  assert.equal(t.orderLog.recent(5).length, 0);
});

test('a mode the operator changes during the first key proof is the mode the order uses and logs', async () => {
  const t = setup({ mode: 'mock' });
  const r = await t.buy();
  assert.equal(r.status, 200);
  assert.equal(t.seen.sends, 1);
  assert.equal(t.seen.mode, 'mock');
  assert.deepEqual(t.orderLog.recent(5).map((e) => `${e.outcome}/${e.mode}`), ['accepted/mock']);
});

test('a request still running when the user is stopped leaves no Kiwoom token in memory', async () => {
  const changes: Record<string, (store: Store, id: string) => void> = {
    delete: (store, id) => store.deleteUser(id),
    suspend: (store, id) => { store.updateUser(id, { status: 'suspended' }); },
    unpin: (store, id) => { store.updateUser(id, { keyPin: null }); },
    reissue: (store, id) => { store.issueToken(id); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const dir = mkdtempSync(join(tmpdir(), 'kgw-drop-'));
    const store = new Store(join(dir, 'users.json'));
    const fake = new FakeKiwoom();
    let onCall: (() => void) | null = null;
    const client = new KiwoomClient(ENDPOINTS, (async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/oauth2/token')) {
        onCall?.();
        onCall = null;
      }
      return fake.fetch(url, init);
    }) as typeof fetch);
    const app = createApp({
      store, brokers: kiwoomOnly({ client }), orderLog: new OrderLog(join(dir, 'orders.jsonl')),
      admin: { verify: async () => null }, site: { publicOrigin: 'https://gw.test', serverIp: '127.0.0.1' },
    });
    const user = store.createUser({ name, mode: 'mock', permissions: ['info', 'balance'] });
    const { token } = store.redeemInvite(store.createInvite(user.id))!;
    store.updateUser(user.id, { consent: currentConsent() });
    const creds = { appKey: 'APPKEY', secretKey: 'SECRET' };
    const get = () => app.request('/api/stocks/005930', { headers: { authorization: `Bearer ${token}.APPKEY.SECRET` } });

    assert.equal((await get()).status, 200);
    assert.equal(fake.tokenCalls().length, 1);
    // 아무 일도 없으면 토큰을 그대로 다시 쓴다
    assert.equal((await get()).status, 200);
    assert.equal(fake.tokenCalls().length, 1, `${name}: an unchanged user keeps the token`);

    // 조회 도중 운영자가 바꾸며 토큰을 지운다. 키움이 토큰 만료라고 답해 이 요청은 토큰을 새로 받는다
    onCall = () => { change(store, user.id); client.dropUser(user.id); };
    fake.reply('/api/dostk/stkinfo', { body: { return_code: 8005, return_msg: 'expired' } });
    await get();
    const issued = fake.tokenCalls().length;
    assert.equal(issued, 2, `${name}: the running request fetched a new token`);
    await client.token(user.id, 'mock', creds);
    assert.equal(fake.tokenCalls().length, issued + 1, `${name}: the token was kept in memory`);
  }
});
