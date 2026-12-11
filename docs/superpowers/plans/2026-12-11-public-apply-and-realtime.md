# Public sign-up (email) + realtime option A — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Anyone can apply by email, the operator approves, keys and accounts are bound to one user before any request runs, consent is recorded; plus "wait for fill" after an order and condition 편입/이탈 since the last search.

**Architecture:** Hono app, JSON-file store, server-rendered script-free pages. New focused modules: `binding.ts` (pre-handler key/account binding), `mailer.ts` (Cloudflare Email Sending + budget), `public-guard.ts` (IP, origin, Turnstile, MX), `notice.ts` (책임 고지 text + version), `public-pages.ts` (apply/sent/privacy/link pages), `kiwoom/fill-watch.ts` (realtime 00). Store gains applications, links and consent fields with a migration in its constructor.

**Tech Stack:** Node 22 (VM) / 24 (dev), TypeScript with type stripping, Hono 4.13 (`hono/body-limit`), node:test, `ws`, Python stdlib client generated in `src/client-script.ts`.

**Spec:** `docs/superpowers/specs/2026-12-11-public-apply-design.md` (read it first; this plan only adds the decisions it leaves open).

## Global Constraints
- Do not commit, push, build bundles or deploy. The operator commits after deploying. Replace every "commit" step with: run `npm test` and `npm run typecheck`, both clean. The controller saves a `git diff` snapshot to the scratchpad after each task as a rollback point.
- Operator decisions (2026-12-11): key/account overlap → both users stopped and each re-enters a newly issued key from a mailed link; 만 19세 이상 required; the public contact address is set only in the VM's `OPERATOR_CONTACT`, never in repo files.
- TDD: write the test, run it, see it fail for the expected reason, then implement.
- User-facing text in Korean. No server IP, domain, OCID or personal email in repo files.
- Python inside `src/client-script.ts` (String.raw): no backticks, no `${`.
- A local Bash hook halves backslash runs: write scripts with the Write tool, run them from Bash, or use PowerShell.
- Never log request headers, bodies, link tokens or combined keys. Error logs use the route pattern (`routePath(c)` from `hono/route`), not `c.req.path`.
- Every page goes through the existing `layout`/`page` helpers and `esc()`; keep the CSP; the only CSP exception is Turnstile on `/apply` and `/recover`.
- Single pm2 process is assumed; all uniqueness checks re-run after the last `await` and write in the same synchronous block.
- Existing tests keep passing; existing guarantees of the invite flow stay: key shown once, only hashes stored, dot/space in keys → 400 and link unused, GET never changes state.

## Review Focus
1. A user whose key is pinned elsewhere sends a buy → Kiwoom's order API is never called (Task 4 test `binding runs before the handler`).
2. Existing `users.json` from production (no new fields, used and unused invites) loads, every existing combined key keeps working, unused invites still open (Task 3 test `loads the 2026-12-10 users.json shape`).
3. Same address applies 5 times in a minute (from different IPs) → at most 1 mail, the page is identical every time, and the link in that one mail still works (Task 7 tests `repeat applications send at most one mail`, `a throttled resend leaves the delivered link working`).
4. A link token appears in no file and no log line after an exception on a link route (Task 8 test `link token never reaches the store file or the error log`).
5. Order sent with `wait` while the realtime socket fails to open → the order is sent exactly once and the polling fill check still runs (Task 2 test `socket failure never blocks or repeats the order`).

## Order of work
1. Task 0 (finish the lookup work that is already in the tree) → build the bundle → hand to the operator. The end user who requested these lookups is waiting.
2. Tasks 1–2 (realtime A) → bundle.
3. Tasks 3–11 (sign-up) → bundle. Applications stay closed until the operator finishes the setup steps.

---

### Task 0: Finish the lookup work — review fixes and guide reorganisation

**Files:**
- Modify: whatever the lookup-diff review names; `src/guide.ts`
- Test: `test/guide.test.ts`, plus a failing test per review finding in the file that owns the code

- [ ] **Step 1:** For each confirmed finding of the lookup-diff review, write the failing test, see it fail, fix, see it pass.
- [ ] **Step 2: Failing guide tests** — the guide (`guideText`) has, in this order: 연결 방법 → 명령 목록 grouped by purpose (시세·종목 / 수급·순위·테마·업종·ETF / 뉴스 / 내 계좌·기록 / 주문 / 예약주문 / 조건검색) → "안 되는 것" section → 오류와 대처 → "최근 추가 (2026-12-11)" listing the new commands. The "안 되는 것" section names: 실시간 알림(push), 기간 예약주문·조건부지정가 예약, NXT·SOR 거래소, 신용·대주 주문, 해외주식·선물옵션, 존재하지 않는 TR ka10009. Every existing assertion in `test/admin.test.ts` and `test/guide.test.ts` still passes.
- [ ] **Step 3: Reorganise** `guideText` to that order without dropping any existing rule (key handling, quantity rule, confirm rule, unknown-outcome rule, QR images).
- [ ] **Step 4: Run** `npm test`, `npm run typecheck` → pass.

### Task 1: Condition search remembers the last result (편입/이탈)

**Files:**
- Modify: `src/operations.ts` (`conditionSearch`), `src/app.ts` (`/conditions/:seq/search`), `src/client-script.ts` (print), `src/guide.ts`
- Test: `test/condition-changes.test.ts`

**Interfaces:**
- Produces: `export interface Listed { code: string; name: string }` and `export class ConditionMemory { constructor(now: () => number); diff(userId: string, seq: string, items: Listed[]): { since: string; entered: Listed[]; exited: Listed[] } | null }` — memory only, keyed `${userId}|${seq}`, stores the items and time of the last search, returns null on the first search (or after restart); `exited` names come from the previous result. `conditionSearch(ctx, seq, memory)` adds `changes` to its result.

- [ ] **Step 1: Write the failing tests** — `first search has changes null`; `second search lists entered and exited codes`: search returns [A,B] then [B,C] → `changes.entered.map(x => x.code)` deepEqual `['C']`, `changes.exited.map(x => x.code)` deepEqual `['A']`, `changes.exited[0].name` is A's name, `changes.since` is the KST time of the first search; `other user or other seq does not share memory`.
- [ ] **Step 2: Run** `node --test test/condition-changes.test.ts` → FAIL (`ConditionMemory` not exported).
- [ ] **Step 3: Implement** `ConditionMemory` in `src/operations.ts`; create one in `createApp` and pass it to `conditionSearch`.
- [ ] **Step 4: Client and guide** — `condition-search` prints changes; guide section on 조건검색: "changes 는 이 중계 서버가 마지막으로 같은 조건을 검색한 때와 비교한 것입니다. 서버가 다시 시작되면 null 입니다. 실시간 알림이 아니라 물어볼 때 비교합니다."
- [ ] **Step 5: Run** `npm test` and `npm run typecheck` → all pass.

### Task 2: Wait for the fill over realtime 00 after an order

**Files:**
- Create: `src/kiwoom/fill-watch.ts`
- Modify: `src/kiwoom/client.ts` (a session that stays open across the REST order), `src/operations.ts` (`placeOrder`, `parseOrder`), `src/app.ts`, `src/client-script.ts` (`--wait`), `src/guide.ts`
- Test: `test/fill-watch.test.ts`

**Interfaces:**
- Consumes: existing `wsSession`/`probeSession` pattern, `login`, `expectReply`, PING handling from `src/kiwoom/condition.ts` and `src/kiwoom/probe.ts`; `FillStatus` (`'open' | 'partial' | 'filled' | 'notFound'`) and `checkFill` from `src/operations.ts`.
- Realtime 00 fields (spec `주문체결(00)`, dump in `C:\Users\lsel\AppData\Local\Temp\claude\s\789288069597\scratchpad\rt00_fields.txt`): `9203` 주문번호 (7 digits), `913` 주문상태 (접수/체결/확인/취소/거부), `900` 주문수량, `902` 미체결수량, `911` 체결량 (cumulative), `910` 체결가, `914`/`915` 단위체결가/단위체결량, `919` 거부사유, `9001` 종목코드. Compare order numbers after stripping leading zeros.
- Produces:
  - `parseOrder` accepts `waitSec` (integer 0–45, default 0; anything else → `InputError('waitSec 는 0~45 초입니다.')`).
  - `placeOrder` result `fill` gains `source: 'realtime' | 'poll'`; with `913 === '거부'` → `fill.status = 'rejected'`, `fill.reason` = field 919.
  - `src/kiwoom/fill-watch.ts`: `export interface FillEvent { orderNo: string; state: string; orderQty: number; filledQty: number; remainingQty: number; filledPrice: number | null; reason: string }`; `export function parseFillEvent(values: Record<string, string>): FillEvent`; `export interface FillWatch { next(deadline: number): Promise<FillEvent | null>; close(): void }`; `export async function openFillWatch(open: () => Promise<WsLike>, token: string, setupMs: number): Promise<FillWatch | null>` (null when open/LOGIN/REG fails or exceeds `setupMs`).
- Order of operations (fixed): open socket → LOGIN → REG type 00 (grp_no '1', refresh '1', item ['']), all within `setupMs` = 3000 → **buffer every 00 event from REG onward** (a market order can fill before the REST reply gives the order number) → send the REST order exactly once → match buffered and new events by order number, keep the last, stop when `remainingQty === 0`, state is 취소/거부, or the deadline → REMOVE + close. `filledQty` = field 900 − field 902 (the spec does not say 911 is cumulative). If no matching event arrived by the deadline, do one `orderStatus` poll and report it with `source: 'poll'`. If setup fails or times out, close and use today's flow (send once, then `checkFill` polling). If the socket fails after sending, poll for the remaining time. Never resend. Apply to `placeOrder` (buy/sell) only.

- [ ] **Step 1: Write the failing tests** (fake socket + fake client, as in `test/probe.test.ts`):
  - `parseFillEvent reads the 00 fields`: `{ '9203': '0000123', '913': '체결', '900': '2', '902': '0', '911': '2', '910': '71000' }` → `orderNo '123'`, `filledQty 2`, `remainingQty 0`, `filledPrice 71000`.
  - `realtime fill is reported`: fake socket emits a 00 event for orderNo 0000123 with filled qty 2/2 → `fill.status === 'filled'`, `fill.source === 'realtime'`, `filledQty === 2`.
  - `events for other orders are ignored`.
  - `a fill that arrives before the order reply is not missed`: fake socket emits the 00 event before kt10000 resolves → `fill.status === 'filled'`, `source 'realtime'`.
  - `filled quantity comes from order minus remaining`: `{ '900': '5', '902': '2', '911': '1' }` → `filledQty 3`.
  - `no matching event polls once`: deadline passes with no event → one `orderStatus` call, `source 'poll'`.
  - `slow setup falls back`: REG reply arrives after 3 s → kt10000 called once, `fill.source === 'poll'`.
  - `partial fill then timeout`: 1 of 2 filled, deadline passes → `status === 'partial'`, `remainingQty === 1`.
  - `socket failure never blocks or repeats the order`: open throws → kt10000 called exactly once, `fill.source === 'poll'`.
  - `socket closes after sending`: falls back to polling, kt10000 called once.
  - `waitSec 0 keeps today's behaviour`: no socket opened.
  - `waitSec 46 is refused` → 400.
- [ ] **Step 2: Run** `node --test test/fill-watch.test.ts` → FAIL.
- [ ] **Step 3: Implement** as fixed above. The whole wait plus the order must stay under 50 s (client timeout 60 s).
- [ ] **Step 4: Client and guide** — `buy|sell ... --confirm [--wait N]`, default N=20 for every order type (the server answers as soon as the order is fully filled, so market orders return at once); `--wait 0` keeps today's behaviour. Guide: what `fill.source` and `rejected` mean; waiting never resends the order; on `partial`/`open` tell the user and offer `order-status` later. Note in the guide that this is a wait inside one request, not a push notification.
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` → pass.

### Task 3: Store schema, migration, applications and links

**Files:**
- Modify: `src/store.ts`
- Test: `test/store-migration.test.ts`, extend `test/store.test.ts`

**Interfaces (Produces):**
```ts
export type UserStatus = 'approved' | 'active' | 'suspended' | 'conflict';
export interface Consent { version: string; at: string }
// User gains:
//   email: string | null; consent: Consent | null; legacy: boolean;
//   accountPins: string[] | null;   // HMACs; null = not checked yet
//   dupSuspect: boolean;             // overlap found among pre-deploy users (shown, not enforced)
//   conflictKeys: string[];          // fingerprints this user may never bind again (involved in a conflict)
//   status: UserStatus
export interface Application {
  id: string; email: string; name: string; mode: Mode; permissions: Permission[]; reason: string;
  consent: Consent; state: 'unconfirmed' | 'pending'; createdAt: string; confirmedAt: string | null;
}
export type LinkKind = 'confirm' | 'cancel' | 'invite' | 'reissue' | 'rekey' | 'consent' | 'stop';
export type LinkSubject = { applicationId: string } | { userId: string };
// Store methods:
prepareLink(kind: LinkKind, subject: LinkSubject, ttlMs: number): { raw: string; commit(): void }
//   raw token for the mail; nothing is stored until commit(). commit() stores the hash and invalidates
//   older unused links of the same kind+subject. Callers commit only after the mail was sent, so a
//   throttled or failed send never kills the link already in the inbox.
createLink(kind: LinkKind, subject: LinkSubject, ttlMs: number): string   // prepareLink + commit at once (operator links shown on screen)
peekLink(raw: string): { kind: LinkKind; user?: User; application?: Application } | null
useLink(raw: string, kind: LinkKind): boolean                              // atomic: false if used/expired/wrong kind
issueToken(userId: string): string   // new kgw_ token, old one invalid; status approved → active, active stays active; suspended/conflict → throws
markConflict(userIds: string[]): void  // each: status 'conflict', its current keyPin added to conflictKeys, keyPin null, accountPins null, tokenHash null — one save
rekeyToken(userId: string): string   // only from 'conflict': status → active, new kgw_ token; otherwise throws
upsertApplication(input: Omit<Application, 'id'|'state'|'createdAt'|'confirmedAt'>): Application  // unconfirmed; replaces an unconfirmed one with same email
confirmApplication(id: string): void
approveApplication(id: string, mode: Mode, permissions: Permission[]): User   // creates User(status 'approved', email, name, consent copied), deletes application
deleteApplication(id: string): void
findUserByEmail(email: string): User | undefined
findApplicationByEmail(email: string): Application | undefined
listApplications(): Application[]
meta(): { applyOpen: boolean; pinCheck: string | null }; setMeta(patch): void
purgeExpired(): void   // unconfirmed > 24h deleted; pending > 30 days deleted (auto-reject, return them so the caller can mail); used/expired links > 7 days deleted
```
- Existing `createInvite/peekInvite/redeemInvite` become thin wrappers over `createLink('invite', {userId}, ttl)` / `peekLink` / `useLink`+`issueToken`, so `/invite/:code` keeps working for links already sent.
- Emails are stored trimmed and lowercased.

- [ ] **Step 1: Write the failing tests:**
  - `loads the 2026-12-10 users.json shape` — fixture with two users (one `keyPin` set, one null), one unused invite, one used invite → after load: every user has `email null`, `consent null`, `legacy true`, `accountPins null`, `dupSuspect false`, `status` unchanged; the unused invite opens via `peekInvite`; the used one does not; `findUserByToken` still finds both tokens.
  - `refuses to start on an unreadable store` — invalid JSON → constructor throws (no silent empty store).
  - `new users are not legacy` — `createUser` → `legacy false`.
  - `a newer link of the same kind replaces the older one` (after commit).
  - `an uncommitted link changes nothing` — prepareLink without commit: the older link still opens, the new raw does not.
  - `issueToken never revives a suspended or conflict user` — throws, status unchanged.
  - `markConflict clears both bindings and remembers the keys` — both users: status 'conflict', keyPin null, accountPins null, old token no longer found, old fingerprint in conflictKeys.
  - `rekeyToken only works from conflict`.
  - `useLink is single use and kind checked`.
  - `raw link tokens are never written` — after `createLink`, the file contents do not contain the raw token.
  - `approve copies consent and deletes the application`.
  - `purge removes unconfirmed after 24h and pending after 30 days and returns the auto-rejected`.
- [ ] **Step 2: Run** `node --test test/store-migration.test.ts test/store.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Migration fills defaults in the constructor (`legacy: true` only for users that existed in the file before the migration ran — mark by absence of the `legacy` field) and saves once. Throw on unreadable JSON.
- [ ] **Step 4: Run** `npm test`, `npm run typecheck` → pass (update existing tests only where they assert the old shape; keep their guarantees).

### Task 4: Bind key and accounts before the handler

**Files:**
- Create: `src/binding.ts`
- Modify: `src/app.ts` (Deps gains `pinSecret?: string | null`; `/api` middleware; remove the `finally` pin; admin unpin clears `accountPins`), `src/config.ts` (`pinSecret: string | null` from `PIN_SECRET`), `src/server.ts` (call `verifyPinSecret` before `serve`, pass `pinSecret`), `src/pages.ts` (conflict / dupSuspect / account-bound labels)
- Test: `test/binding.test.ts`

**Interfaces (Produces):**
```ts
export function accountPin(secret: string, account: string): string            // HMAC-SHA256 hex
export function pinCheckValue(secret: string): string                           // HMAC of 'kiwoom-gw-pin-check'
export function verifyPinSecret(store: Store, secret: string | null): void      // throws if any user has accountPins and meta.pinCheck !== pinCheckValue(secret); sets pinCheck when unset
export async function ensureBound(d: { store: Store; client: KiwoomClient; secret: string | null; onConflict?: (users: User[]) => void }, user: User, creds: KiwoomCreds): Promise<void>
//   on conflict: store.markConflict([both ids]) (the presenting user's fingerprint is also added to its conflictKeys), then onConflict(both users) (fire-and-forget; Task 7 wires the rekey mails), then throw 403
//   throws AuthError(403, …) on conflict, AuthError(503 is not allowed by AuthError → add 503 to its status union) when ka00001 fails in real mode
```
Rules, in this order:
1. **Key not pinned yet:** prove the key first with `client.token()`. Failure → rethrow Kiwoom's error unchanged (today's `onError` gives 502 with Kiwoom's message), bind nothing. A mistyped key is never bound and nobody is frozen.
2. **Proven, and the fingerprint is pinned to another user:** if both users are `legacy` → set `dupSuspect` on both, bind and continue. Otherwise → conflict for both (see `ensureBound` note), 403 "이 키움 키가 다른 사용자와 겹쳐 두 사용자 모두 멈췄습니다. 메일로 보낸 링크에서 키움에서 새로 발급한 키를 넣으세요.", handler not run.
3. **Accounts** (only when `secret !== null` and `accountPins === null`): `accountNumbers(ctx)` → HMAC each → in one synchronous block re-check fingerprint and every HMAC against all other users → write `keyPin` + `accountPins`, or on overlap set both `conflict` (both legacy → `dupSuspect` on both and write). ka00001 failure:
   - user already key-pinned before this request (e.g. legacy): let the request through, retry the account check at most once per 10 minutes (in-memory timestamp per user);
   - mock mode, key just proven: bind key, `accountPins: []`;
   - real mode, key just proven: 503 "키움에서 계좌를 확인하지 못했습니다. 잠시 뒤 다시 시도하세요.", bind nothing.
4. `secret === null` → steps 1–2 only (bind key), never call ka00001.
`authenticate` refuses `status 'conflict'` (its token is already cleared, so in practice this is the 401 path; keep an explicit 403 "키나 계좌가 다른 사용자와 겹쳐 사용이 멈췄습니다. 메일로 보낸 링크에서 키움에서 새로 발급한 키를 넣으세요." in case) and `'approved'` (no token exists, so it can't occur — no check needed). A user whose `conflictKeys` contains the presented fingerprint is refused with the same 403 before any Kiwoom call.

- [ ] **Step 1: Write the failing tests:**
  - `binding runs before the handler`: user B (no pin) presents A's key, `POST /api/orders/buy` with confirm → 403 and the fake client recorded zero `kt10000` calls.
  - `proving the key freezes both and calls onConflict with both`; `failing the proof freezes nobody`.
  - `shared account freezes both` (different app keys, same account from ka00001).
  - `a wrong key is never bound and freezes nobody` — token issue fails → Kiwoom error returned, `keyPin` stays null, other user's status unchanged (both modes).
  - `ka00001 failure in real mode → 503 and nothing bound`; `in mock mode → key bound, accountPins []`.
  - `a key-pinned legacy user is not blocked when ka00001 fails` — request runs, second request within 10 minutes makes no ka00001 call.
  - `without PIN_SECRET ka00001 is never called`.
  - `an unpinned legacy user presenting another legacy user's key is flagged, not frozen`.
  - `account numbers are stored only as HMAC` — the store file does not contain the account number.
  - `legacy overlap is flagged, not blocked`.
  - `unpin clears key and accounts`.
  - `verifyPinSecret refuses a changed secret`.
  - Existing test "the key is pinned only after Kiwoom issues a token" still passes (now satisfied by the pre-handler proof).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test`, `npm run typecheck` → pass.

### Task 5: Mailer with budget

**Files:**
- Create: `src/mailer.ts`
- Modify: `src/config.ts` (`email: { accountId, apiToken, from } | null` from `EMAIL_ACCOUNT_ID`, `EMAIL_API_TOKEN`, `EMAIL_FROM`; `operatorContact: string | null` from `OPERATOR_CONTACT`; `mailBudget` from `MAIL_DAILY_CONFIRM`=50, `MAIL_DAILY_RECOVER`=20, `MAIL_DAILY_ADMIN`=30, `MAIL_MONTHLY`=2700)
- Test: `test/mailer.test.ts`

**Interfaces (Produces):**
```ts
export type MailKind = 'confirm' | 'recover' | 'admin';
export interface MailMessage { to: string; subject: string; text: string; html: string }
export type SendFn = (m: MailMessage) => Promise<{ ok: boolean; status: number }>;
export function cloudflareSender(cfg: { accountId: string; apiToken: string; from: string; replyTo: string | null }, fetchImpl?: typeof fetch): SendFn
// POST https://api.cloudflare.com/client/v4/accounts/{accountId}/email/sending/send
// body { to, from: { address: from, name: '키움 중계 서버' }, reply_to?, subject, text, html }; ok = HTTP 200 && json.success
export type SendOutcome = 'sent' | 'budget' | 'throttled' | 'failed';
export class Mailer {
  constructor(o: { file: string; send: SendFn; now: () => number; budget: { confirm: number; recover: number; admin: number; monthly: number } });
  allow(kind: MailKind, to: string): 'ok' | 'budget' | 'throttled';   // checks only, counts nothing; callers check before preparing a link
  send(kind: MailKind, m: MailMessage): Promise<SendOutcome>;   // re-checks, counts on 'sent', persists counters in its own JSON file
  stats(): { day: string; month: string; sent: Record<MailKind, number>; monthTotal: number; blockedUntil: string | null };
}
```
- Day = KST date. Per-address throttle for `confirm` and `recover` only: 10 minutes and 3 per day per address (counted, stored as sha256 of the address). Admin mails skip the throttle and use the admin budget. Month total ≥ monthly → only `admin` passes. HTTP 429 → `blockedUntil` = next KST midnight for public kinds. Failures are recorded and not retried.

- [ ] **Step 1: Failing tests** — `request shape matches the Cloudflare REST API` (assert URL, `Authorization: Bearer`, `from.address`, `reply_to`); `confirm budget 50 per day then 'budget'`; `admin budget is separate`; `same address: second confirm within 10 minutes is 'throttled'`, `fourth in a day is 'throttled'`; `monthly cap leaves only admin`; `429 blocks public kinds until KST midnight`; `counters survive a restart` (new Mailer on the same file); `addresses are stored hashed`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test`, `npm run typecheck` → pass.

### Task 6: Public request guard

**Files:**
- Create: `src/public-guard.ts`
- Modify: `src/config.ts` (`turnstile: { siteKey, secretKey } | null` from `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`)
- Test: `test/public-guard.test.ts`

**Interfaces (Produces):**
```ts
export function clientIpKey(headers: Headers): string | null      // cf-connecting-ip only; IPv6 → first 4 hextets + '::/64'; missing → null
export function sameOrigin(headers: Headers, publicOrigin: string): boolean   // Sec-Fetch-Site 'same-origin' or Origin === publicOrigin
export class DailyCounter { constructor(now: () => number); hit(key: string, limit: number): boolean; }   // KST day; prunes old days
export type VerifyTurnstile = (token: string, ip: string) => Promise<boolean>;
export function turnstileVerifier(secretKey: string, fetchImpl?: typeof fetch): VerifyTurnstile   // POST https://challenges.cloudflare.com/turnstile/v0/siteverify
export type HasMailDomain = (domain: string) => Promise<boolean>;
export const hasMailDomain: HasMailDomain                       // dns.promises.resolveMx, else resolve4/resolve6; errors → false
export const PUBLIC_BODY_LIMIT = 8 * 1024;
```
- [ ] **Step 1: Failing tests** — `uses cf-connecting-ip only` (X-Forwarded-For ignored, missing → null); `IPv6 addresses in one /64 share a key`; `same-origin check`; `DailyCounter limits per key and resets the next KST day`; `turnstile request shape` (form fields `secret`, `response`, `remoteip`); `hasMailDomain false on NXDOMAIN` (inject resolver).
- [ ] **Step 2–4:** Run → FAIL, implement, `npm test` + typecheck → pass.

### Task 7: /apply, /apply/sent, /recover, /privacy

**Files:**
- Create: `src/notice.ts`, `src/public-pages.ts`, `src/apply.ts` (route registration + the per-state mail table)
- Modify: `src/app.ts` (Deps gains `mailer?: Mailer`, `verifyTurnstile?: VerifyTurnstile`, `hasMailDomain?: HasMailDomain`, `turnstileSiteKey?: string`, `operatorContact?: string | null`; register routes), `src/server.ts` (wire them; run `store.purgeExpired()` at startup and hourly, mailing a rejection notice for each auto-rejected application with kind `admin`), CSP for these two pages only: add `script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com`
- Test: `test/apply.test.ts`

**Interfaces:**
- `notice.ts` produces `NOTICE_VERSION = '2026-12-11'`, `NOTICE_ITEMS: { id: string; text: string }[]` (the six items of the spec), `PRIVACY_ITEMS`, `AGE_TEXT = '만 19세 이상입니다.'`.
- `applyOpen(deps): boolean` = `store.meta().applyOpen && mailer && verifyTurnstile && operatorContact && pinSecret`.
- Form fields: `email`, `name` (label "이름 (실명 권장)", help "운영자가 신청을 확인하고 주문 기록에서 누구인지 알아보는 데 씁니다. 실명을 권장합니다."), `mode`, `perm` (multi), `reason` (1–200), `notice_<id>` for each item, `privacy`, `age`, `cf-turnstile-response`. Name 1–30 chars; control and bidi-override characters (U+0000–U+001F, U+007F, U+202A–U+202E, U+2066–U+2069) stripped from name and reason.
- POST order: bodyLimit → sameOrigin (403) → clientIpKey null → 400 → validation (400 with the form re-shown, no mail) → Turnstile → MX → **re-check** applyOpen, per-IP counter (3/day), pending cap (30) → `mailer.allow(kind, email)`; if not `'ok'`, change nothing → otherwise `prepareLink` → `mailer.send` → only on `'sent'`: `commit()` and save/replace the application → always `303 /apply/sent`.
- The spec's "운영자 확인 대기" mail also carries a `cancel` link (24 h); POST on it deletes the application.
- A `conflict` user who applies or recovers gets a new `rekey` link (7 days).
- Wire `onConflict` (Task 4) here: for each user with an email, `mailer.allow('admin', …)` → `prepareLink('rekey', {userId}, 7 days)` → `mailer.send('admin', …)` → `commit()` on 'sent'. Mail text: both users stopped because the key or account matched another user; issue a new app key at Kiwoom and delete the old one, then open the link. Users without email: nothing sent (the admin card shows it).
- Test: `a conflict mails a rekey link to each user who has an email`. Same for `/recover` (5/day per IP; "기록 없음" sends nothing).
- `/recover` form has `email` and `purpose`: `reissue` ("통합 키 다시 받기", default) or `stop` ("사용 중단·삭제 요청"). For an active user, `reissue` mails a `reissue` link and `stop` mails a `stop` link; every other state follows the spec's table. Both use mail kind `recover`.
- Mail texts: subject "[키움 중계 서버] 신청 확인" etc.; body has one link `${publicOrigin}/l/${token}`, its validity, and "신청하지 않았다면 이 메일을 무시하세요."

- [ ] **Step 1: Failing tests** — `closed unless mailer, turnstile, contact, pin secret and the switch are all set`; `missing consent item → 400 and no mail`; `repeat applications send at most one mail` (5 POSTs in a minute, same address, each from a different IP → fake mailer received 1 and every response is 303 to /apply/sent); `a throttled resend leaves the delivered link working` (the link in that one mail still confirms after the 4 throttled POSTs); `a failed send changes nothing` (fake mailer returns 'failed' → no application saved, earlier link still works); `pending applicant can cancel from the status mail`; `each state sends the mail from the table` (6 cases); `recover with no record sends nothing`; `other-site POST is refused`; `no cf-connecting-ip → 400`; `fourth application from one IP in a day is refused`; `pending cap 30`; `Turnstile CSP only on /apply and /recover`; `body over 8 KB → 413`; `name with <form> is escaped`; `privacy page lists the items and the operator contact`.
- [ ] **Step 2–4:** Run → FAIL, implement, `npm test` + typecheck → pass.

### Task 8: Link pages /l/:token

**Files:**
- Modify: `src/apply.ts`, `src/public-pages.ts`, `src/app.ts` (`onError` logs `routePath(c)`), reuse `parseKiwoomKeys` and `inviteRevealPage`
- Test: `test/links.test.ts`

Every link POST goes through `bodyLimit(PUBLIC_BODY_LIMIT)` and `sameOrigin` (403) like `/apply`. Links are `/l/:token`; the old `/invite/:code` path stays and maps to the same handler for links already sent.

**Behaviour per kind (GET shows, POST acts, single use):**
- `confirm` → POST: application `pending`, page "신청이 접수되었습니다. 운영자가 확인하면 메일로 알려 드립니다. 취소하려면 같은 메일로 다시 신청하세요. 취소 링크를 보내 드립니다." with what to do meanwhile (키움 REST API 신청, 서버 IP 등록 — moved from today's invite page).
- `cancel` → POST: application deleted, page "신청을 취소했습니다."
- `invite` / `reissue` → key-entry page with every notice item, privacy and age checkboxes; POST: consent required (400 otherwise, link unused) → keys parsed (dot/space → 400, link unused) → fingerprint pinned to another user → 400 "이 키는 다른 사용자에게 등록되어 있습니다", link unused → if this user is pinned: fingerprint must equal `keyPin` and `client.token()` must succeed, else 400 with the operator-unpin message, link unused → `useLink` → `issueToken` → `client.dropUser` → consent `{NOTICE_VERSION, now}` → reveal page (unchanged).
- `rekey` → key-entry page with every notice item, privacy and age checkboxes, and "키움에서 앱 키를 새로 발급하고 이전 키는 삭제한 뒤 새 키를 넣으세요"; POST: consent required → keys parsed → fingerprint in this user's `conflictKeys` → 400 "겹쳤던 키입니다. 키움에서 새로 발급한 키를 넣으세요", link unused → pinned to another user → 400, link unused → `client.token()` must succeed, else 400, link unused → `useLink` → `rekeyToken` → `client.dropUser` → consent recorded → reveal page. Accounts are checked on the first API call (Task 4); another overlap there conflicts again.
- `consent` → full notice page; POST records consent, no key entry, token unchanged.
- `stop` → POST: user `suspended` immediately, page "사용을 멈췄습니다. 삭제는 운영자가 처리합니다."
- Suspended users: every link shows "사용이 정지된 계정입니다. 운영자에게 문의하세요 (연락처)" and acts on nothing. Conflict users: only `rekey` (and `stop`) links act; others show the rekey instruction. Deleted subject → 404.
- Extra tests: `rekey refuses the key that conflicted`; `rekey with a new proven key returns a combined key and the user is active`.

- [ ] **Step 1: Failing tests** — `GET never changes state`; `a link works once (two POSTs)`; `reissue with a different key is refused and keeps the old token working`; `reissue with the pinned key but Kiwoom refusing the token is refused`; `reissue success invalidates the old token`; `consent link records the version without touching the token`; `stop suspends`; `suspended user's link acts on nothing`; `link token never reaches the store file or the error log` (force `save()` to throw on a link route, capture `console.error`, assert neither contains the token).
- [ ] **Step 2–4:** Run → FAIL, implement, `npm test` + typecheck → pass.

### Task 9: Admin screens

**Files:**
- Modify: `src/app.ts` (admin routes), `src/pages.ts` (`adminPage` gains applications, mail stats, switch; user card fields)
- Test: extend `test/admin.test.ts`

**Routes (all POST same-origin as today):** `/admin/apply/open` (`on`/`off`), `/admin/applications/:id/approve` (mode, perm) → `approveApplication` + invite link (7 days) mailed with kind `admin`; `/admin/applications/:id/reject` → mail + delete; `/admin/applications/reject-all`; `/admin/users/:id/email` (set email for a legacy user; must not collide with any user or application); `/admin/users/:id/consent-mail`; `/admin/users/:id/reissue-mail`; `/admin/users/:id/rekey-link` (conflict users without email: shows a `rekey` link on screen once, like today's invite creation) and `/admin/users/:id/rekey-mail`. Existing unpin also clears `accountPins` and `status 'conflict'` → `active` for that user.
- [ ] **Step 1: Failing tests** — approve creates an approved user and mails an invite; reject mails and deletes; reject-all; email collision refused; consent mail uses the admin budget; card shows "기존 사용자", "충돌", "중복 의심 (기존)", consent version; applicant text with `<form><button>` renders escaped; cross-site POST refused (existing check covers new routes).
- [ ] **Step 2–4:** Run → FAIL, implement, `npm test` + typecheck → pass.

### Task 10: Consent enforcement, order log, retention

**Files:**
- Modify: `src/app.ts` (`/api` middleware after binding), `src/audit.ts` (entries gain `email: string | null`; `pruneOlderThan(ms)` run at startup and daily), `src/operations.ts` (pass email into the log base)
- Test: `test/consent.test.ts`, extend `test/orders.test.ts`

**Rules:** `legacy` users pass. Non-legacy without consent → 403 "책임 고지 동의가 필요합니다. 메일로 받은 링크에서 동의하세요." When `consent.version !== NOTICE_VERSION`: within 14 days of `NOTICE_CHANGED_AT` (constant in notice.ts) every JSON response gains `notice: '책임 고지가 바뀌었습니다. 메일의 동의 링크에서 다시 동의해야 계속 매수할 수 있습니다.'`; after 14 days only `/orders/buy` and `/reservations/buy` return 403, everything else works.
- [ ] **Step 1: Failing tests** — legacy passes; new user without consent 403; old version inside grace gets `notice`; after grace buy is 403 and sell works; order log has email; entries older than 365 days pruned; old log lines without `email` still render in admin.
- [ ] **Step 2–4:** Run → FAIL, implement, `npm test` + typecheck → pass.

### Task 11: Guide, client, README, deploy docs

**Files:**
- Modify: `src/guide.ts`, `src/client-script.ts` (403/503 messages printed as-is; `notice` field printed to stderr), `README.md`, `docs/deploy.md`, `deploy/ecosystem.config.cjs.example`
- Test: extend `test/guide.test.ts`

- [ ] **Step 1: Failing tests** — guide says to ask "메일로 받은 링크가 있나요?" before opening the secure-store input; tells Muse never to fill `/apply` or open mail links; mentions `/recover`, the three 403 reasons, `notice`, `--wait`, condition `changes`; README lists the new env vars and the operator setup steps; example ecosystem config has `PIN_SECRET`, `EMAIL_*`, `TURNSTILE_*`, `OPERATOR_CONTACT` as empty placeholders.
- [ ] **Step 2–4:** Run → FAIL, implement, `npm test` + typecheck → pass.
