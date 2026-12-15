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
import { currentConsent } from './helpers.ts';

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
