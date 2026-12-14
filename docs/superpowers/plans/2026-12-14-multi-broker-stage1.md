# Multi-broker stage 1 (Kiwoom behind the broker port) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the existing Kiwoom code behind a broker port so a second broker can be added without touching the routes, with no change in what Kiwoom users see except new fields in `GET /api/me`.

**Architecture:** `src/brokers/types.ts` defines a `Broker` (identity + feature table + operation functions). `src/brokers/kiwoom/` holds everything that speaks the Kiwoom protocol and exports `kiwoomBroker(...)`. `src/app.ts` routes parse neutral input, pick the user's broker, and call its operation; a missing operation answers 501 `NOT_SUPPORTED`. The order flow that must not be skippable (preview gate, duplicate block, log, send once) lives in `src/orders.ts`.

**Tech Stack:** TypeScript (Node type stripping, `.ts` import suffixes), Hono 4, node:test. Commands: `npm test`, `npm run -s typecheck`.

**Spec:** `docs/superpowers/specs/2026-12-14-multi-broker-design.md` (sections 5.1, 5.2, 5.4 first two bullets, 6 step 1). Stage 2 (Toss) is a separate plan.

## Global Constraints

- **No commits, no pushes.** The user commits. After each task the controller snapshots the tree (`git add -A && git stash create`), so do not run `git commit`, `git stash`, `git reset` or `git checkout` on files.
- **Kiwoom behaviour is byte-identical.** Every `/api` response body, status, error message, Kiwoom request (TR id, path, body, headers), log line and page stays the same, except: `GET /api/me` gains `broker`, `brokerName`, `features`; `orders.jsonl` entries gain `broker`.
- **Tests:** `npm test` starts at 491 passing. Test count never drops. Import paths, constructor arguments and helper calls in tests may change; an assertion may only change to expect the additions listed above. Never delete or loosen an assertion.
- **Unchanged strings:** fingerprint `sha256('kiwoom-app-key:' + appKey)`, error key `kiwoomCode`, connector name `kiwoom-gw`, env `KIWOOM_GW_CREDENTIAL`, `/kiwoom_gw.py`, all Korean messages.
- **Do not touch** user-facing text in `src/guide.ts`, `src/client-script.ts`, `src/notice.ts`, `src/pages.ts`, `src/public-pages.ts`, `src/admin-pages.ts`, `README.md` (import-path edits only).
- **No Toss code.** `BrokerId` already includes `'toss'` so a later rollback cannot misread a Toss user, but no Toss broker is registered.
- Single process: no `await` between a duplicate check and the write that depends on it (see `src/binding.ts`).
- This machine's Bash hook halves backslash runs. Edit files with the Edit/Write tools, not `sed`/`python -c` with backslashes. Use forward slashes in paths.
- Never read or print `data/users.json`, `.env`, `deploy/ecosystem.config.cjs`.

## Review Focus

1. A broker that lacks an operation: the route must answer 501 `NOT_SUPPORTED` before any broker call, and `/api/me` `features` must say `false` for it (Task 5 fake-broker test).
2. A value a broker supports only partly (chart `week` on a broker listing only `minute:1`, `day`): 400 naming the allowed values, no broker call (Task 5).
3. A user whose `broker` has no registered implementation (`toss` in stage 1): 403 on `/api`, never treated as Kiwoom (Task 4).
4. A confirmed order whose broker call throws a non-refusal error: logged `unknown`, answered 504, never sent twice, even through the new common flow (Task 6; existing `orders.test.ts` cases must pass unchanged).
5. An old `users.json` without `broker`: every user reads as `kiwoom` with token hash, key pin, mode, permissions and consent unchanged (Task 3).

---

### Task 1: Move the Kiwoom files (rename only)

**Files:**
- Move with `git mv`: `src/kiwoom/{client,condition,errors,fill-watch,probe,socket}.ts` → `src/brokers/kiwoom/`; `src/operations.ts`, `src/market-data.ts`, `src/account-history.ts` → `src/brokers/kiwoom/`
- Modify: every importer in `src/` and `test/` (import paths only)

**Interfaces:**
- Produces: the same exports at the new paths. Nothing else changes.

- [ ] **Step 1:** `git mv` the nine files, then fix import specifiers in the moved files and in every importer (`grep -rn "kiwoom/\|operations.ts\|market-data.ts\|account-history.ts" src test deploy`). Check `deploy/pack.sh` and `tsconfig.json` for path lists.
- [ ] **Step 2:** Run `npm run -s typecheck` (expected: no output) and `npm test` (expected: `pass 491`, `fail 0`).
- [ ] **Step 3:** Run `git status --short` and confirm the nine files show as renames and all other changes are import lines only (`git diff -M --stat`; inspect any file with more than import-line changes).

### Task 2: Extract broker-neutral input parsing to `src/input.ts`

**Files:**
- Create: `src/input.ts`
- Modify: `src/brokers/kiwoom/operations.ts`, `market-data.ts`, `account-history.ts`, `src/app.ts`, tests that import the moved names

**Interfaces:**
- Produces from `src/input.ts` (moved verbatim, same names and messages): `InputError`, `parseCode`, `kstDate`, `intParam`, `Query`, `str`, `dateParam`, `periodParams`, `choice`, `parseSearchQuery`, `ChartPeriod`, `ChartQuery`, `parseChartQuery`, `AvailableQuery`, `parseAvailable`, `OrderInput`, `parseOrder`, `AmendAction`, `AmendInput`, `parseAmend`, `parseReservation`.
- A name moves only if it needs no Kiwoom table or Kiwoom id format. Where a parser needs a Kiwoom table, pass that table in instead of importing it: `parseChartQuery(q, periods, today, units)` gains a 4th parameter `units: Partial<Record<ChartPeriod, readonly number[]>>` (Kiwoom passes its `CHART_UNITS`); `parseOrder(body, types)` and `parseReservation(body, types)` gain `types: Record<string, { name: string; priced: boolean }>` (Kiwoom passes `ORDER_TYPES`). If `parseReservation` or `parseAmend` turn out to depend on more Kiwoom specifics than a table, leave that one in `operations.ts` and say so in the report.
- Stays in `src/brokers/kiwoom/`: `num`, `price`, `hundredths`, `stripPrefix`, `call`, `pagedRows`, `Row`, `Ctx`, `parseIndexCode`, `parseOrderNo`, `parseSeq`, `parseThemeCode`, `parseSectorCode`, `parseNewsId`, `parseReserveCancel`, `ORDER_TYPES`, `STOCK_CHART_PERIODS`, `INDEX_CHART_PERIODS`, `CHART_UNITS` (export it), and every function that calls Kiwoom.

- [ ] **Step 1:** Move the listed names to `src/input.ts`; `operations.ts` imports them back where it uses them (do not re-export from `operations.ts`). Update importers.
- [ ] **Step 2:** `npm run -s typecheck` (no output) and `npm test` (`pass 491`, `fail 0`). No assertion changes are allowed in this task.

### Task 3: `broker` on users and applications

**Files:**
- Modify: `src/store.ts`
- Test: `test/store-migration.test.ts`, `test/store.test.ts`

**Interfaces:**
- Produces in `src/store.ts`:
  - `export type BrokerId = 'kiwoom' | 'toss';` and `export const BROKER_IDS: readonly BrokerId[] = ['kiwoom', 'toss'];`
  - `User.broker: BrokerId` and `Application.broker: BrokerId`. When a stored value is missing or not in `BROKER_IDS`, read it as `'kiwoom'`.
  - Creating a user or an application takes an optional `broker` (default `'kiwoom'`). `UserPatch` does not include `broker` in this stage.
  - `keyHeldByOther(fingerprint: string, exceptUserId: string, broker: BrokerId): boolean` compares only users with the same `broker`. Update its callers (`src/binding.ts`, `src/links.ts`) to pass `user.broker`.

- [ ] **Step 1: Write failing tests** in `test/store-migration.test.ts`:
  - `'a users.json written before the broker field reads every user and application as kiwoom, other fields unchanged'`: write a file in today's shape (one active user with `tokenHash`, `keyPin`, `mode: 'mock'`, `permissions`, `consent`, plus one pending application), open the store, assert `user.broker === 'kiwoom'`, `application.broker === 'kiwoom'`, and `deepEqual` of the other user fields against the file.
  - `'a stored broker value of toss is kept, and an unknown value reads as kiwoom'`.
  - in `test/store.test.ts`: `'the same key fingerprint under a different broker is not held by another user'` (`keyHeldByOther(fp, 'u2', 'toss')` is false when only a kiwoom user holds `fp`, true for `'kiwoom'`).
- [ ] **Step 2:** Run `node --test test/store-migration.test.ts test/store.test.ts` (use the project's test command form from `package.json`); expected: the new tests fail.
- [ ] **Step 3:** Implement. Add `'broker'` to `USER_FIELDS`; note the migrate code treats a missing field as "changed" and re-saves, which is fine.
- [ ] **Step 4:** `npm run -s typecheck`, `npm test` (expected `fail 0`, count ≥ 494).

### Task 4: The broker port: identity, errors, and operation dispatch

**Files:**
- Create: `src/brokers/types.ts`, `src/brokers/kiwoom/index.ts`, `test/broker-port.test.ts`
- Modify: `src/brokers/kiwoom/errors.ts`, `src/auth.ts`, `src/binding.ts`, `src/links.ts`, `src/admin-routes.ts`, `src/app.ts`, `src/server.ts`, `test/helpers.ts`, every test that calls `createApp`

**Interfaces:**
- Consumes: Task 2 `src/input.ts`; Task 3 `BrokerId`, `User.broker`, `keyHeldByOther(fp, id, broker)`.
- Produces in `src/brokers/types.ts`:

```ts
import type { BrokerId, Mode, User } from '../store.ts';

/** 증권사가 낸 오류. 응답 본문은 증권사가 정한다 (키움: { error, kiwoomCode }) */
export abstract class BrokerError extends Error {
  /** 증권사가 답을 했는가 (연결 실패·시간 초과면 false) */
  abstract readonly answered: boolean;
  /** 증권사가 요청을 거절한다고 답했는가 (주문에서 "거절" 과 "알 수 없음" 을 가른다) */
  abstract readonly refused: boolean;
  abstract body(): Record<string, unknown>;
}

/** 기능 하나를 부를 때 받는 것. creds 는 그 증권사의 parseCreds 가 돌려준 값 */
export interface OpCtx<C = unknown> { user: User; creds: C }

export interface Broker<C = unknown> {
  readonly id: BrokerId;
  /** "키움증권" */
  readonly name: string;
  readonly modes: readonly Mode[];
  /** 통합 키에서 접속 토큰 뒤의 조각들 → 이 증권사의 키. 모양이 틀리면 AuthError(400) */
  parseCreds(parts: readonly string[]): C;
  /** 키 원문 대신 저장하는 지문 */
  fingerprint(creds: C): string;
  /** 이 키로 증권사 토큰을 받아 본다. 실패하면 BrokerError 를 그대로 던진다 */
  prove(user: User, creds: C): Promise<void>;
  /** 사용자가 지워지거나 키가 바뀔 때 메모리의 토큰·접속을 지운다 */
  dropUser(userId: string): void;
  readonly ops: Partial<Ops<C>>;
}

export type Brokers = Partial<Record<BrokerId, Broker<any>>>;
```

- `Ops<C>` (same file or `src/brokers/ops.ts`): one entry per `/api` handler, named after today's function (`accountNumbers`, `stockInfo`, `stockChart`, `orderbook`, `stockProfile`, `searchStocks`, `stockInvestors`, `stockInvestorsTotal`, `marketInvestors`, `strength`, `afterHours`, `shortSelling`, `credit`, `rankings`, `themes`, `theme`, `sectors`, `sectorStocks`, `sectorInvestors`, `etf`, `etfList`, `news`, `newsDetail`, `indexInfo`, `indexChart`, `balance`, `cash`, `history`, `realizedPnl`, `todayPnl`, `journal`, `openOrders`, `filledOrders`, `fillsOn`, `orderStatus`, `available`, `placeOrder`, `amendOrder`, `reservations`, `placeReservation`, `cancelReservation`, `conditionList`, `conditionSearch`, `realtimeProbe`).
  - First parameter is `OpCtx<C>`. The remaining parameters are today's, minus what the broker now owns (`client`, `StockList`, `TrGate`, `ConditionMemory`, `OrderTools`, probe wait).
  - Where the route today parses a Kiwoom-format id before calling (index code, order number, condition seq, theme code, sector code, news id, reservation-cancel body), the op takes the raw string/body and parses inside, so the route holds no Kiwoom format. Keep the order in which validation errors appear today; if a route mixes neutral and Kiwoom-format values, pass all of them raw.
  - Task 2 left `parseAmend`, `parseReservation` and `parseReserveCancel` in `src/brokers/kiwoom/operations.ts` (they need Kiwoom id formats and tables). So `amendOrder(ctx, action, body: unknown)`, `placeReservation(ctx, side, body: unknown)` and `cancelReservation(ctx, body: unknown)` take the raw JSON body and parse inside; `app.ts` no longer imports those parsers.
  - Order types are public API vocabulary, not Kiwoom's: `src/input.ts` exports `ORDER_TYPE_INFO: Record<OrderType, { name: string; priced: boolean }>` (the names and `priced` flags that Kiwoom's `ORDER_TYPES` has today), and `parseOrder(body)` uses it (drop the `types` parameter Task 2 added). Kiwoom's `ORDER_TYPES` keeps its shape for its other users but is built from `ORDER_TYPE_INFO` plus its `trdeTp` codes, so the names are written once.
  - Result types are the awaited return types of today's Kiwoom functions (alias them with `Awaited<ReturnType<typeof ...>>` via `import type`; Kiwoom's current shape is the contract). Do not hand-write result interfaces.
- `src/brokers/kiwoom/errors.ts`: `KiwoomError extends BrokerError`; `answered = httpStatus !== null`, `refused = returnCode !== null`, `body() = { error: message, kiwoomCode: returnCode }`.
- `src/brokers/kiwoom/index.ts`:

```ts
export interface KiwoomBrokerDeps {
  client: KiwoomClient;
  orderLog: OrderLog;
  now?: () => number;
  fillCheckWaitsMs?: number[];
  fillWaitTiming?: Partial<FillWaitTiming>;
  slowTrGapMs?: number;
  probeWaitMs?: number;
}
export function kiwoomBroker(deps: KiwoomBrokerDeps): Broker<KiwoomCreds>;
```
  It owns the `StockList`, the slow-TR `TrGate`, the `ConditionMemory`, the `OrderTools` (with `recentOrders`) and the defaults that `createApp` holds today. `KiwoomCreds` and `keyFingerprint` move here from `src/auth.ts` (`auth.ts` no longer names Kiwoom). `parseCreds` accepts exactly two non-empty parts.
- `src/app.ts`: `Deps.client` is replaced by `Deps.brokers: Brokers`; the Kiwoom-only knobs (`fillCheckWaitsMs`, `fillWaitTiming`, `slowTrGapMs`, `probeWaitMs`) leave `Deps`. `app.ts` imports nothing from `src/brokers/kiwoom/`.
  - Each handler: permission check as today → neutral parsing as today → `const op = opOf(c, 'stockInfo')` → call. `opOf` throws `UnsupportedError` (Task 5 defines the response; in this task throw a plain `Error` subclass exported from `types.ts` as `export class UnsupportedError extends Error { constructor(readonly broker: Broker, readonly feature: string) }` and map it to 501 `{ error, code: 'NOT_SUPPORTED', broker, feature }` with `error` = `` `${broker.name}에는 이 기능이 없습니다.` ``; Task 5 replaces the feature argument and message).
  - `onError`: `BrokerError` → `c.json(err.body(), 502)` (replaces the `KiwoomError` line). The `/api/me` key-refused branch uses `err instanceof BrokerError && err.answered`.
- `src/auth.ts`: `authenticate(store, brokers, headers)` returns `{ user, broker, creds }`.
  - The check before the user lookup stays exactly as today (three non-empty dot-separated parts, same 400 message). After the lookup: `const broker = brokers[user.broker]`; if missing throw `new AuthError(403, '이 계정의 증권사는 이 서버에서 쓸 수 없습니다. 운영자에게 문의하세요.')`; then `broker.parseCreds([appKey, secretKey])` and `checkUser(user, broker.fingerprint(creds))`.
- `src/binding.ts`: `BindDeps = { store, brokers }`; `ensureBound(d, user, broker, creds)` calls `broker.prove(user, creds)` and `store.keyHeldByOther(fp, me.id, me.broker)`.
- `src/links.ts`, `src/admin-routes.ts`: take `brokers` instead of `client`; use the broker of the user (or of the application for an invite) for `prove`, `fingerprint`, `dropUser`; catch `BrokerError` where they catch `KiwoomError` today. Messages unchanged.
- `src/server.ts`: `brokers: { kiwoom: kiwoomBroker({ client: new KiwoomClient(config.endpoints), orderLog }) }`.
- `test/helpers.ts`: add `export function kiwoomOnly(deps: KiwoomBrokerDeps): Brokers` and use it at every `createApp` call site (`brokers: kiwoomOnly({ client, orderLog, ...knobs })`).

- [ ] **Step 1: Write failing tests** in `test/broker-port.test.ts` (build the app with `createApp` and a `FakeKiwoom`, as `test/api.test.ts` does):
  - `'a user whose broker has no implementation gets 403 and no broker call'`: create a user, set `broker: 'toss'` through the store's create option, call `GET /api/me` with a 3-part key → status 403, body `{ error: '이 계정의 증권사는 이 서버에서 쓸 수 없습니다. 운영자에게 문의하세요.' }`, `fake.calls.length === 0`.
  - `'an operation the broker does not have answers 501 NOT_SUPPORTED without calling the broker'`: `createApp` with `brokers: { kiwoom: { ...kiwoomOnly(...).kiwoom, ops: { ...ops, conditionList: undefined } } }`, a user with the `condition` permission and a pinned key → `GET /api/conditions` → 501, `body.code === 'NOT_SUPPORTED'`, `body.broker === 'kiwoom'`, and no non-token call in `fake.apiCalls()`.
  - `'a Kiwoom error still answers 502 with kiwoomCode'`: queue a Kiwoom reply `{ return_code: 1700, return_msg: 'x' }` on a quote path → status 502 and `Object.keys(body)` is exactly `['error', 'kiwoomCode']`.
- [ ] **Step 2:** Run the new test file; expected: fails (no `brokers` dep yet).
- [ ] **Step 3:** Implement as specified above. Bind each Kiwoom function in `kiwoomBroker` as `(ctx, ...args) => fn({ client, user: ctx.user, creds: ctx.creds }, ...args, ...owned)`.
- [ ] **Step 4:** Update `createApp` call sites in tests to `brokers: kiwoomOnly(...)`. Tests that call Kiwoom functions directly keep doing so at the new paths.
- [ ] **Step 5:** `npm run -s typecheck` (no output), `npm test` (`fail 0`, count ≥ 497). Run `grep -n "kiwoom" src/app.ts src/auth.ts src/binding.ts` and confirm what remains is only comments, route paths (`/kiwoom_gw.py`), image paths and user-facing text.

### Task 5: Feature table, "없음" responses, and `/api/me`

**Files:**
- Create: `src/brokers/features.ts`, `test/features.test.ts`
- Modify: `src/brokers/types.ts`, `src/brokers/kiwoom/index.ts`, `src/app.ts`, `test/broker-port.test.ts`, `test/api.test.ts` (only `/api/me` whole-body assertions)

**Interfaces:**
- Consumes: Task 4 `Broker`, `Ops`, `UnsupportedError`, `opOf`.
- Produces in `src/brokers/features.ts`:

```ts
/** 에이전트에게 보이는 기능 이름 (kiwoom_gw.py 명령 이름에 맞춤). 공개 계약이라 바꾸지 않는다 */
export const FEATURES = {
  search: '종목 검색', stock: '종목 시세', chart: '차트', orderbook: '호가', profile: '종목 상장 정보',
  index: '지수', 'index-chart': '지수 차트',
  investors: '종목별 투자자 수급', 'investors-total': '기간 합계 투자자 수급', 'market-investors': '장중 투자자별 매매',
  strength: '체결강도', 'after-hours': '시간외단일가', short: '공매도', credit: '신용융자',
  rank: '순위', themes: '테마', sectors: '업종', 'sector-investors': '업종별 투자자 수급', etf: 'ETF', news: '뉴스',
  balance: '잔고', cash: '예수금', history: '거래내역', pnl: '실현손익', journal: '매매일지',
  orders: '주문 조회', available: '주문가능금액', order: '매수·매도', amend: '정정·취소',
  reservations: '예약주문', conditions: '조건검색', probe: '실시간 접속 확인',
} as const;
export type Feature = keyof typeof FEATURES;
/** true = 됨, false = 안 됨, 배열 = 이 값들만 됨 */
export type FeatureSupport = boolean | readonly string[];
export type FeatureTable = Record<Feature, FeatureSupport>;
/** 기능 → 그 기능을 처리하는 Ops 이름들 */
export const FEATURE_OPS: Record<Feature, readonly (keyof Ops)[]>;
```
  - `FEATURE_OPS` mapping: `search: searchStocks`; `stock: stockInfo`; `chart: stockChart`; `orderbook`; `profile: stockProfile`; `index: indexInfo`; `index-chart: indexChart`; `investors: stockInvestors`; `investors-total: stockInvestorsTotal`; `market-investors: marketInvestors`; `strength`; `after-hours: afterHours`; `short: shortSelling`; `credit`; `rank: rankings`; `themes: themes, theme`; `sectors: sectors, sectorStocks`; `sector-investors: sectorInvestors`; `etf: etf, etfList`; `news: news, newsDetail`; `balance`; `cash`; `history`; `pnl: realizedPnl, todayPnl`; `journal`; `orders: openOrders, filledOrders, fillsOn, orderStatus`; `available`; `order: placeOrder`; `amend: amendOrder`; `reservations: reservations, placeReservation, cancelReservation`; `conditions: conditionList, conditionSearch`; `probe: realtimeProbe`. `accountNumbers` belongs to no feature (it serves `/api/me`).
- `Broker.features: FeatureTable` (add to the interface).
- Partial values are plain tokens: chart and index-chart use `period` or `period:unit` (`'day'`, `'minute:5'`); `order` uses order type names; `rank` uses ranking kinds; `index` uses index codes.
- Kiwoom table (`src/brokers/kiwoom/index.ts`), built from the Kiwoom tables rather than typed by hand: everything `true` except `chart` = every `period` without units plus every `period:unit` from `CHART_UNITS` for `STOCK_CHART_PERIODS`; `index-chart` = the same for `INDEX_CHART_PERIODS`; `order` = `Object.keys(ORDER_TYPES)`. `rank` and `index` stay `true` for Kiwoom (their values are checked inside the Kiwoom op with today's messages; listing them would make `requireValue` answer first with a different message).
- Chart vocabulary becomes neutral (decision after Task 4, which made the chart ops take the raw query): move `CHART_UNITS`, `STOCK_CHART_PERIODS` and `INDEX_CHART_PERIODS` to `src/input.ts` as the API's chart vocabulary; the chart routes call `parseChartQuery(c.req.query(), STOCK_CHART_PERIODS | INDEX_CHART_PERIODS, today, CHART_UNITS)` again (same messages as before Task 4), then `requireValue`, then the op; `Ops.stockChart(ctx, code, q: ChartQuery)` and `Ops.indexChart(ctx, rawCode, q: ChartQuery)` take the parsed query. Keep the order of validation errors that the routes have now (check the Task 4 code for which of code/query is validated first and keep it).
- `/api/me` must never answer 501: when the broker has no `accountNumbers` op, answer `accounts: null` (no `accountsError`).
- `opOf(c, feature, opName)` in `src/app.ts` now takes the feature: it throws `UnsupportedError(broker, feature)` when `broker.features[feature] === false` or the op is missing. Response: 501 `{ error: `${broker.name}에는 ${FEATURES[feature]} 기능이 없습니다.`, code: 'NOT_SUPPORTED', broker: broker.id, feature }`.
- `requireValue(c, feature, token)` in `src/app.ts`: when the table entry is an array that lacks `token`, throw; response 400 `{ error: `${broker.name}의 ${FEATURES[feature]}에서는 ${list.join(', ')} 만 됩니다.`, code: 'NOT_SUPPORTED', broker: broker.id, feature, allowed: list }`. Call it after the neutral parse for `chart` and `index-chart` (token from the parsed `period`/`unit`: `period` when `unit === null`, else `` `${period}:${unit}` ``) and `order` (parsed `type`, on buy and sell); and before the op for `rank` (the trimmed `:kind` param) and `index`/`index-chart` (the trimmed `:code` param against the `index` entry). `requireValue` does nothing when the entry is `true`. For Kiwoom it never fires: chart and order values are rejected first by the neutral parsers with today's messages, and `rank`/`index` are `true`.
- `GET /api/me` adds, in every branch (including the key-refused and accounts-error branches): `broker: broker.id`, `brokerName: broker.name`, `features: broker.features`.

- [ ] **Step 1: Write failing tests.**
  - `test/features.test.ts`:
    - `'every feature of every registered broker is either off in the table or has all its operations'`: for the Kiwoom broker, for each `Feature`, `features[f] === false` or every name in `FEATURE_OPS[f]` is a function in `ops`; and every key of `ops` appears in some `FEATURE_OPS` entry or is `accountNumbers`.
    - `'the Kiwoom table lists chart units and order types from the Kiwoom tables'`: `features.chart` includes `'day'`, `'minute:1'`, `'minute:60'`, `'tick:30'` and not `'minute:2'`; `features.order` deep-equals `['market', 'limit', 'limit-ioc', 'best', 'best-ioc']`; `features.conditions === true`.
  - `test/broker-port.test.ts` (a reduced broker made from the Kiwoom one: `features` with `conditions: false`, `chart: ['minute:1', 'day']`, `order: ['market', 'limit']`, and `ops` without `conditionList`/`conditionSearch`):
    - replace Task 4's 501 test expectation with the full body: `{ error: '키움증권에는 조건검색 기능이 없습니다.', code: 'NOT_SUPPORTED', broker: 'kiwoom', feature: 'conditions' }`.
    - `'a chart period outside the broker table answers 400 with the allowed values and no broker call'`: `GET /api/stocks/005930/chart?period=week` → 400, `body.code === 'NOT_SUPPORTED'`, `body.feature === 'chart'`, `deepEqual(body.allowed, ['minute:1', 'day'])`, `fake.apiCalls().length === 0`. Same for `period=minute&unit=5`.
    - `'an order type outside the broker table is refused before the preview'`: `POST /api/orders/buy` `{ code: '005930', qty: 1, type: 'best' }` → 400 with `feature: 'order'`.
    - `'me lists the broker and its feature table'`: `body.broker === 'kiwoom'`, `body.brokerName === '키움증권'`, `body.features.conditions === false`, `deepEqual(body.features.chart, ['minute:1', 'day'])`.
- [ ] **Step 2:** Run both files; expected: fail.
- [ ] **Step 3:** Implement. Update the `/api/me` whole-body assertions in `test/api.test.ts` (and any other file that `deepEqual`s a `/api/me` body) to include the three new fields.
- [ ] **Step 4:** `npm run -s typecheck`, `npm test` (`fail 0`).

### Task 6: Common order flow in `src/orders.ts`

**Files:**
- Create: `src/orders.ts`
- Modify: `src/brokers/types.ts`, `src/brokers/kiwoom/operations.ts`, `src/brokers/kiwoom/index.ts`, `src/app.ts`, `src/audit.ts`, `test/helpers.ts` and order tests (construction only), log-entry assertions (to add `broker`)

**Interfaces:**
- Consumes: Tasks 4-5.
- Produces in `src/orders.ts` (moved out of `operations.ts`, messages byte-identical for Kiwoom; where a message says "키움", build it from a short broker name so Kiwoom's text is unchanged):
  - `OrderTools { log: OrderLog; now: () => number; recentOrders: Map<string, number> }` (owned by `createApp`, shared by all brokers; the fill timings stay Kiwoom's).
  - `sendOnce(...)`: today's `sendOrder` with the Kiwoom call replaced by a callback; it logs `accepted` / `rejected` / `unknown` and decides rejected vs unknown with `err instanceof BrokerError && err.refused`. Used by buy/sell, amend, reservation place and cancel.
  - `placeOrder(port, ctx, side, order, tools, arrivedAt)`: the preview branch, the duplicate block, the log base, one `sendOnce`, then the broker's fill check; `finally` closes the broker session.
  - The broker side, added to `Ops`, replaces `placeOrder`: 

```ts
/** 주문 하나를 보내는 동안의 증권사 쪽 상태 (키움: 실시간 체결 대기). begin 은 보내기 전에 부른다 */
export interface OrderSession {
  /** 한 번 보낸다. 거절·실패는 던진다 (다시 보내지 않는다) */
  send(): Promise<{ orderNo: string | null; message: string }>;
  /** 접수 기록 뒤 체결 확인 (조회만) */
  fill(orderNo: string | null, arrivedAt: number): Promise<unknown>;
  close(): void;
}
beginOrder(ctx: OpCtx<C>, side: 'buy' | 'sell', order: OrderInput): Promise<OrderSession>;
```
  - `FEATURE_OPS.order` becomes `['beginOrder']`. The preview's `typeName` comes from `ORDER_TYPE_INFO[order.type].name` in `src/input.ts`. Amend, reservation place and reservation cancel keep their own ops but call `sendOnce` from `src/orders.ts` (their preview and send-once rules are the same code path as today).
- `src/audit.ts`: `OrderEntry.broker?: BrokerId`; every entry written from now on has it.
- `src/app.ts`: buy/sell routes call `placeOrder(port, ctx, side, order, orderTools, arrivedAt)` from `src/orders.ts`.

- [ ] **Step 1: Write failing tests** in `test/broker-port.test.ts` with a hand-made broker whose `beginOrder` returns a scripted session (no Kiwoom):
  - `'without confirm the common flow answers a preview and never begins a broker session'`: `beginOrder` call count is 0; body has `preview: true`.
  - `'a second identical confirmed order within 10 seconds is blocked before the broker'`: second response 409, `beginOrder` called once in total.
  - `'a send that throws a non-refusal error is logged unknown, answered 504 and not retried'`: `send` throws `new Error('timeout')` → status 504, `body.outcome === 'unknown'`, `send` called once, last log entry `outcome === 'unknown'` and `broker === 'kiwoom'`.
  - `'a send the broker refuses is logged rejected and answered 502'`: `send` throws a `BrokerError` subclass with `refused = true`.
  - `'the session is closed after an accepted order and after a failed one'`.
- [ ] **Step 2:** Run; expected: fail.
- [ ] **Step 3:** Implement. Move code, do not rewrite it: the realtime wait (`waitForFill`, `checkFill`, `fillFromEvent`) stays in Kiwoom and becomes the session's `fill`; `client.fillWatch` setup becomes part of `beginOrder`.
- [ ] **Step 4:** `npm run -s typecheck`, `npm test` (`fail 0`). `test/orders.test.ts`, `test/fill-watch.test.ts`, `test/reservations.test.ts` must pass with construction-only edits plus `broker: 'kiwoom'` added where a log entry is compared whole.

### Task 7: Whole-tree verification and deploy note

**Files:**
- Modify: `docs/deploy.md` (one short section)

- [ ] **Step 1:** `npm run -s typecheck`, `npm test`, `bash deploy/pack.sh` (expected: tests pass, forbidden-file check passes, `release/kiwoom-gw.tgz` written). List the archive (`tar -tzf release/kiwoom-gw.tgz | grep brokers`) and confirm `src/brokers/kiwoom/*.ts` and `src/brokers/types.ts` are inside and `src/kiwoom/` is not.
- [ ] **Step 2:** Add to `docs/deploy.md`, next to the existing deploy steps, a short note in Korean: this build adds a `broker` field to each user in `users.json` on first start (existing users become `kiwoom`); rolling back to an older build is safe for Kiwoom users (the older build drops the field).
- [ ] **Step 3:** `grep -rn "from '\./kiwoom/\|from '\.\./src/kiwoom/" src test` returns nothing.
