import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConditionMemory, conditionSearch, type Ctx, type Listed } from '../src/brokers/kiwoom/operations.ts';

const A: Listed = { code: '005930', name: '삼성전자' };
const B: Listed = { code: '000660', name: 'SK하이닉스' };
const C: Listed = { code: '035420', name: 'NAVER' };

const row = (l: Listed) => ({ ...l, price: 1, change: 0, changeRate: 0, volume: 1 });

/** 키움 대신, 검색할 때마다 미리 정한 결과를 돌려주는 ctx */
function ctxFor(userId: string, results: Listed[][], truncatedAt: number[] = []): Ctx {
  const queue = [...results];
  let n = 0;
  return {
    user: { id: userId, mode: 'mock' },
    creds: {},
    client: { wsSession: async () => ({ items: (queue.shift() ?? []).map(row), truncated: truncatedAt.includes(n++) }) },
  } as unknown as Ctx;
}

// 2026-12-11 09:30:00 KST = 2026-12-11 00:30:00 UTC
const T0 = Date.UTC(2026, 11, 11, 0, 30, 0);

test('first search has changes null', async () => {
  const memory = new ConditionMemory(() => T0);
  const r = await conditionSearch(ctxFor('u1', [[A, B]]), '0', memory);
  assert.equal(r.changes, null);
  assert.equal(r.items.length, 2);
});

test('second search lists entered and exited codes', async () => {
  let now = T0;
  const memory = new ConditionMemory(() => now);
  const ctx = ctxFor('u1', [[A, B], [B, C]]);
  await conditionSearch(ctx, '0', memory);
  now = T0 + 60_000;
  const r = await conditionSearch(ctx, '0', memory);
  assert.ok(r.changes);
  assert.deepEqual(r.changes.entered.map((x) => x.code), ['035420']);
  assert.deepEqual(r.changes.exited.map((x) => x.code), ['005930']);
  assert.equal(r.changes.exited[0].name, '삼성전자');
  assert.equal(r.changes.entered[0].name, 'NAVER');
  assert.equal(r.changes.since, '2026-12-11 09:30:00 KST');
});

test('the comparison is with the last search, not the first', async () => {
  const memory = new ConditionMemory(() => T0);
  const ctx = ctxFor('u1', [[A], [A, B], [A, B]]);
  await conditionSearch(ctx, '0', memory);
  await conditionSearch(ctx, '0', memory);
  const r = await conditionSearch(ctx, '0', memory);
  assert.deepEqual(r.changes?.entered, []);
  assert.deepEqual(r.changes?.exited, []);
});

test('other user or other seq does not share memory', async () => {
  const memory = new ConditionMemory(() => T0);
  await conditionSearch(ctxFor('u1', [[A]]), '0', memory);
  assert.equal((await conditionSearch(ctxFor('u2', [[B]]), '0', memory)).changes, null);
  assert.equal((await conditionSearch(ctxFor('u1', [[B]]), '1', memory)).changes, null);
  // 같은 사용자, 같은 seq 는 이어진다
  const again = await conditionSearch(ctxFor('u1', [[B]]), '0', memory);
  assert.deepEqual(again.changes?.entered.map((x) => x.code), ['000660']);
  assert.deepEqual(again.changes?.exited.map((x) => x.code), ['005930']);
});

test('a new memory (server restart) starts over with null', async () => {
  await conditionSearch(ctxFor('u1', [[A]]), '0', new ConditionMemory(() => T0));
  assert.equal((await conditionSearch(ctxFor('u1', [[A]]), '0', new ConditionMemory(() => T0))).changes, null);
});

const NOTE = '검색 결과가 잘려 있어 지난번과 비교하지 않았습니다.';

test('truncated current result is not compared', async () => {
  const memory = new ConditionMemory(() => T0);
  const ctx = ctxFor('u1', [[A, B], [B]], [1]);
  await conditionSearch(ctx, '0', memory);
  const r = await conditionSearch(ctx, '0', memory);
  assert.equal(r.changes, null);
  assert.equal(r.changesNote, NOTE);
});

test('truncated previous result is not compared', async () => {
  const memory = new ConditionMemory(() => T0);
  const ctx = ctxFor('u1', [[A, B], [B], [B, C]], [0]);
  await conditionSearch(ctx, '0', memory);
  const second = await conditionSearch(ctx, '0', memory);
  assert.equal(second.changes, null);
  assert.equal(second.changesNote, NOTE);
  // the truncated flag was remembered only for the previous search; now both are complete
  const third = await conditionSearch(ctx, '0', memory);
  assert.deepEqual(third.changes?.entered.map((x) => x.code), ['035420']);
  assert.equal(third.changesNote, undefined);
});

test('first search has no note, even when truncated', async () => {
  const r = await conditionSearch(ctxFor('u1', [[A]], [0]), '0', new ConditionMemory(() => T0));
  assert.equal(r.changes, null);
  assert.equal(r.changesNote, undefined);
});
