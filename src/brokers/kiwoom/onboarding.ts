/**
 * 키움증권의 온보딩: 책임 고지, 권한, 키 입력(칸·읽기·화면과 메일의 칸), 키 문구.
 * 문구와 화면 조각은 예전 auth.ts, links.ts, public-pages.ts, pages.ts, link-mail.ts 의 것을 그대로 옮겼다 (키움 사용자가 보는 것은 같다).
 */

import { KIWOOM_PORTAL, QR_IMAGE_NORMAL_PATH, QR_IMAGE_PATH } from '../../guide.ts';
import { NOTICE_CHANGED_AT, NOTICE_ITEMS, NOTICE_VERSION } from '../../notice.ts';
import { esc, MODE_LABELS } from '../../pages.ts';
import { PERMISSIONS, type User } from '../../store.ts';
import { BrokerError, type BrokerMessages, type KeyEntry, type KeyTexts, type Notice } from '../types.ts';

/** 통합 키의 모양이 틀렸을 때 (400, 사용자를 찾은 뒤) */
export const KEY_FORMAT_MESSAGE = 'Authorization 값은 "Bearer 접속토큰.키움앱키.키움시크릿키" 한 값이어야 합니다 (점 두 개로 이어 붙임).';
/** 다른 사용자에게 이미 묶인 키움 키 (/api 의 키 묶기와 링크 화면 공통). 다른 사용자가 누구인지는 말하지 않는다 */
export const KEY_TAKEN_MESSAGE = '이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.';

const KIWOOM_MESSAGES: BrokerMessages = {
  keyFormat: KEY_FORMAT_MESSAGE,
  keyTaken: KEY_TAKEN_MESSAGE,
  notPinnedKey:
    '이 계정에 등록된 키움 키로 확인하지 못했습니다. 앱 키와 시크릿 키 칸을 서로 바꿔 넣지 않았는지 확인하세요. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.',
  keyRefused: '키움에서 이 키를 확인하지 못했습니다. 앱 키와 시크릿 키 칸을 서로 바꿔 넣지 않았는지, 두 값을 빠짐없이 그대로 넣었는지, 키움 앱의 허용 IP 에 이 서버 IP 를 넣었는지 확인하세요.',
  down: '키움이 지금 답하지 않습니다. 잠시 뒤 다시 시도하세요.',
  pinMismatch: '이 접속 토큰에 등록된 키움 앱 키와 다릅니다. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.',
};

/** 키움 고지: src/notice.ts 의 고정 값 (바꾸지 않는다) */
export const KIWOOM_NOTICE: Notice = { version: NOTICE_VERSION, changedAt: NOTICE_CHANGED_AT, items: NOTICE_ITEMS };

/** 링크 화면에서 받은 키움 키 두 개를 검사한다. 키움 토큰 발급으로 확인하고 통합 키(토큰.앱키.시크릿)를 만드는 데만 쓰며 저장하지 않는다 */
function readKiwoomKeys(form: Record<string, unknown>): { parts: string[] } | { error: string } {
  const appKey = String(form.appKey ?? '').trim();
  const secretKey = String(form.secretKey ?? '').trim();
  if (!appKey || !secretKey) return { error: '키움 앱 키와 시크릿 키를 모두 넣으세요.' };
  // 통합 키는 점(.)으로 나누므로 키 안에 점이나 공백이 있으면 안 된다
  if (![appKey, secretKey].every((k) => /^[!-~]{1,200}$/.test(k) && !k.includes('.'))) {
    return { error: '키에 공백이나 점(.)이 들어 있습니다. 키움 포털에서 복사한 값을 그대로 넣었는지 확인하세요.' };
  }
  return { parts: [appKey, secretKey] };
}

/** 키움 REST API 키를 받는 단계 (키 입력 화면, 신청 확인 화면). last 는 마지막 단계 문구 */
function kiwoomSteps(userMode: User['mode'], serverIp: string, last: string): string {
  const mode = MODE_LABELS[userMode];
  return `<ol class="steps">
<li><strong>키움증권 계좌와 키움증권 홈페이지 ID 가 있어야 합니다.</strong>${userMode === 'mock' ? `
<p>모의투자로 쓰려면 키움 포털의 "모의투자 이용안내" 를 따라 모의투자 신청을 먼저 합니다.</p>` : ''}</li>
<li><strong>PC 에서 키움 포털에 로그인합니다.</strong>
<p><a href="${KIWOOM_PORTAL}">${KIWOOM_PORTAL}</a></p>
<p>간편인증(QR)은 휴대폰 영웅문S# 앱의 메뉴 → 인증/보안 → 간편인증 화면에서 QR 버튼을 눌러, PC 화면의 QR 을 찍습니다. 간편인증을 등록하지 않았다면 "간편인증 등록"부터 합니다.</p>
<p>QR 버튼 위치는 앱 화면 모드에 따라 다릅니다.</p>
<figure><img src="${QR_IMAGE_NORMAL_PATH}" width="480" height="981" alt="영웅문S# 일반 모드 간편인증 화면. 오른쪽 아래 QR 간편인증 버튼에 빨간 원이 그려져 있습니다."><figcaption>일반 모드: 오른쪽 아래 "QR 간편인증" 버튼</figcaption></figure>
<figure><img src="${QR_IMAGE_PATH}" width="585" height="684" alt="영웅문S# 간편 모드 간편인증 화면. 오른쪽 위 QR 코드 아이콘에 빨간 원이 그려져 있습니다."><figcaption>간편 모드: 오른쪽 위 QR 코드 아이콘</figcaption></figure></li>
<li><strong>"API 사용신청"에서 REST API 를 신청하고 앱을 등록합니다.</strong>
<p>${mode} 앱 키와 시크릿 키를 받습니다. 실전투자와 모의투자 키는 서로 다릅니다.</p></li>
<li><strong>앱의 허용 IP 에 이 서버 IP 를 넣습니다.</strong>
<p><code class="ip">${esc(serverIp)}</code></p>
<p class="note">이 IP 가 없으면 키움이 요청을 거절합니다.</p></li>
<li><strong>${esc(last)}</strong></li>
</ol>
<p class="note">조건검색을 쓰려면 PC 의 영웅문4 에서 조건식을 만들어 저장해 둡니다.</p>`;
}

/** 키 입력 화면에서 서버가 저장하는 것(앱 키 지문)을 밝힌다. 지문은 여기서 비교만 하고, 저장은 /api 첫 사용 때(binding.ts) */
const KEY_STORAGE = '<p class="caution"><b>서버에 저장하는 것: 앱 키의 지문(SHA-256 해시) 하나.</b> 같은 앱 키는 언제나 같은 지문이 되므로, 이 지문으로 다른 사용자가 같은 키를 등록하지 못하게 하고 이 계정에 다른 키가 들어오면 막습니다. 지문은 키를 넣을 때 비교하고, AI 에이전트가 처음 연결할 때 저장합니다. 시크릿 키는 지문에 들어가지 않고, 지문만으로는 키움을 호출할 수 없습니다. 앱 키와 시크릿 키 원문은 키움 확인과 통합 키를 만드는 데만 쓰고 저장하지 않습니다.</p>';

const KIWOOM_TEXTS: KeyTexts = {
  lead: (mode) =>
    `키움 REST API 에서 받은 <b>${MODE_LABELS[mode]}</b> 앱 키와 시크릿 키를 넣으면, 세 값을 이어 붙인 통합 키가 한 번만 나옵니다. 그 값을 AI 에이전트(Muse, Grok Bot 등)에 열려 있는 통합 키 입력 화면에 붙여 넣으면 됩니다.`,
  fieldNote: () => '<p class="note">키움 포털의 App Key 는 위 칸, Secret Key 는 아래 칸에 넣습니다. 두 칸이 바뀌면 키움이 거절합니다.</p>',
  storage: () => KEY_STORAGE,
  steps: (page, mode, serverIp) => page === 'key'
    ? `<h2>아직 키움 키가 없다면</h2>
${kiwoomSteps(mode, serverIp, '이 화면으로 돌아와 두 키를 넣습니다.')}`
    : `<h2>기다리는 동안</h2>
<p>승인되면 메일로 받는 초대 링크에서 키움 앱 키와 시크릿 키를 넣어 통합 키를 만듭니다. 그 전에 키움 키를 받아 두세요.</p>
${kiwoomSteps(mode, serverIp, '승인 메일의 초대 링크를 열어 두 키를 넣습니다.')}`,
  keyLayout: () => '<p class="anatomy"><span class="t">접속 토큰</span>.<span class="a">키움 앱 키</span>.<span class="s">키움 시크릿 키</span></p>',
  ipStep: (serverIp) => `<li><strong>키움 포털에서 앱의 허용 IP 에 이 서버 IP 가 들어 있는지 확인합니다.</strong>
<p><code class="ip">${esc(serverIp)}</code></p>
<p class="note">없으면 키움이 요청을 거절합니다.</p></li>`,
  rules: () => '<li>키움에서 처음 성공한 앱 키가 이 통합 키에 묶입니다. 키를 바꾸려면 운영자에게 "키 묶음 해제"와 새 초대 링크를 요청하세요.</li>',
  mailKeyLine: (kind) => kind === 'invite'
    ? '아래 링크에서 키움 앱 키와 시크릿 키를 넣으면 AI 에이전트에 넣을 통합 키가 나옵니다.'
    : '아래 링크에서 키움 키를 다시 넣으면 새 통합 키가 나오고, 지금 쓰는 통합 키는 더 쓸 수 없게 됩니다.',
};

/** 키움 키 입력: 앱 키와 시크릿 키 두 칸. 고를 계좌는 묻지 않는다 */
const KIWOOM_KEY_ENTRY = {
  fields: [
    { name: 'appKey', label: '키움 앱 키 (App Key)' },
    { name: 'secretKey', label: '키움 시크릿 키 (Secret Key)' },
  ],
  read: readKiwoomKeys,
  texts: KIWOOM_TEXTS,
} satisfies KeyEntry<unknown>;

/** 키움 브로커의 온보딩 값 (kiwoomBroker 가 펼쳐 넣는다) */
export const KIWOOM_ONBOARDING = {
  notice: KIWOOM_NOTICE,
  permissions: PERMISSIONS,
  keyEntry: KIWOOM_KEY_ENTRY,
  messages: KIWOOM_MESSAGES,
  /** 예전 링크 화면의 규칙 그대로: 키움이 답한 오류는 키 문제, 답이 없으면(장애·시간 초과) 아니다 */
  isKeyProblem: (err: unknown): boolean => err instanceof BrokerError && err.answered,
};
