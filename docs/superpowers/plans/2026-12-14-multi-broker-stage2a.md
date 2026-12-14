# Multi-broker stage 2a (port hardening) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the gaps the stage 1 final review found in the broker port, so that a second broker cannot skip an order rule or be handed the wrong identity. No Toss code, no change for Kiwoom users.

**Architecture:** Cancel, modify and reservations become "prepared orders": the broker only reads the request and describes it; `src/orders.ts` applies the confirm gate, the duplicate block, the log and the single send. `authenticate` hands every part of the combined key after the access token to the broker and refuses a user whose trading mode the broker does not offer. Contract tests pin that every `/api` route is gated by the feature table.

**Tech Stack:** TypeScript with Node type stripping (`.ts` import suffixes), Hono 4, node:test. `npm test`, `npm run -s typecheck`.

**Spec:** `docs/superpowers/specs/2026-12-14-multi-broker-design.md` (5.1, 5.4). Stage 1 plan: `docs/superpowers/plans/2026-12-14-multi-broker-stage1.md`.

## Global Constraints

- **Kiwoom behaviour is byte-identical** to commit `1de3ef7`: every `/api` response body and status, error message, Kiwoom request (TR id, path, body, headers), `orders.jsonl` line (fields and field order) and page. One exception, ruled: a combined key that has two, or four or more, non-empty parts and an access token that matches no user now answers 401 (`접속 토큰이 없거나 올바르지 않습니다.`) instead of 400.
- **Tests:** test count never drops (516 now). Never delete or loosen an existing assertion. Construction-only edits to existing tests are allowed. New assertions may be added to existing tests.
- **Do not touch** `src/notice.ts`, `src/guide.ts`, `src/client-script.ts`, `src/pages.ts`, `src/public-pages.ts`, `src/admin-pages.ts`, `README.md`.
- **No Toss code.** Tests that need a second broker build one by hand and register it as `toss` (`id: 'toss'`, `name: '토스증권'`, `shortName: '토스'`, `modes: ['real']`) with a user created with `broker: 'toss'`, `mode: 'real'`. `src/server.ts` keeps registering only Kiwoom.
- An order-type request (buy, sell, cancel, modify, reservation, reservation cancel) is never sent without `confirm: true`, never sent twice, and an unknown result is logged and never retried, whatever the broker object does.
- Single process: no `await` between a duplicate check and the write that depends on it.
- No commits. The controller snapshots the tree after each task.

## Review Focus

- A broker whose prepared order ignores `confirm` still cannot get its `send` called without `confirm: true` (Task 1 test 1).
- A broker `fill` or `close` that throws after an accepted order must not turn the answer into an error (Task 1 tests 6, 7).
- A user whose mode the broker does not offer must never reach a broker call (Task 2 test 2).
- A new `/api` route added without a feature-table gate must fail a test (Task 3).
- The Kiwoom notice text and version must not change (Task 3).

---

### Task 1: Prepared orders (cancel, modify, reservations) and fill/close guard

**Files:**
- Modify: `src/orders.ts`, `src/brokers/ops.ts`, `src/brokers/types.ts`, `src/brokers/kiwoom/operations.ts`, `src/brokers/kiwoom/index.ts`, `src/app.ts`
- Test: create `test/order-guard.test.ts`; add assertions to `test/orders.test.ts`, `test/reservations.test.ts`

**Interfaces:**
- Produces, in `src/orders.ts`:
  ```ts
  /** One order-type request the broker has read (cancel, modify, reservation, reservation cancel). Building it sends nothing. */
  export interface PreparedOrder<S extends object = object, R extends object = object> {
    confirm: boolean;
    /** the `order` field of every answer */
    summary: S;
    /** fields that follow `order` in the preview answer, in order (typeName, reservation, lookupError, message). Read-only calls only. */
    preview: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    /** when set, the 10-second duplicate block applies: `key` without user and broker, `message` is the 409 `error` */
    duplicate?: { key: string; message: string };
    /** the log fields the broker decides; key order is the order in the log line */
    log: Pick<OrderEntry, 'side' | 'code' | 'qty' | 'type' | 'price'> & Partial<Pick<OrderEntry, 'originalOrderNo' | 'registeredDate'>>;
    unknownMessage: string;
    /** called by common code exactly once, only when confirm is true and the request is not a duplicate */
    send: () => Promise<Sent<R>>;
  }
  export function runPrepared<C>(port: Broker<C>, ctx: OpCtx<C>, p: PreparedOrder, tools: OrderTools):
    Promise<{ status: 200 | 409 | 502 | 504; body: Record<string, unknown> }>;
  ```
  - Preview answer: `{ preview: true, order: p.summary, ...await p.preview() }`, status 200.
  - Duplicate answer: `{ ok: false, error: p.duplicate.message, order: p.summary }`, status 409.
  - Log base: `{ at, userId, userName, email, mode, broker: port.id, ...p.log }` in that key order, then `sendOnce`.
- Changes in `src/brokers/ops.ts`: `amendOrder`, `placeReservation`, `cancelReservation` return `PreparedOrder | Promise<PreparedOrder>` (same parameters as now). The doc comment of `Ops`/`OrderSession` states: `beginOrder`, `fill`, and building a `PreparedOrder` send nothing; `fill` and `close` may throw and common code tolerates it.
- Removes: `Broker.useOrderTools` (`src/brokers/types.ts`), its implementation in `src/brokers/kiwoom/index.ts`, and the call in `src/app.ts`. Kiwoom's `amendOrder`, `placeReservation`, `cancelReservation` no longer take `OrderTools`.
- Duplicate keys gain the broker: the key passed to `isDuplicate` is `[port.id, ctx.user.id, …]` for buy/sell and `[port.id, ctx.user.id, p.duplicate.key]` for prepared orders (Kiwoom's reservation key keeps `reserve-buy|…` / `reserve-sell|…` as its `duplicate.key`).
- `placeOrder` (buy/sell): a `session.fill` that throws answers the accepted result with `fill: { status: 'unknown', error: <message> }`; a `session.close` that throws is ignored.
- `src/orders.ts` header comment: all six order-type requests now go through this file.

- [ ] **Step 1: Write the failing tests** in `test/order-guard.test.ts` with a hand-made `toss` broker (see Global Constraints) whose ops are scripted counters. Names and what each asserts:
  1. `'a cancel without confirm is a preview: send is not called and nothing is logged'`: `POST /api/orders/cancel` without `confirm`; the prepared order's `confirm` is `false`; status 200, `body.preview === true`, send count 0, `orderLog.recent(10).length === 0`. In the same test, call `runPrepared` directly with `confirm: false` and a `send` that throws: it returns the preview answer and `send` is not called.
  2. `'a confirmed cancel is sent once and logged with the broker id'`: status 200, `outcome: 'accepted'`, send count 1, log entry `broker === 'toss'`, `side === 'cancel'`, `originalOrderNo` as given.
  3. `'a refused modify is logged rejected and answered 502'`: `send` throws a `BrokerError` with `refused = true`; status 502, `outcome: 'rejected'`, `error` is the broker message, log `outcome === 'rejected'`.
  4. `'an unknown result on a reservation is logged unknown, answered 504 and not sent again'`: `send` throws a plain `Error`; status 504, `error === p.unknownMessage`, send count 1, log `outcome === 'unknown'`.
  5. `'a broker error that is not a refusal is unknown, not rejected'`: `send` throws a `BrokerError` with `refused = false`; status 504, log `outcome === 'unknown'`.
  6. `'a repeated reservation within 10 seconds is blocked before the broker is asked to send'`: two identical confirmed requests; second is 409 with the broker's duplicate message, send count 1.
  7. `'a fill check that throws after acceptance still answers accepted with fill unknown'`: buy with a session whose `fill` throws `new Error('조회 실패')`; status 200, `outcome: 'accepted'`, `fill` deep-equals `{ status: 'unknown', error: '조회 실패' }`, log has one `accepted` entry.
  8. `'a close that throws does not change the answer'`: buy with a session whose `close` throws; status 200, `outcome: 'accepted'`.
  9. `'order messages and the log name the user broker'`: a buy whose `send` throws a plain `Error` answers 504 with `error` starting `'토스 응답을 받지 못해'`, log `broker === 'toss'`; a repeated buy answers 409 with `error` containing `'토스에는 보내지 않았습니다'`.
  10. `'the accepted entry is in the log before the fill check runs'`: the scripted `fill` reads `orderLog.recent(1)[0].outcome` and the test asserts it was `'accepted'`.
- [ ] **Step 2: Run them and record the failures.** `node --test test/order-guard.test.ts`
- [ ] **Step 3: Implement** `PreparedOrder` / `runPrepared`, change the three Kiwoom functions to build and return a `PreparedOrder` (move their preview, duplicate, log and send pieces into the fields; do not change any message, summary, TR body or receipt), remove `useOrderTools`, add the broker to the duplicate keys, add the fill/close guard.
- [ ] **Step 4: Add assertions to existing Kiwoom tests** (no existing assertion changes): in `test/orders.test.ts` assert `broker === 'kiwoom'` on one accepted buy entry, one cancel entry and one modify entry; in `test/reservations.test.ts` on one reservation entry and one reservation-cancel entry.
- [ ] **Step 5: Run** `npm run -s typecheck` (no output) and `npm test` (all pass, count ≥ 526).

---

### Task 2: Combined key parts and trading mode

**Files:**
- Modify: `src/auth.ts`, `src/links.ts`, `src/brokers/kiwoom/index.ts` (only if `parseCreds` needs it)
- Test: add to `test/broker-port.test.ts`, `test/auth.test.ts`

**Interfaces:**
- `authenticate(store, brokers, headers)` (signature unchanged):
  1. No `Bearer` value → 401 as now.
  2. Split the value on `.` into `[token, ...rest]`. If `token` is empty, `rest` is empty, or any part is empty → 400 `KEY_FORMAT_MESSAGE` (before the user lookup, as now).
  3. Unknown token → 401. Unregistered broker → 403 `BROKER_UNAVAILABLE_MESSAGE` (as now).
  4. New: `user.mode` not in `broker.modes` → 403 with `` `${broker.name}에는 ${user.mode === 'mock' ? '모의투자' : '실전투자'}가 없습니다. 운영자에게 문의하세요.` `` (export a function `modeUnavailableMessage(broker, mode)` from `src/auth.ts`).
  5. `broker.parseCreds(rest)` (Kiwoom: exactly two parts, else 400 `KEY_FORMAT_MESSAGE`, as its `parseCreds` already does), then `checkUser` as now.
- `src/links.ts`: where the key link POST looks up the user's broker, a user whose mode the broker does not offer gets the same 403 page it shows for an unregistered broker, with the mode message; nothing is proved and the link is not used up. Move that broker lookup above the key-format check (`parseKiwoomKeys`) so an unusable account is refused before its keys are read (stage 1 deferred minor).

- [ ] **Step 1: Write the failing tests.**
  - `test/broker-port.test.ts`:
    1. `'every key part after the access token reaches the broker parser'`: `toss` broker whose `parseCreds` records its argument; a Bearer value `token.aaa.bbb.42` → `parseCreds` got `['aaa', 'bbb', '42']`, status 200 on `/api/me`.
    2. `'a user whose mode the broker does not offer gets 403 and no broker call'`: `toss` broker (`modes: ['real']`), user created with `mode: 'mock'`; `/api/me` and `POST /api/orders/buy` answer 403 with `'토스증권에는 모의투자가 없습니다. 운영자에게 문의하세요.'`; `parseCreds`, `prove` and every op count 0.
    3. `'a key link for a user whose mode the broker does not offer is refused and stays usable'`: POST the key link for that user → 403 page containing the mode message; `prove` count 0; the link is still unused in the store.
  - `test/auth.test.ts`:
    4. `'a kiwoom key with four parts and a known token answers 400 with the key format message'`.
    5. `'a key with an empty part answers 400 before the user lookup'` (`token..secret` with an unknown token → 400).
    6. `'a key with four parts and an unknown token answers 401'` (the ruled exception).
- [ ] **Step 2: Run and record the failures.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run -s typecheck` and `npm test`.

---

### Task 3: Contract tests

**Files:**
- Create: `test/route-gating.test.ts`, `test/notice-pin.test.ts`
- Modify: `test/features.test.ts`
- Reference (read, adapt, do not import): `.superpowers/sdd/harness/feature-gate.test.mjs`

- [ ] **Step 1: `test/route-gating.test.ts`.** Enumerate the registered `/api` routes from the Hono app (`app.routes`, method + path, excluding middleware entries) and hold a table with one valid request per route (path params and a body that passes input validation). Tests:
  1. `'every /api route has a row in the gating table'`: the set of enumerated routes equals the set of table rows (adding a route without a row fails).
  2. `'with every feature off, every /api route except /me answers 501 NOT_SUPPORTED without a broker call'`: a broker built from the Kiwoom one with every feature `false`; each row answers 501 with body `{ error, code: 'NOT_SUPPORTED', broker: 'kiwoom', feature }` where `feature` is a key of `FEATURES`, and the fake Kiwoom saw no API call.
  3. `'with no operations at all, every /api route except /me answers 501 and /me answers accounts null'`.
  4. `'the feature each route reports owns the operation the route calls'`: for each row, the 501 `feature` is the row's expected feature (the table carries it), and `FEATURE_OPS[feature]` is non-empty.
- [ ] **Step 2: `test/features.test.ts`.** Add `'the kiwoom feature table is this exact table'`: deep-equal against a literal (every feature `true` except `chart`, `index-chart` as the literal lists of `period` / `period:unit` strings and `order` as the five order types), written out in the test.
- [ ] **Step 3: `test/notice-pin.test.ts`.** `'the Kiwoom notice text and version are unchanged'`: `NOTICE_VERSION === '2026-12-13'` and the SHA-256 of `JSON.stringify(NOTICE_ITEMS)` equals the value computed from the current file (compute it once, write the hex literal in the test).
- [ ] **Step 4: Run** `npm run -s typecheck` and `npm test`. If a test in Step 1 fails because a route is not gated, fix the route in `src/app.ts` (gate before any broker call) and say so in the report.

---

### Task 4: Whole-tree verification (controller)

- [ ] `npm run -s typecheck`, `npm test`.
- [ ] Differential run against `1de3ef7` with `.superpowers/sdd/harness/differential.mjs` and `compare.mjs` (adapt the script's imports to the base layout): the only differences are the ruled 401 exception, if a request covers it.
- [ ] `grep -rn "useOrderTools" src test` returns nothing.
