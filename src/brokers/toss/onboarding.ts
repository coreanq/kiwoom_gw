/**
 * 토스증권의 온보딩: 책임 고지, 권한, 키 입력(칸·읽기·고를 계좌·화면과 메일의 칸), 키 문구, 통합 키 조각의 모양.
 * 통합 키: <접속 토큰>.<b64url(client_id)>.<b64url(client_secret)>[.<accountSeq>]
 * 화면 문구는 토스 사실(키 받는 곳, 허용 IP 등록, 통합(SOR) 주문, 토큰 하나 규칙, 모의투자 없음, 저장하는 것)만 적는다.
 */

import { esc } from '../../pages.ts';
import { PERMISSIONS } from '../../store.ts';
import type { BrokerMessages, KeyEntry, KeyTexts } from '../types.ts';
import { ACCOUNT_SEQ, type TossClient } from './client.ts';
import { TossError } from './errors.ts';
import type { TossCreds } from './index.ts';
import { TOSS_NOTICE } from './notice.ts';

/** 통합 키의 모양이 토스 키와 맞지 않을 때 (400) */
export const TOSS_KEY_FORMAT_MESSAGE =
  'Authorization 값은 "Bearer 접속토큰.토스클라이언트ID.토스클라이언트시크릿" 한 값이어야 합니다 (ID·시크릿은 base64url, 계좌를 골랐으면 끝에 ".계좌(accountSeq)"). 키 입력 화면이 만든 통합 키를 그대로 쓰세요.';

const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** 토스 client id·secret 은 공백 없는 ASCII. 다른 증권사의 키(키움 앱 키 등)를 풀면 대개 여기서 걸린다 */
const PRINTABLE = /^[\x21-\x7e]+$/;

/** base64url 한 조각 → 원문. 정규 모양(다시 바꾸면 같은 글자)이고 원문이 공백 없는 ASCII 일 때만 */
export function decodeKeyPart(part: string | undefined): string | null {
  if (part === undefined || !BASE64URL.test(part)) return null;
  const text = Buffer.from(part, 'base64url').toString('utf8');
  if (!PRINTABLE.test(text) || Buffer.from(text, 'utf8').toString('base64url') !== part) return null;
  return text;
}

const encodeKeyPart = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

const TOSS_MESSAGES: BrokerMessages = {
  keyFormat: TOSS_KEY_FORMAT_MESSAGE,
  keyTaken: '이 토스증권 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.',
  notPinnedKey:
    '이 계정에 등록된 토스증권 키로 확인하지 못했습니다. client_id 와 client_secret 칸을 서로 바꿔 넣지 않았는지 확인하세요. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.',
  keyRefused:
    '토스증권에서 이 키를 확인하지 못했습니다. client_id 와 client_secret 칸을 서로 바꿔 넣지 않았는지, 두 값을 빠짐없이 그대로 넣었는지, 토스증권 WTS 설정 > Open API 메뉴 하단의 허용 IP 관리 에 이 서버 IP 를 넣었는지 확인하세요.',
  down: '토스증권이 지금 답하지 않습니다. 잠시 뒤 다시 시도하세요.',
  pinMismatch: '이 접속 토큰에 등록된 토스증권 client_id 와 다릅니다. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.',
};

/** 토스 사용자의 권한: 조건검색은 토스에 없다 */
const TOSS_PERMISSIONS = PERMISSIONS.filter((p) => p !== 'condition');

/** 키 칸 (폼 이름, 화면 이름, 오류에 쓰는 이름) */
const FIELDS = [
  { name: 'clientId', label: '토스 클라이언트 ID (client_id)', key: 'client_id', empty: '토스 client_id 를 넣으세요.' },
  { name: 'clientSecret', label: '토스 클라이언트 시크릿 (client_secret)', key: 'client_secret', empty: '토스 client_secret 을 넣으세요.' },
] as const;

/** 두 값을 다듬고 통합 키 조각(base64url)으로 바꾼다. 비었거나 parseCreds 가 받지 않을 값이면 그 칸을 말한다 */
function readTossKeys(form: Record<string, unknown>): { parts: string[] } | { error: string } {
  const values = FIELDS.map((f) => String(form[f.name] ?? '').trim());
  for (const [i, f] of FIELDS.entries()) if (!values[i]) return { error: f.empty };
  const parts = values.map(encodeKeyPart);
  for (const [i, f] of FIELDS.entries()) {
    if (decodeKeyPart(parts[i]) !== values[i]) {
      return { error: `${f.key} 에는 공백 없이 영문·숫자·기호만 넣을 수 있습니다. 토스증권 WTS 에서 복사한 값을 그대로 넣었는지 확인하세요.` };
    }
  }
  return { parts };
}

/** 토스증권 키를 받는 단계. last 는 마지막 단계 문구 */
function tossSteps(serverIp: string, last: string): string {
  return `<ol class="steps">
<li><strong>${esc('토스증권 WTS 에 로그인해 설정 > Open API 에서 client_id 와 client_secret 을 발급받습니다.')}</strong></li>
<li><strong>${esc('설정 > Open API 메뉴 하단의 허용 IP 관리 에 이 서버 IP 를 넣습니다.')}</strong>
<p><code class="ip">${esc(serverIp)}</code></p>
<p class="note">이 IP 가 없으면 토스증권이 요청을 막습니다.</p></li>
<li><strong>국내 주식을 주문하려면 투자자지시 거래소가 통합(SOR)으로 설정되어 있어야 합니다.</strong></li>
<li><strong>이 키는 다른 프로그램과 함께 쓰지 않습니다.</strong>
<p>토스 접근 토큰은 키 하나에 하나만 살아 있습니다. 같은 키를 다른 프로그램에서도 쓰면 서로 접속이 끊깁니다.</p></li>
<li><strong>${esc(last)}</strong></li>
</ol>`;
}

const TOSS_TEXTS: KeyTexts = {
  lead: () =>
    `${esc('토스증권 WTS 의 설정 > Open API 에서 받은 client_id 와 client_secret 을 넣으면, 접속 토큰과 이어 붙인 통합 키가 한 번만 나옵니다.')} 계좌가 여러 개면 키를 확인한 뒤 쓸 계좌를 고릅니다. 그 값을 AI 에이전트(Muse, Grok Bot 등)에 열려 있는 통합 키 입력 화면에 붙여 넣으면 됩니다. <b>토스증권에는 모의투자가 없어, 이 통합 키로 넣는 모든 주문은 실제 주문입니다.</b>`,
  fieldNote: () => '<p class="note">client_id 는 위 칸, client_secret 은 아래 칸에 넣습니다. 두 칸이 바뀌면 토스증권이 거절합니다.</p>',
  storage: () =>
    '<p class="caution"><b>서버에 저장하는 것: client_id 의 지문(SHA-256 해시) 하나.</b> 같은 client_id 는 언제나 같은 지문이 되므로, 이 지문으로 다른 사용자가 같은 키를 등록하지 못하게 하고 이 계정에 다른 키가 들어오면 막습니다. 지문은 키를 넣을 때 비교하고, AI 에이전트가 처음 연결할 때 저장합니다. client_secret 은 지문에 들어가지 않고, 지문만으로는 토스증권을 호출할 수 없습니다. client_id 와 client_secret 원문은 토스증권 확인과 통합 키를 만드는 데만 쓰고 저장하지 않습니다. 토스 접근 토큰은 만료될 때까지 서버 메모리에 둡니다.</p>',
  steps: (page, _mode, serverIp) => page === 'key'
    ? `<h2>아직 토스증권 키가 없다면</h2>
${tossSteps(serverIp, '이 화면으로 돌아와 두 값을 넣습니다.')}`
    : `<h2>기다리는 동안</h2>
<p>승인되면 메일로 받는 초대 링크에서 토스증권 client_id 와 client_secret 을 넣어 통합 키를 만듭니다. 그 전에 토스증권 키를 받아 두세요.</p>
${tossSteps(serverIp, '승인 메일의 초대 링크를 열어 두 값을 넣습니다.')}`,
  keyLayout: (account) =>
    `<p class="anatomy"><span class="t">접속 토큰</span>.<span class="a">토스 client_id</span>.<span class="s">토스 client_secret</span>${account ? '.<span class="t">고른 계좌</span>' : ''} (client_id 와 client_secret 은 base64url 로 바꿔 넣었습니다)</p>`,
  ipStep: (serverIp) => `<li><strong>${esc('토스증권 WTS 설정 > Open API 메뉴 하단의 허용 IP 관리 에 이 서버 IP 가 들어 있는지 확인합니다.')}</strong>
<p><code class="ip">${esc(serverIp)}</code></p>
<p class="note">없으면 토스증권이 요청을 막습니다.</p></li>`,
  rules: () => `<li>토스증권에서 처음 성공한 client_id 가 이 통합 키에 묶입니다. 키를 바꾸려면 운영자에게 "키 묶음 해제"와 새 초대 링크를 요청하세요.</li>
<li>토스 접근 토큰은 키 하나에 하나만 살아 있습니다. 이 키를 다른 프로그램에서도 쓰면 서로 접속이 끊깁니다.</li>
<li>토스증권에는 모의투자가 없어, 에이전트가 넣는 모든 주문은 실제 주문입니다.</li>`,
  mailKeyLine: (kind) => kind === 'invite'
    ? '아래 링크에서 토스증권 client_id 와 client_secret 을 넣으면 AI 에이전트에 넣을 통합 키가 나옵니다.'
    : '아래 링크에서 토스증권 키를 다시 넣으면 새 통합 키가 나오고, 지금 쓰는 통합 키는 더 쓸 수 없게 됩니다.',
};

/** 종합매매 계좌는 있지만 하나도 통합 키에 넣을 수 없을 때 (키 화면) */
const NO_USABLE_ACCOUNT = '이 토스증권 키로 쓸 수 있는 종합매매 계좌를 찾지 못했으니 운영자에게 문의하세요.';

/**
 * 토스가 키 자체를 거절했는가: 토스 오류 모양(토큰 발급은 OAuth 오류 모양)으로 답한 4xx 거절만. 요청 한도(429)와 5xx 는 아니다.
 * 답이 없거나 읽을 수 없는 답, HTTP 상태가 없는 거절도 아니다
 */
function isTossKeyProblem(err: unknown): boolean {
  return err instanceof TossError && err.answered && err.refused && err.status !== null && err.status >= 400 && err.status < 500 && err.status !== 429;
}

/** 토스 브로커의 온보딩 값. 고를 계좌는 이 키의 종합매매(BROKERAGE) 계좌 (계좌 목록은 TossClient 가 사용자마다 10분까지 기억한다) */
export function tossOnboarding(client: TossClient) {
  const keyEntry: KeyEntry<TossCreds> = {
    fields: FIELDS.map(({ name, label }) => ({ name, label })),
    read: readTossKeys,
    accounts: async (user, creds) => {
      const brokerage = (await client.accounts(user.id, creds)).filter((a) => a.accountType === 'BROKERAGE');
      // 통합 키에 넣을 수 있는 계좌만 고르게 한다. 종합매매 계좌가 있는데 하나도 넣을 수 없으면 거절 (종합매매 계좌가 없으면 예전처럼 묻지 않는다)
      const usable = brokerage.filter((a) => ACCOUNT_SEQ.test(a.accountSeq));
      if (brokerage.length > 0 && usable.length === 0) return { error: NO_USABLE_ACCOUNT };
      return usable.map((a) => ({ id: a.accountSeq, label: a.accountNo }));
    },
    withAccount: (parts, accountId) => [...parts, accountId],
    texts: TOSS_TEXTS,
  };
  return { notice: TOSS_NOTICE, permissions: TOSS_PERMISSIONS, keyEntry, messages: TOSS_MESSAGES, isKeyProblem: isTossKeyProblem };
}
