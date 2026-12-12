# 사용자당 키 하나로 단순화 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 커밋하지 않은 공개 신청 작업을 "메일 하나 = 사용자 하나 = 키 하나"로 줄인다. 계좌 중복 검사, 충돌 정지, 키 다시 넣기, 기존 사용자 예외를 없애고, 키 겹침은 증명 뒤 거절만 한다.

**Architecture:** 대부분 삭제다. `src/binding.ts` 는 "키 증명 → 다른 사용자 keyPin 확인 → 같은 동기 블록에서 다시 확인하고 묶기"만 남긴다. 저장 모델에서 충돌·계좌·legacy 필드를 빼고, 링크·메일·관리 화면·가이드·배포 문서에서 그 흐름을 걷어 낸다.

**Tech Stack:** Hono 4, Node 22 (PC 24), node:test + TS type stripping (`npm test`, `npm run typecheck`).

**Spec:** `docs/superpowers/specs/2026-12-12-one-key-per-user-design.md` (2026-12-11 설계의 해당 부분을 대신한다. 나머지는 `docs/superpowers/specs/2026-12-11-public-apply-design.md` 그대로)

## Global Constraints
- 거절 메시지 (`/api` 와 링크 화면 공통, 그대로): `이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.`
- 키 겹침 검사는 키움 토큰 발급(증명) **뒤에만**. 다른 사용자의 상태와 상관없이 `keyPin` 이 같으면 거절. 아무도 멈추지 않는다.
- 단일 프로세스 전제: 마지막 await 뒤, `keyPin` 을 쓰는 같은 동기 블록에서 다시 확인한다.
- 상태: `approved | active | suspended`. 정지 해제: 토큰이 있으면 `active`, 없으면 `approved`.
- 링크 종류: `confirm, cancel, invite, reissue, consent, stop`.
- 신청 열림 조건: 운영자 스위치 + 메일 발송 + Turnstile + 문의처 (`PIN_SECRET` 없음).
- 모든 사용자는 동의 기록이 있어야 `/api` 를 쓴다 (예외 없음).
- 키움 키, 통합 키, 링크 토큰은 저장하거나 로그·응답에 찍지 않는다 (해시만). 다른 사용자가 누구인지 알리는 메시지는 없다.
- 사용자 문구는 한국어. Python 클라이언트(`src/client-script.ts` 의 String.raw)에는 백틱과 `${` 금지.
- 저장소 파일에 IP, OCID, 실제 도메인, 메일 주소를 넣지 않는다 (`도메인` 같은 자리표시만).
- 키 묶음 해제(unpin)의 뜻은 바꾸지 않는다.
- 남길 최종 리뷰 수정분: I1(예시 설정 꺾쇠), I2b + L202(거절 안내 예비분 10통, 전체 거절 동시 5통), I4(링크 화면 키움 장애 503), L179(링크 사용 한 번 저장, rekey 분기 제외), L64/M2(체결 대기를 요청 도착부터).

## Review Focus
1. 잘못 가진 사용자에게 **키 묶음 해제만** 하면, 그 사용자의 다음 요청이 키를 다시 묶는다. **삭제**하거나 **정지 후 묶음 해제**하면, 진짜 주인의 다음 요청이 묶인다.
2. 서로 다른 두 사용자가 같은 키로 동시에 첫 요청을 보내면 정확히 한 명만 묶이고, 다른 한 명은 403 거절 메시지를 받는다.
3. 옛 모양 `users.json`(2026-12-10 모양, 동의 필드 없음)이 남아 있어도 서버가 뜨고, 그 사용자의 `/api` 요청은 동의 필요 403 으로 끝난다 (500 아님).
4. `PIN_SECRET` 이 없어도, 스위치·메일·Turnstile·문의처가 갖춰지면 `/apply` 가 열린다.
5. 운영자가 관리 화면에서 만든 메일 없는 사용자: 초대 링크에서 키와 동의를 넣으면 동의가 기록되고, 그 통합 키로 `/api` 가 된다.

---

### Task 1: 사용자당 키 하나로 줄이기

**Files (확인된 것. 이름이 나오는 다른 파일도 모두 정리):**
- Modify: `src/binding.ts`, `src/auth.ts`, `src/store.ts`, `src/links.ts`, `src/link-mail.ts`, `src/admin-routes.ts`, `src/admin-pages.ts`, `src/pages.ts`, `src/public-pages.ts`, `src/apply.ts`, `src/consent.ts`, `src/config.ts`, `src/server.ts`, `src/app.ts`, `src/guide.ts`
- Modify: `README.md`, `deploy/ecosystem.config.cjs.example`, `docs/deploy.md`
- Test: `test/binding.test.ts`, `test/auth.test.ts`, `test/store.test.ts`, `test/store-migration.test.ts`, `test/links.test.ts`, `test/admin-applications.test.ts`, `test/apply.test.ts`, `test/consent.test.ts`, `test/config.test.ts`, `test/guide.test.ts`, `test/client-script.test.ts`, `test/helpers.ts`

**Interfaces:**
- Produces: `ensureBound(d: BindDeps, user: User, creds: KiwoomCreds): Promise<void>`. `BindDeps` = `{ store, client, now? }` (`secret`, `onConflict`, `accountTries` 없음). 여기서 나가는 KiwoomError 는 키 증명의 것뿐이다 (`GET /me` 가 그것만 받아 보여 주는 동작 유지).
- Produces: `KEY_TAKEN_MESSAGE` (위 거절 메시지)를 한 곳에서 export 하고, `binding.ts` 와 `links.ts` 가 같이 쓴다.
- Produces: `type UserStatus = 'approved' | 'active' | 'suspended'`. `type LinkKind = 'confirm' | 'cancel' | 'invite' | 'reissue' | 'consent' | 'stop'`. `Meta = { applyOpen: boolean }`.
- Produces: `Store.redeemLink(raw, kind: 'invite' | 'reissue', consent): string | null` (한 번 저장, 실패하면 되돌림 — 지금 동작에서 rekey 분기만 뺀다).
- 없앰: `verifyPinSecret`, `pinCheckValue`, `accountPin`, `markConflict`, `findUserByFrozenToken`, `CONFLICT_MESSAGE`, `conflictNotifier`, rekey 라우트(`/admin/users/:id/rekey-link`, `rekey-mail`), 그리고 `User` 의 `accountPins`, `conflictKeys`, `frozenTokenHash`, `legacy`, `dupSuspect`.

- [ ] **Step 1: 새 규칙의 실패하는 테스트를 쓴다** (기존 충돌·계좌 테스트는 Step 3 에서 지우거나 고친다)
  - `test/binding.test.ts`
    - "a key already pinned to another user is refused after the proof, and nobody changes": B 가 A 의 키로 첫 요청 → 403 + `KEY_TAKEN_MESSAGE`. 키움 토큰 발급은 일어나지만(증명) 주문 API 는 불리지 않음. A·B 의 저장 상태는 요청 전과 같음 (B 는 `keyPin === null`).
    - "a suspended holder still blocks the owner": A 를 정지 → B 가 같은 키 → 403.
    - "unpin alone lets the wrong holder re-bind; delete or suspend+unpin lets the owner bind": (가) A 묶음 해제만 → A 의 다음 요청이 다시 묶임, 이어서 B 는 403. (나) A 삭제 → B 의 다음 요청 200, B.keyPin 이 그 키. (다) A 정지 + 묶음 해제 → B 200.
    - "two users racing with the same key: exactly one binds": 토큰 발급을 붙잡아 둔 채 A·B 가 같은 키로 동시에 첫 요청 → 둘 다 풀면 한쪽은 200, 다른 쪽은 403. 묶인 사람은 한 명.
    - "a key nobody holds is never checked before the proof": 증명이 실패하면(키움 거절) 거절 메시지가 아니라 키움 오류가 나가고 아무것도 묶이지 않음.
  - `test/links.test.ts`: "a key pinned to another user is refused on invite and reissue, before and after the Kiwoom check, and the link stays unused" (전: 400 + 메시지, 키움 확인 중 다른 사용자가 묶은 경우: 410, 둘 다 링크 미사용).
  - `test/store-migration.test.ts`: "a 2026-12-10 users.json loads, and its users are refused for missing consent, not crashed" (로드 후 그 토큰으로 `/api/me` → 403 `CONSENT_REQUIRED_MESSAGE`).
  - `test/apply.test.ts`: "/apply opens with the switch, mail, Turnstile and contact, without PIN_SECRET" (applyBlockers 가 빈 목록, GET /apply 200).
  - `test/links.test.ts` (또는 admin 테스트): "an admin-created user without email: the invite records consent and the combined key works on /api".

- [ ] **Step 2: 실패를 확인한다**
  Run: `node --test test/binding.test.ts test/links.test.ts test/store-migration.test.ts test/apply.test.ts`
  Expected: 새 테스트가 지금 동작 때문에 실패 (예: B 가 403 이지만 메시지가 충돌 문구이고 A 까지 멈춤, applyBlockers 에 `PIN_SECRET` 남음, 마이그레이션 사용자가 legacy 라 200). 이유를 report 에 적는다.

- [ ] **Step 3: 구현한다**
  - `binding.ts`: 증명 → `current()` 다시 보기 → 다른 사용자 `keyPin === fingerprint` 면 `AuthError(403, KEY_TAKEN_MESSAGE)` → `keyPin` 쓰기. 확인과 쓰기는 마지막 await 뒤 한 동기 블록. 계좌(ka00001) 호출, HMAC, 동결, 알림을 모두 없앤다.
  - `auth.ts`: 충돌 상태·`conflictKeys`·옛 토큰 403 분기를 없앤다. 다른 키로 오면 지금의 "등록된 키움 앱 키와 다릅니다" 403 은 그대로.
  - `store.ts`: 위 필드와 메서드를 없앤다. 옛 파일에 남은 필드는 읽을 때 버린다. 옛 파일의 `status: 'conflict'` 는 `suspended` 로 읽는다. `Meta` 에서 `pinCheck` 를 뺀다.
  - `links.ts` / `link-mail.ts` / `public-pages.ts`: rekey 종류, 충돌 알림, `/recover` 의 충돌 줄을 없앤다. `keyRefusal` 은 다른 사용자 `keyPin` 만 보고 `KEY_TAKEN_MESSAGE` 를 쓴다 (키움 확인 전후 모두). I4 의 503 분류는 그대로.
  - `admin-routes.ts` / `admin-pages.ts` / `pages.ts`: rekey 버튼·라우트, 충돌·중복 의심·기존 사용자 표시를 없앤다. 메일 넣기는 메일이 없는 사용자만 허용. 사용자 카드의 키 묶음 해제 옆에 안내 한 줄: 키 다툼이면 잘못 가진 사용자를 정지한 뒤 묶음 해제하거나 삭제한다. 정지 해제 규칙은 Global Constraints 대로.
  - `apply.ts` / `config.ts` / `server.ts` / `app.ts`: `PIN_SECRET` 설정·검사·시작 거부·`onConflict` 연결을 없앤다.
  - `consent.ts`: legacy 예외를 없앤다 (동의 기록이 없으면 항상 403).
  - `guide.ts`: 충돌·키 다시 넣기·겹친 이유 403 문구를 없애고, 403 `KEY_TAKEN_MESSAGE` 를 받으면 운영자에게 문의하라고 안내하는 줄을 넣는다 (CRLF 유지).
  - `README.md` 설정 표, `deploy/ecosystem.config.cjs.example`: `PIN_SECRET` 을 뺀다.
  - `docs/deploy.md`: 7절을 "이 빌드를 처음 배포하기 전에 `data/users.json` 을 지우고, 운영자 본인은 관리 화면에서 사용자 만들기 → 초대 링크로 다시 만든다"로 바꾸고 `PIN_SECRET` 내용을 모두 뺀다. 8절에서 `PIN_SECRET` 단계를 빼고 번호를 다시 매긴다. 키 다툼 해결법(삭제 또는 정지 후 묶음 해제, 묶음 해제만 하면 다시 묶임)을 적는다. `test/guide.test.ts` 의 deploy.md 검사도 새 내용에 맞춘다.
  - 기존 충돌·계좌·rekey·legacy·frozen 테스트는 지운다. 같은 파일의 다른 테스트가 쓰는 픽스처(`test/helpers.ts`)는 새 모델에 맞춘다.

- [ ] **Step 4: 확인한다**
  Run: `npm test` 와 `npm run typecheck`
  Expected: 모두 통과, 타입 오류 0, 테스트 출력에 새 경고 없음.
  Run: `grep -rnE "PIN_SECRET|pinCheck|PinSecret|accountPin|conflictKeys|markConflict|CONFLICT_MESSAGE|onConflict|conflictNotifier|rekey|Rekey|frozenTokenHash|FrozenToken|legacy|dupSuspect" src test README.md deploy docs/deploy.md`
  Expected: 아무것도 안 나온다. (나온다면 남긴 이유를 report 에 적는다. 예: 옛 파일을 읽을 때 버리는 필드 이름을 테스트 픽스처에 적은 경우)
  Run: `grep -rnE "144\.24|ocid1|try-dabble|@gmail|@ls-electric|support@[a-z]" src test README.md deploy docs/deploy.md`
  Expected: 아무것도 안 나온다.

- [ ] **Step 5: 커밋하지 않는다.** 운영자가 커밋을 따로 정한다. report 에 바뀐 파일 목록과 Step 2·4 출력의 요약을 남긴다.
