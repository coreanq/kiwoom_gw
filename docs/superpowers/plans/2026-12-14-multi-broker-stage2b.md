# Multi-broker stage 2b: Toss Securities — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user whose broker is Toss Securities uses the same `/api` addresses, the same connector (`kiwoom-gw`, `KIWOOM_GW_CREDENTIAL`, `/kiwoom_gw.py`) and the same preview → confirm order flow as a Kiwoom user, and every document a person or an agent reads (guide, client help, pages, mails, README, deploy doc) covers both brokers.

**Architecture:** A second `Broker` under `src/brokers/toss/` behind the port from stages 1 and 2a. Whatever differs per broker in the onboarding (notice, key entry, messages, permissions) becomes data on the `Broker` object, so routes and pages stay broker-blind. The guide and the client help print per-broker facts from `broker.features`, and a contract test keeps them equal.

**Tech Stack:** Hono 4, TypeScript with Node type stripping (`.ts` import suffixes), node:test, `fetch`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-14-multi-broker-design.md` (sections 5.3 to 5.8 and 7). The Toss API facts come from `test/fixtures/toss-spec.json` (Task 1 creates it from the downloaded OpenAPI 1.2.32).

## Global Constraints

- **Kiwoom users see no change except these:** (a) text in the guide, the client script, pages, mails, README and docs; (b) the 400 message for a malformed combined key sent before the user is known; (c) order previews and order results gain `broker` and `brokerName`. Everything else for a Kiwoom user is byte-identical to snapshot `refs/sdd/stage2a`: other `/api` bodies and statuses, requests sent to Kiwoom, `orders.jsonl` lines.
- `src/notice.ts`: `NOTICE_VERSION`, `NOTICE_CHANGED_AT`, `NOTICE_ITEMS`, `AGE_TEXT`, `PRIVACY_CONSENT_TEXT` do not change (pinned by `test/notice-pin.test.ts`). No Kiwoom user is asked to consent again.
- The fixed names stay: connector `kiwoom-gw`, env `KIWOOM_GW_CREDENTIAL`, file `/kiwoom_gw.py`, token prefix `kgw_`.
- **Order rules, whatever the broker does:** nothing is sent without `confirm: true` from the client; nothing is sent twice; a result that is not a definite refusal is "unknown", is logged, and is never resent. All six order-type requests go through `placeOrder` / `runPrepared` in `src/orders.ts`.
- **Toss never invents a value.** A field the Toss API does not give with the same meaning is `null`. A feature Toss does not have is `false` in the feature table (501). Korean stocks only: rows whose `marketCountry` is not `KR` (or whose `currency` is not `KRW`) are dropped from holdings and orders.
- **Toss refusal vs unknown:** only an HTTP 4xx answer with the Toss error envelope is `refused`. A 5xx, a timeout, a network error, or an unreadable body is "unknown".
- **One Toss token per user**, issued single-flight and shared by key proof, the link page and every operation. Reissue once only after a definite 401 `invalid-token` / `expired-token` / `token-revoked`, then repeat the call once with the same body (an order keeps its `clientOrderId`). Never retry on anything else.
- Toss data is cached per user, never shared between users (stock list, `accountSeq`).
- Secrets: no key, token, or combined key in logs, files, error messages, or test output. Tests use made-up values.
- Do not read or print `data/users.json`, `.env`, `deploy/ecosystem.config.cjs`. Repo files carry no real IP, OCID, or mail address (`kiwoom-gw.try-dabble.com` in README is the one allowed exception).
- No commits. Test count never drops (560 at the start); no existing assertion is deleted or loosened, except an assertion about wording that this plan changes on purpose (list each one in the report with the old and new text).
- Messages to users are Korean, in the style of the existing ones. The server is called "중계 서버".

## Review Focus

1. A Toss order answered 5xx or timed out: the client is told "unknown", one `unknown` log line, no second `POST /orders`.
2. A Toss call answered 401 `token-revoked` because the user's own program took the token: one reissue, one repeat, then the error as it is; an order repeat carries the same `clientOrderId`.
3. A combined key with a wrong shape for the user's broker (a Kiwoom key on a Toss account and the reverse): 400 with that broker's message, no broker call.
4. A user with several Toss accounts and no account in the key: refused with the "make the key again" message, never a guess.
5. A partial cancel on Toss (quantity smaller than the remainder): refused in the preview, never a full cancel.

## Decisions fixed here (from the spec and the 2a ledger)

- **Toss combined key:** `<token>.<b64url(client_id)>.<b64url(client_secret)>` plus `.<accountSeq>` when an account was picked. `accountSeq` matches `^[0-9]{1,19}$`.
- **Toss fingerprint:** `sha256('toss-client-id:' + clientId)`.
- **Toss feature table:** `true` for `search, stock, orderbook, profile, balance, orders, available, amend`; `chart: ['minute:1', 'day']`; `order: ['market', 'limit']`; `index` and `index-chart` only if Task 2 finds a same-meaning source for KOSPI (001) and KOSDAQ (101), with `index-chart: ['minute:1', 'day']`; everything else `false`. The spec's "candidates" (investors, short, credit, rank, sectors, history, cash) are `false` in this stage.
- **Order status vocabulary** (order status and fill): `open`, `partial`, `filled`, `rejected`, `canceled`, `replaced`, `notFound`, `unknown`. Toss mapping: `PENDING` → `open`; `PARTIAL_FILLED` → `partial`; `FILLED` → `filled`; `PENDING_CANCEL`, `PENDING_REPLACE` → `partial` if filled quantity > 0, else `open`; `REJECTED`, `CANCEL_REJECTED`, `REPLACE_REJECTED` → `rejected`; `CANCELED` → `canceled`; `REPLACED` → `replaced`; anything else → `unknown`. The Toss raw status is also returned as `brokerStatus`. Kiwoom keeps returning only what it returns today.
- **Toss orders:** `clientOrderId` is a fresh UUID per confirmed request. `confirmHighValueOrder: true` is sent only when the request body has `confirmHighValue: true`. Fill check polls `GET /orders/{orderId}` (no websocket). Cancel takes no quantity: a request with `qty` smaller than the remaining quantity is a 400; modify sends `orderType: 'LIMIT'`, `quantity`, `price`. Both answer `originalOrderNo` and `orderNo` (the new one).
- **Toss public apply** has its own switch `meta.tossApplyOpen`, default closed.
- **Broker switch** (operator only): token, key pin and consent are cleared, the broker's memory is dropped, mode becomes one the new broker offers, permissions the new broker does not use are removed.
- **Carried from 2a:** after the re-read that follows `ensureBound` in `src/app.ts`, check again that `fresh.broker === broker.id` and `broker.modes.includes(fresh.mode)`; admin create / edit / approve refuse a mode the broker does not offer; the key link GET refuses an unoffered mode as the POST does.

---

### Task 1: Toss spec fixture, HTTP client, broker skeleton

**Files:**
- Create: `test/fixtures/toss-spec.json`, `src/brokers/toss/client.ts`, `src/brokers/toss/errors.ts`, `src/brokers/toss/index.ts`
- Test: `test/toss-client.test.ts`, `test/toss-spec.test.ts`

**Interfaces — Produces:**
- `test/fixtures/toss-spec.json`: the OpenAPI document cut down to `info`, `servers`, and the `paths` and `components.schemas` reachable from: `/oauth2/token`, `/api/v1/accounts`, `/api/v1/prices`, `/api/v1/stocks`, `/api/v1/stocks/all`, `/api/v1/candles`, `/api/v1/orderbook`, `/api/v1/holdings`, `/api/v1/buying-power`, `/api/v1/sellable-quantity`, `/api/v1/orders`, `/api/v1/orders/{orderId}`, `/api/v1/orders/{orderId}/modify`, `/api/v1/orders/{orderId}/cancel`, and every path under `/api/v1/market-indicators`. Source: the path given in the dispatch. Later tasks read only this file for Toss facts.
- `class TossError extends BrokerError` with `answered`, `refused` (true only for a 4xx with the Toss envelope), `status: number | null`, `code: string | null`, `retryAfter: number | null`, and `body()` → `{ error: <Korean message>, brokerCode?: code }`. The Korean message says what happened and carries the Toss `message`; `ip-not-allowed` / token `access_denied` add how to register the server IP (WTS 설정 > Open API > 허용 IP 관리); 429 adds the wait from `Retry-After`.
- `interface TossCreds { clientId: string; clientSecret: string; accountSeq: string | null }`
- `class TossClient`:
  - `constructor(opts: { rest: string; fetch?: typeof fetch; now?: () => number; gapsMs?: Partial<Record<TossGroup, number>> })`
  - `token(userId: string, creds: TossCreds): Promise<string>` — cached until `expires_in` minus 60 s, single-flight per user, keyed by user and client id.
  - `call<T>(userId: string, creds: TossCreds, group: TossGroup, req: { method: 'GET' | 'POST'; path: string; query?: Record<string, string>; body?: unknown; account?: boolean }): Promise<T>` — returns the `result` of the success envelope; `account: true` adds `X-Tossinvest-Account` from `accountSeq(...)`; spaces calls of one user in one group by the group's gap; applies the token rule from Global Constraints.
  - `accounts(userId, creds): Promise<{ accountNo: string; accountSeq: string; accountType: string }[]>` — cached per user.
  - `accountSeq(userId, creds): Promise<string>` — `creds.accountSeq` if set (it must be in the list, else `TossError` refused "통합 키의 계좌가 이 키의 계좌 목록에 없습니다…"); else the only `BROKERAGE` account; else a refused `TossError` telling the user to make the combined key again and pick an account.
  - `dropUser(userId: string): void`
  - `TossGroup` and the default gaps from the documented per-second limits: AUTH 5, ACCOUNT 1, ASSET 5, STOCK 5, STOCK_ALL 1, MARKET_DATA 15, MARKET_DATA_CHART 20, MARKET_INDICATOR_PRICE 10, MARKET_INDICATOR_CHART 5, ORDER 10, ORDER_HISTORY 5, ORDER_INFO 3 (gap = 1000 / limit, rounded up, plus 10 %).
- `tossBroker(deps: { client: TossClient; now?: () => number; fillCheckWaitsMs?: number[] }): Broker<TossCreds>` with `id: 'toss'`, `name: '토스증권'`, `shortName: '토스'`, `modes: ['real']`, `parseCreds` (2 or 3 parts, base64url decode, shapes as in "Decisions"; wrong shape → `AuthError(400, …)` naming the Toss key), `fingerprint`, `prove` (issue a token), `dropUser`, `features` (every feature `false` for now), `ops: { accountNumbers }` returning the `accountNo` list of `BROKERAGE` accounts (the chosen one first).

- [ ] **Step 1:** Write `test/toss-spec.test.ts`: the fixture has every path listed above; a helper `tossSpec.request(method, path)` / `tossSpec.response(method, path)` (in `test/toss-spec-helper.ts`) returns required fields and enums; tests assert the order `status` enum equals the ten values in "Decisions", `interval` enum is `1m`, `1d`, and the token request fields. Run: fails (no fixture).
- [ ] **Step 2:** Build the fixture with a throwaway script (not committed) and make Step 1 pass.
- [ ] **Step 3:** Write `test/toss-client.test.ts` with a fake `fetch`, one test per rule: token request is form-urlencoded with the three fields; two concurrent calls issue one token; a token is reused until expiry; 401 `token-revoked` → one reissue and one repeat with the identical body; a second 401 is thrown; 500 → `answered: true, refused: false`; network error → `answered: false`; 400 → `refused: true` with `brokerCode`; 429 message carries the wait; `ip-not-allowed` message names the WTS menu; account header present only with `account: true`; several BROKERAGE accounts without `accountSeq` → refused; `accountSeq` not in the list → refused; calls in one group are spaced, other groups and other users are not delayed; `dropUser` forgets token and accounts; no secret appears in any error message.
- [ ] **Step 4:** Implement `client.ts`, `errors.ts`; run Step 3 tests: pass.
- [ ] **Step 5:** Tests for the broker skeleton in `test/toss-broker.test.ts`: `parseCreds` round trip for 2 and 3 parts, each wrong shape → 400; fingerprint value; `/api/me` through `createApp({ brokers: { toss } })` for a Toss user answers `broker: 'toss'`, `brokerName: '토스증권'`, the account list, and `mode: 'real'`; a Toss user with `mode: 'mock'` gets the 403 mode message and no fetch. Implement `index.ts`. Run all: pass.
- [ ] **Step 6:** `npm run -s typecheck` and `npm test`.

### Task 2: Toss market data

**Files:**
- Create: `src/brokers/toss/market.ts`, `src/brokers/results.ts`
- Modify: `src/brokers/ops.ts`, `src/brokers/toss/index.ts`
- Test: `test/toss-market.test.ts`

**Interfaces:**
- Consumes: `TossClient.call`, the fixture.
- Produces: in `src/brokers/results.ts`, one exported interface per result of `stockInfo`, `stockChart`, `orderbook`, `stockProfile`, `searchStocks`, `indexInfo`, `indexChart`. Each is the Kiwoom function's current result with every field Toss cannot supply typed `T | null`. `Ops` uses these types for the seven operations (the Kiwoom functions must still type-check unchanged; no Kiwoom runtime change).
- Toss ops for the seven operations, and the feature table entries from "Decisions".

Rules:
- Before coding, write the field map in the report: for every field of each Kiwoom result, the Toss source (path and field, with unit conversion) or `null` with the reason. A reviewer checks this map against the fixture.
- `stockInfo`: `prices` plus the two latest `1d` candles; previous close, change and change rate come from the candles; today's open / high / low / volume only when the newest candle's date (KST) is today, else `null`.
- `searchStocks`: `stocks/all` for KOSPI and KOSDAQ, cached per user for the KST day, searched the way the Kiwoom search matches (name part or 6-digit code), same result shape and limit.
- `stockChart`: only `minute:1` and `day` reach the op (the route checks the table). Page with `before` / `nextBefore` until the asked count (max 500) is met or the data ends; same order and date / time format as Kiwoom's result; `adjusted` follows the meaning of the public parameter if one exists, else Toss default.
- Numbers arrive as decimal strings: convert to numbers; ratios (0.1516) become percent where the Kiwoom field is percent.
- `indexInfo` / `indexChart`: only if the fixture has a market indicator that is the KOSPI and the KOSDAQ composite index; codes `001` and `101` map to them; any other code is a 400 with the two allowed codes. If there is no such source, leave both features `false` and say so in the report.

- [ ] **Step 1:** Field map in the report.
- [ ] **Step 2:** Tests with fake `fetch` built from fixture examples: one per op for the request (path, query, group) and the mapped result (exact object), `null` cases, the cache (second search makes no call; another user makes its own), chart paging, the today / not-today candle rule, a non-KR symbol. Run: fail.
- [ ] **Step 3:** Implement; run: pass.
- [ ] **Step 4:** Through `createApp`: a Toss user gets 400 `NOT_SUPPORTED` with `allowed` for `chart?period=week`, 501 for `/api/conditions`, and results for the seven operations. `npm run -s typecheck`, `npm test`.

### Task 3: Toss account and order queries

**Files:**
- Create: `src/brokers/toss/account.ts`
- Modify: `src/brokers/results.ts`, `src/brokers/ops.ts`, `src/brokers/toss/index.ts`
- Test: `test/toss-account.test.ts`

**Interfaces — Produces:** result interfaces and Toss ops for `balance`, `available`, `openOrders`, `filledOrders`, `fillsOn`, `orderStatus`; `statusOf(order): { status, brokerStatus, orderQty, filledQty, remainingQty, filledPrice }` exported from `account.ts` for Task 4.

Rules:
- Field map first, as in Task 2.
- `balance`: `holdings`, KR rows only; totals from the `krw` values; rates to percent.
- `available`: buy → `buying-power?currency=KRW` (`orderableCash`; `orderableQty` = floor(cash / price) only if the Kiwoom field means that, else `null`); sell → `sellable-quantity`. Fields with no Toss source are `null`.
- `openOrders`: `orders?status=OPEN`; `filledOrders`: today's closed orders with filled quantity > 0; `fillsOn(date)`: closed orders of that date with filled quantity > 0. Follow `cursor` to the end (bounded at 10 pages; if cut, say so the way the Kiwoom result reports truncation, or add `truncated: true`).
- `orderStatus(orderNo, code)`: `GET /orders/{orderId}`; 404 → `notFound`; the mapping in "Decisions"; an order whose symbol differs from `code` → `notFound`.
- Order ids are opaque strings: `orderStatus` on Toss accepts the Toss id shape (the route passes the raw value).

- [ ] **Step 1:** Field map. **Step 2:** failing tests (requests, exact results, US rows dropped, each status mapped, paging, 404). **Step 3:** implement, pass. **Step 4:** through `createApp` for a Toss user; `npm run -s typecheck`, `npm test`.

### Task 4: Toss orders

**Files:**
- Create: `src/brokers/toss/orders.ts`
- Modify: `src/brokers/toss/index.ts`, `src/input.ts` (optional `confirmHighValue` on the order body), `src/app.ts` and `src/orders.ts` (previews and results carry `broker`, `brokerName`)
- Test: `test/toss-orders.test.ts`, additions to `test/order-guard.test.ts`

**Interfaces — Produces:** Toss `beginOrder` and `amendOrder`; `order: ['market', 'limit']`, `amend: true`; order previews and results of both brokers gain `broker` and `brokerName` (after the existing keys, so Kiwoom key order is otherwise unchanged).

Rules:
- `beginOrder(ctx, side, order)`: builds the body once (`symbol`, `side`, `orderType`, `quantity` as a string, `price` for limit, `clientOrderId` = UUID, `confirmHighValueOrder: true` only when asked). `send` posts once (group ORDER) and returns `{ orderNo: orderId, message }`. `fill(orderNo, arrivedAt)` polls `GET /orders/{orderId}` at the waits (defaults 300, 700, 1500 ms; with `waitSec`, every 2 s until `waitSec` or 40 s after `arrivedAt`), stops at `filled`, `rejected`, `canceled`, returns the same shape as the Kiwoom fill (`status, filledQty, remainingQty, filledPrice, source: 'poll'`) plus `brokerStatus`. `close` does nothing.
- An order type outside the table never reaches the op (the route's `requireValue`); the op still refuses it.
- A 400 `confirm-high-value-required` is a refusal whose message tells the agent to confirm the amount with the user and send again with `--confirm-high-value`.
- The preview of a Toss order says every Toss order is a real order (no mock trading).
- `amendOrder(ctx, action, body)`: reads `orderNo`, `code`, and for modify `qty`, `price`; for cancel an optional `qty`. It looks the order up (`GET /orders/{orderId}`) to build the summary; a cancel `qty` smaller than the remaining quantity → `InputError` "토스증권은 주문의 일부만 취소할 수 없습니다…"; a missing or closed order → the Toss answer as a refusal message in the preview stage (400), nothing sent. `send` posts modify or cancel once and returns `log: { orderNo: <new id> }`, `reply: { orderNo: <new id>, originalOrderNo }`. `duplicate: null`. `unknownMessage` uses the broker's short name.
- `placeReservation`, `cancelReservation`, `reservations` stay absent (`reservations: false`).

- [ ] **Step 1:** Failing tests, fake `fetch`: body of `POST /orders` for market and limit, buy and sell; `clientOrderId` differs between two confirmed requests and is the same on the one token-retry repeat; no `confirmHighValueOrder` unless asked; without `confirm` no POST at all (preview) for buy, sell, cancel, modify; 400 → `rejected` log line and answer; 500 → `unknown` log line, 500 answer, one POST; timeout → the same; fill polling stops at `filled`; partial; a fill lookup that fails leaves the order accepted; cancel with a smaller `qty` → 400, no POST; cancel and modify answer both order numbers; the log line for each has `broker: 'toss'`; Kiwoom preview and result now carry `broker: 'kiwoom'`, `brokerName: '키움증권'`.
- [ ] **Step 2:** Implement; pass. **Step 3:** `npm run -s typecheck`, `npm test`; update only the existing assertions that compare a whole Kiwoom preview / result object (list them).

### Task 5: Onboarding per broker — notice, key entry, messages

**Files:**
- Create: `src/brokers/toss/notice.ts`, `src/brokers/kiwoom/onboarding.ts`, `src/brokers/toss/onboarding.ts`
- Modify: `src/brokers/types.ts`, `src/brokers/kiwoom/index.ts`, `src/brokers/toss/index.ts`, `src/auth.ts`, `src/binding.ts`, `src/consent.ts`, `src/links.ts`, `src/apply.ts`, `src/pages.ts`, `src/public-pages.ts`, `src/link-mail.ts`, `src/app.ts`
- Test: `test/toss-onboarding.test.ts`, additions to `test/auth.test.ts`, `test/links*.test.ts`

**Interfaces — Produces** (in `src/brokers/types.ts`):
```ts
export interface Notice { version: string; changedAt: number; items: readonly { id: string; text: string }[] }
export interface KeyEntry<C> {
  /** 키 입력 칸 (폼 이름, 화면 이름) */
  fields: readonly { name: string; label: string }[];
  /** 폼 값 → 통합 키에서 접속 토큰 뒤에 올 조각들. 틀리면 { error } */
  read(form: Record<string, unknown>): { parts: string[] } | { error: string };
  /** 키를 증명한 뒤 고를 수 있는 계좌. 없으면 묻지 않는다 */
  accounts?(user: User, creds: C): Promise<{ id: string; label: string }[]>;
  /** 고른 계좌를 조각에 더한다 */
  withAccount?(parts: readonly string[], accountId: string): string[];
  /** 화면과 메일의 안내: 키 받는 곳, 서버 IP 등록, 저장하는 것. 화면 코드가 그린다 */
  help(serverIp: string): readonly { title: string; lines: readonly string[] }[];
}
export interface BrokerMessages { keyFormat: string; keyTaken: string; notPinnedKey: string; keyRefused: string; down: string; pinMismatch: string }
// Broker<C> gains:
readonly notice: Notice;
readonly permissions: readonly Permission[];   // toss: without 'condition'
readonly keyEntry: KeyEntry<C>;
readonly messages: BrokerMessages;
```
- Kiwoom's values are today's texts, moved without rewording (its `Notice` is built from the constants in `src/notice.ts`; its messages are today's strings in `src/auth.ts` and `src/links.ts`). Kiwoom pages and mails render as today.
- Toss notice: version `'2026-12-14'`, `changedAt` 2026-12-14T00:00:00+09:00, and the seven approved items of spec 5.7 **verbatim**, ids `unaffiliated, terms, transit, real-only, single-token, liability, change`. Pin them in `test/toss-onboarding.test.ts` by SHA-256 as `test/notice-pin.test.ts` does.
- Consent everywhere compares with the user's (or the application's) broker notice: `/api` (`requireConsent`, `addNotice`), key and consent links, `/apply`.
- The malformed-key message sent before the user is known becomes broker-neutral: `Authorization 값은 "Bearer 통합키" 한 값이어야 합니다. 초대 화면에서 만든 통합 키를 그대로 넣으세요.` After the user is known, the broker's own `messages` are used.
- Key link flow (`src/links.ts`): fields, reading, messages and help come from `broker.keyEntry` / `broker.messages`. After the key is proved, if `accounts` exists and returns more than one, show an account-pick page: the key parts travel back in hidden inputs, nothing is stored, the link is not used yet; the final POST proves the key again, checks the picked account is in the list, and only then uses the link. One account or none → today's single step. The reveal page shows `<token>.<parts joined by '.'>`.
- Toss `keyEntry.help`: where the key comes from (토스증권 WTS 로그인 → 설정 > Open API 에서 `client_id`, `client_secret` 발급), IP registration (설정 > Open API 메뉴 하단의 허용 IP 관리 에 서버 IP), 국내 주문은 투자자지시 거래소가 통합(SOR)이어야 한다는 것, the one-token rule, no mock trading, what is stored.
- Carried from 2a: the re-check after the re-read in `src/app.ts`; the key link GET refuses an unoffered mode.

- [ ] **Step 1:** Failing tests: Toss notice pin; a Toss user without consent → 403; a Toss user's consent is judged against the Toss notice and a Kiwoom user's against the Kiwoom one; Toss key link: one account → combined key with two encoded parts, works on `/api/me`; several accounts → pick page with no link use and no token issued, then the final POST yields a key with the third part; a picked account not in the list → refused, link unused; wrong / swapped Toss keys → Toss `keyRefused` text; Toss down → 503 text; every Kiwoom link test passes unchanged; messages after lookup name the right broker; the neutral pre-lookup message.
- [ ] **Step 2:** Implement. **Step 3:** `npm run -s typecheck`, `npm test`.

### Task 6: Store, apply, admin — choosing and switching the broker

**Files:**
- Modify: `src/store.ts`, `src/apply.ts`, `src/public-pages.ts`, `src/admin-routes.ts`, `src/admin-pages.ts`, `src/app.ts`, `src/link-mail.ts`
- Test: `test/toss-admin.test.ts`, additions to `test/store.test.ts`, `test/apply*.test.ts`

**Interfaces — Produces:**
- `store.createUser({ name, mode, permissions, broker? })`, `Meta.tossApplyOpen: boolean` (missing → `false`), `store.switchBroker(id, broker, mode): User` (clears `tokenHash`, `keyPin`, `consent`, sets status `approved` unless suspended, keeps only permissions in the given list — the caller passes the new broker's `permissions`).
- `/apply`: a broker choice (Kiwoom, and Toss only when `tossApplyOpen`); choosing Toss fixes the mode to real and hides `condition`; the notice shown and recorded is the chosen broker's; a POST for Toss while closed is refused.
- Admin: broker shown on user cards and applications; broker chosen when creating a user; "증권사 바꾸기" on the user card (POST `/admin/users/:id/broker`), which calls `switchBroker`, drops the old broker's memory, and mails the key-entry link for the new broker when the user has a mail address; a switch for Toss public apply. Create, edit and approve refuse a mode the broker does not offer and drop permissions the broker does not use.
- Mails and link pages name the user's broker.
- The admin order table shows each line's broker. The mode choice and the permission boxes on every form follow the chosen broker (`broker.modes`, `broker.permissions`).
- Work through the inventory rows for `src/pages.ts`, `src/public-pages.ts`, `src/admin-pages.ts`, `src/link-mail.ts`, `src/mailer.ts`, `src/apply.ts`, `src/admin-routes.ts` (`doc-inventory.md` in the plan workspace); every row is either handled or listed in the report with the reason it stays.

- [ ] **Step 1:** Failing tests for each bullet, including: after a switch the old combined key answers 401, the old pin and consent are gone, the order log keeps old lines; an old-build file without `tossApplyOpen` reads closed; a Toss application while closed is refused; approving a Toss application creates a Toss real-mode user without `condition`.
- [ ] **Step 2:** Implement. **Step 3:** `npm run -s typecheck`, `npm test`.

### Task 7: Guide and client script for both brokers

**Files:**
- Modify: `src/guide.ts`, `src/client-script.ts`, `src/app.ts` (only if the guide needs the broker list)
- Test: `test/guide.test.ts`, `test/client-script.test.ts`, new `test/guide-brokers.test.ts`

**Interfaces — Consumes:** `Broker.features`, `Broker.name`, `Broker.keyEntry.help`, `FEATURES`; the inventory `doc-inventory.md` in the plan workspace (sections for these two files).

Rules:
- One guide for both brokers. `guideText(origin, brokers)` takes the registered brokers; with only Kiwoom registered the guide does not offer Toss.
- "먼저 할 일" follows spec 5.8 exactly: stored key → `me` → done (an existing user is never asked which broker); no key → ask "어느 증권사를 연결할까요? 키움증권, 토스증권" without guessing → "메일로 받은 링크가 있나요?" → secure input or `/apply` with the same broker → `me`, and say so if `me` shows another broker.
- A section per broker for preparation (account, where the key comes from, server IP registration, mock or real), built from `keyEntry.help`.
- A generated table "증권사별로 되는 기능": one row per feature in `FEATURES`, one column per broker: 됨 / 안 됨 / the allowed values. `test/guide-brokers.test.ts` parses this table back and asserts it equals each `broker.features`.
- Rules for the agent: read `features` from `me` before offering a command; a 501 / `NOT_SUPPORTED` means the broker lacks it, say so and do not imitate it with another command; `null` means the broker does not give that value; show the broker name and the account in every order preview; on Toss every order is real, say it at each preview; the high-value flow (`--confirm-high-value` only after the user confirmed the amount); Toss cancel is whole-order only and cancel / modify return a new order number; order status words `canceled`, `rejected`, `replaced`; switching broker (ask the operator, then a new link and a new combined key); wanting both (separate mail and account; this agent holds one combined key).
- Passages that are Kiwoom-only (영웅문 조건식, 간편인증 QR, 모의투자, reservations, realtime connection rule) stay and are labelled 키움증권.
- `kiwoom_gw.py`: no broker argument. Help text lists commands with a note where a command is Kiwoom-only; `me` output shows the broker and features; `--confirm-high-value` on buy and sell; cancel output shows both order numbers when present; `NOT_SUPPORTED` errors are printed with the server's message and `allowed`.
- Existing guide and client tests keep passing; an assertion changes only where its wording is one of the passages rewritten here (list each).

- [ ] **Step 1:** Failing tests for the contract table, the connect flow order, each agent rule above, the client flags and help. **Step 2:** rewrite. **Step 3:** `npm run -s typecheck`, `npm test`.

### Task 8: Register Toss; README, deploy doc, privacy text; final contracts

**Files:**
- Modify: `src/server.ts`, `src/config.ts`, `deploy/ecosystem.config.cjs.example`, `README.md`, `docs/deploy.md`, `src/notice.ts` (`PRIVACY_ITEMS` only), `src/public-pages.ts` if `/privacy` needs it
- Test: `test/config.test.ts`, `test/guide.test.ts` (README / deploy assertions), `test/route-gating.test.ts`

**Rules:**
- `TOSS_REST` (default `https://openapi.tossinvest.com`) in config; `server.ts` registers `toss: tossBroker({ client: new TossClient({ rest }) })`. `TOSS_ENABLED=0` leaves Toss unregistered (then no page, guide or apply form offers it).
- `/privacy` (`PRIVACY_ITEMS`): the collected-information line covers both brokers' key fingerprints. `NOTICE_*`, `AGE_TEXT`, `PRIVACY_CONSENT_TEXT` are not touched.
- README, every passage in the inventory: title and intro cover both brokers; "이런 걸 합니다", 책임 고지, "바로 써 보기", the agent table, "처음 한 번: 연결하기" (broker question first, then a preparation block per broker), "할 수 있는 말" with a column or mark for what works on which broker, "어떻게 동작하나", 운영자 sections (`TOSS_REST`, `TOSS_ENABLED`, Toss apply switch, broker switching, the policy caution: Toss public apply is closed by default because Toss's usage policy forbids redistribution to third parties and the operator must judge it), 안전장치 (what is stored per broker, the Toss token rule, real orders only), the address table.
- `docs/deploy.md`: the new settings; a section "토스를 켜는 빌드" with the live-check list (a Toss user: `me`, quote, balance, one-share limit order and cancel, one-share fill) and the rollback note (on an older build a Toss user reads as Kiwoom, gets 403 on the key fingerprint, no order goes out).
- Also from the inventory: `package.json` description, `scripts/smoke.mjs` and its mention in `docs/deploy.md` (label as Kiwoom-only or extend), the startup log lines in `src/server.ts`, comments in `deploy/ecosystem.config.cjs.example`. The Kiwoom screenshots stay and are captioned as Kiwoom examples. Every inventory row for README, `docs/deploy.md`, `deploy/` is handled or listed in the report with the reason it stays.
- `test/route-gating.test.ts`: for order rows, replace the forbidden-TR list with an allow-list per row (carried from 2a).
- A contract test: for every registered broker, every feature is either `false` or has all its `FEATURE_OPS` present, and the reverse.

- [ ] **Step 1:** Failing tests (config, contract, README / deploy assertions for the new sections, no real address in docs). **Step 2:** write. **Step 3:** `npm run -s typecheck`, `npm test`, `bash deploy/pack.sh` only if the dispatch says so.
