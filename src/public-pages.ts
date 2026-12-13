/**
 * 공개 화면 HTML: 사용 신청(/apply), 메일 보냄(/apply/sent), 링크 다시 받기(/recover), 개인정보 안내(/privacy),
 * 메일 링크 화면(/l/:token: 신청 확인·취소, 키 입력, 동의, 사용 중단).
 * 이 파일의 화면 중 스크립트는 /apply·/recover 신청서의 Turnstile 위젯 하나뿐이다 (통합 키 화면의 복사 스크립트는 pages.ts). 사용자가 넣은 값은 모두 esc() 를 거친다.
 * 링크 화면의 폼에는 action 이 없다 (같은 주소로 POST — 토큰을 화면에 다시 쓰지 않는다). 키는 다시 채워 보여 주지 않는다.
 */

import { AGE_TEXT, consentIsCurrent, NOTICE_ITEMS, PRIVACY_CONSENT_TEXT, PRIVACY_ITEMS } from './notice.ts';
import { esc, INVITE_CSS, kiwoomSteps, layout, MODE_LABELS, PERMISSION_LABELS } from './pages.ts';
import { PERMISSIONS, type Mode, type Permission, type User } from './store.ts';

const PUBLIC_CSS = `${INVITE_CSS}
fieldset{border:0;padding:0;margin:0 0 18px}
legend{font-size:14px;font-weight:700;margin:0 0 6px;padding:0}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:15px;line-height:1.6;margin:0 0 8px}
label.check input{width:auto;flex:none;margin:5px 0 0}
input[type=email],input[type=text]{font-family:var(--sans)}
input.mono{font-family:var(--mono)}
.help{color:var(--muted);font-size:13px;line-height:1.5;margin:-12px 0 18px}
.cf-turnstile{margin:0 0 12px}
`;

const TURNSTILE_SCRIPT = '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>';

function turnstileWidget(siteKey: string): string {
  return `<div class="cf-turnstile" data-sitekey="${esc(siteKey)}" data-language="ko"></div>`;
}

function errorBlock(error?: string): string {
  return error ? `<p class="error" role="alert">${esc(error)}</p>` : '';
}

/** extraHtml 은 코드에 있는 고정 HTML 만 (사용자 값 금지) */
function checkbox(name: string, text: string, checked: boolean, extraHtml = ''): string {
  return `<label class="check"><input type="checkbox" name="${esc(name)}" value="on"${checked ? ' checked' : ''} required> <span>${esc(text)}${extraHtml}</span></label>`;
}

export interface ApplyValues {
  email: string;
  name: string;
  mode: Mode;
  permissions: Permission[];
  reason: string;
  /** 체크한 고지 항목 id */
  notices: string[];
  privacy: boolean;
  age: boolean;
}

const EMPTY_APPLY: ApplyValues = {
  email: '', name: '', mode: 'mock', permissions: ['info', 'balance'], reason: '', notices: [], privacy: false, age: false,
};

export function applyFormPage(siteKey: string, values: ApplyValues = EMPTY_APPLY, error?: string): string {
  const v = values;
  const modes = (['mock', 'real'] as const)
    .map((m) => `<label class="check"><input type="radio" name="mode" value="${m}"${v.mode === m ? ' checked' : ''}> <span>${MODE_LABELS[m]}</span></label>`)
    .join('\n');
  const perms = PERMISSIONS
    .map((p) => `<label class="check"><input type="checkbox" name="perm" value="${p}"${v.permissions.includes(p) ? ' checked' : ''}> <span>${PERMISSION_LABELS[p]}</span></label>`)
    .join('\n');
  return layout(
    '키움 중계 서버 사용 신청',
    `<main>
<h1>키움 중계 서버 사용 신청</h1>
<p class="lead">메일 주소가 아이디입니다. 신청하면 확인 메일이 갑니다. 메일의 링크에서 신청을 확인하면 운영자가 검토하고, 결과를 메일로 알려 드립니다.</p>
${errorBlock(error)}
<form method="post" action="/apply">
<label for="email">메일 주소</label>
<input type="email" name="email" id="email" value="${esc(v.email)}" maxlength="254" autocomplete="email" required>
<label for="name">이름 (실명 권장)</label>
<input type="text" name="name" id="name" value="${esc(v.name)}" maxlength="30" required>
<p class="help">운영자가 신청을 확인하고 주문 기록에서 누구인지 알아보는 데 씁니다. 실명을 권장합니다.</p>
<fieldset><legend>희망 모드</legend>
${modes}
</fieldset>
<fieldset><legend>쓰려는 기능</legend>
${perms}
</fieldset>
<label for="reason">신청 사유</label>
<input type="text" name="reason" id="reason" value="${esc(v.reason)}" maxlength="200" required>
${consentFields(v)}
${turnstileWidget(siteKey)}
<button>신청하기</button>
</form>
<p class="note">이미 신청했거나 통합 키를 잃어버렸다면 <a href="/recover">링크 다시 받기</a>에서 메일을 다시 받으세요.</p>
</main>
${TURNSTILE_SCRIPT}`,
    PUBLIC_CSS,
  );
}

export type RecoverPurpose = 'reissue' | 'stop';

export function recoverFormPage(siteKey: string, values: { email: string; purpose: RecoverPurpose } = { email: '', purpose: 'reissue' }, error?: string): string {
  const radio = (value: RecoverPurpose, label: string) =>
    `<label class="check"><input type="radio" name="purpose" value="${value}"${values.purpose === value ? ' checked' : ''}> <span>${label}</span></label>`;
  return layout(
    '키움 중계 서버 링크 다시 받기',
    `<main>
<h1>링크 다시 받기</h1>
<p class="lead">신청할 때 쓴 메일 주소를 넣으세요. 그 주소의 상태에 맞는 링크를 메일로 보냅니다.</p>
${errorBlock(error)}
<form method="post" action="/recover">
<label for="email">메일 주소</label>
<input type="email" name="email" id="email" value="${esc(values.email)}" maxlength="254" autocomplete="email" required>
<fieldset><legend>무엇을 할까요</legend>
${radio('reissue', '통합 키 다시 받기')}
${radio('stop', '사용 중단·삭제 요청')}
</fieldset>
${turnstileWidget(siteKey)}
<button>메일 받기</button>
</form>
<p class="note">아직 신청하지 않았다면 <a href="/apply">사용 신청</a>부터 하세요. <a href="/privacy">개인정보 안내</a></p>
</main>
${TURNSTILE_SCRIPT}`,
    PUBLIC_CSS,
  );
}

/** /apply·/recover 가 끝나면 언제나 이 화면 (주소의 가입 여부와 상관없이 같다) */
export function sentPage(): string {
  return layout(
    '메일을 보냈습니다',
    `<main>
<h1>메일을 보냈습니다</h1>
<p class="lead">메일의 링크를 여세요.</p>
<p class="note">메일이 오지 않으면 스팸함을 확인하세요. 같은 주소로는 10분에 한 번, 하루 세 번까지만 보냅니다.</p>
<p class="note">메일의 링크는 다른 사람이나 AI 에이전트에게 주지 말고 직접 여세요.</p>
</main>`,
    PUBLIC_CSS,
  );
}

// ── 메일 링크 화면 ────────────────────────────────────

/** 체크한 고지 항목 id, 개인정보 동의, 나이 확인 */
export interface ConsentValues {
  notices: string[];
  privacy: boolean;
  age: boolean;
}

const NO_CONSENT: ConsentValues = { notices: [], privacy: false, age: false };

/** 책임 고지 항목, 개인정보 동의(안내는 새 탭), 나이 확인 */
function consentFields(v: ConsentValues): string {
  return `<fieldset><legend>책임 고지 (항목마다 확인)</legend>
${NOTICE_ITEMS.map((n) => checkbox(`notice_${n.id}`, n.text, v.notices.includes(n.id))).join('\n')}
</fieldset>
<fieldset><legend>개인정보와 나이</legend>
${checkbox('privacy', PRIVACY_CONSENT_TEXT, v.privacy, ' <a href="/privacy" target="_blank" rel="noopener">자세히 보기</a>')}
${checkbox('age', AGE_TEXT, v.age)}
</fieldset>`;
}

export type KeyLinkKind = 'invite' | 'reissue';

const KEY_HEADINGS: Record<KeyLinkKind, string> = {
  invite: 'AI 에이전트에 넣을 통합 키를 만드세요',
  reissue: '새 통합 키를 만드세요',
};

const KEY_CAUTIONS: Record<KeyLinkKind, string> = {
  invite: '',
  reissue: '새 통합 키를 만들면 지금 쓰는 통합 키는 더 쓸 수 없습니다.',
};

/** 키 입력 화면에서 서버가 저장하는 것(앱 키 지문)을 밝힌다. 지문은 여기서 비교만 하고, 저장은 /api 첫 사용 때(binding.ts) */
const KEY_STORAGE = '<p class="caution"><b>서버에 저장하는 것: 앱 키의 지문(SHA-256 해시) 하나.</b> 같은 앱 키는 언제나 같은 지문이 되므로, 이 지문으로 다른 사용자가 같은 키를 등록하지 못하게 하고 이 계정에 다른 키가 들어오면 막습니다. 지문은 키를 넣을 때 비교하고, AI 에이전트가 처음 연결할 때 저장합니다. 시크릿 키는 지문에 들어가지 않고, 지문만으로는 키움을 호출할 수 없습니다. 앱 키와 시크릿 키 원문은 키움 확인과 통합 키를 만드는 데만 쓰고 저장하지 않습니다.</p>';

/** 신청 때 받은 동의가 그대로 적용된다는 안내 (체크 박스 대신) */
const CONSENT_ON_FILE = '<p class="note">신청할 때 동의한 책임 고지와 개인정보 안내가 그대로 적용됩니다. <a href="/privacy" target="_blank" rel="noopener">개인정보 안내 보기</a></p>';

/** 초대·재발급 링크: 키움 키 두 개를 받는다. 지금 판의 동의가 없는 사용자에게만 고지·개인정보·나이 동의도 받는다 */
export function keyEntryPage(kind: KeyLinkKind, user: Pick<User, 'name' | 'mode' | 'consent'>, serverIp: string, values: ConsentValues = NO_CONSENT, error?: string): string {
  const caution = KEY_CAUTIONS[kind];
  return layout(
    '키움 중계 서버 통합 키 만들기',
    `<main>
<h1>${esc(user.name)}님, ${KEY_HEADINGS[kind]}</h1>
<p class="lead">키움 REST API 에서 받은 <b>${MODE_LABELS[user.mode]}</b> 앱 키와 시크릿 키를 넣으면, 세 값을 이어 붙인 통합 키가 한 번만 나옵니다. 그 값을 AI 에이전트(Muse, Grok Bot 등)에 열려 있는 통합 키 입력 화면에 붙여 넣으면 됩니다.</p>
${caution ? `<p class="caution">${esc(caution)}</p>` : ''}
${errorBlock(error)}
<form method="post">
<label for="appKey">키움 앱 키 (App Key)</label>
<input type="text" name="appKey" id="appKey" class="mono" autocomplete="off" spellcheck="false" autocapitalize="off" maxlength="200" required>
<label for="secretKey">키움 시크릿 키 (Secret Key)</label>
<input type="text" name="secretKey" id="secretKey" class="mono" autocomplete="off" spellcheck="false" autocapitalize="off" maxlength="200" required>
<p class="note">키움 포털의 App Key 는 위 칸, Secret Key 는 아래 칸에 넣습니다. 두 칸이 바뀌면 키움이 거절합니다.</p>
${consentIsCurrent(user.consent) ? CONSENT_ON_FILE : consentFields(values)}
${KEY_STORAGE}
<button>통합 키 만들기</button>
</form>
<p class="note">이 링크는 AI 에이전트에게 주지 말고 직접 여세요. 통합 키를 만들기 전까지는 링크를 다시 열 수 있습니다.</p>

<h2>아직 키움 키가 없다면</h2>
${kiwoomSteps(user.mode, serverIp, '이 화면으로 돌아와 두 키를 넣습니다.')}
</main>`,
    PUBLIC_CSS,
  );
}

/** 동의 링크: 고지 전부와 개인정보·나이 동의만 받는다 (키 입력 없음, 통합 키는 그대로) */
export function consentPage(user: Pick<User, 'name'>, values: ConsentValues = NO_CONSENT, error?: string): string {
  return layout(
    '키움 중계 서버 고지 확인',
    `<main>
<h1>${esc(user.name)}님, 고지를 확인해 주세요</h1>
<p class="lead">책임 고지와 개인정보 안내를 항목마다 확인하고 동의해 주세요. 지금 쓰는 통합 키는 바뀌지 않고 그대로 쓸 수 있습니다.</p>
${errorBlock(error)}
<form method="post">
${consentFields(values)}
<button>동의합니다</button>
</form>
</main>`,
    PUBLIC_CSS,
  );
}

/** 버튼 하나로 링크를 쓰는 화면 (신청 확인·취소, 사용 중단). 버튼을 눌러야(POST) 바뀐다 */
export function linkActionPage(title: string, lead: string, button: string): string {
  return layout(title, `<main>\n<h1>${esc(title)}</h1>\n<p class="lead">${esc(lead)}</p>\n<form method="post">\n<button>${esc(button)}</button>\n</form>\n</main>`, PUBLIC_CSS);
}

/** 신청 확인 링크를 쓴 뒤: 접수 안내, 취소 방법(/recover), 기다리는 동안 키움 키 받기 */
export function confirmedPage(mode: Mode, serverIp: string): string {
  return layout(
    '신청이 접수되었습니다',
    `<main>
<h1>신청이 접수되었습니다</h1>
<p class="lead">신청이 접수되었습니다. 운영자가 확인하면 메일로 알려 드립니다. 취소하려면 <a href="/recover">링크 다시 받기</a>에 같은 메일 주소를 넣으세요. 취소 링크를 보내 드립니다.</p>
<h2>기다리는 동안</h2>
<p>승인되면 메일로 받는 초대 링크에서 키움 앱 키와 시크릿 키를 넣어 통합 키를 만듭니다. 그 전에 키움 키를 받아 두세요.</p>
${kiwoomSteps(mode, serverIp, '승인 메일의 초대 링크를 열어 두 키를 넣습니다.')}
</main>`,
    PUBLIC_CSS,
  );
}

export function publicMessagePage(title: string, message: string): string {
  return layout(title, `<main>\n<h1>${esc(title)}</h1>\n<p>${esc(message)}</p>\n</main>`, PUBLIC_CSS);
}

export function privacyPage(contact: string | null): string {
  return layout(
    '키움 중계 서버 개인정보 안내',
    `<main>
<h1>개인정보 안내</h1>
<p class="lead">키움 중계 서버가 사용 신청과 운영에 쓰는 개인정보입니다.</p>
${PRIVACY_ITEMS.map((item) => `<h2>${esc(item.title)}</h2>\n<p>${esc(item.text)}</p>`).join('\n')}
<h2>문의처</h2>
<p>${contact ? esc(contact) : '아직 정하지 않았습니다. 문의처가 정해질 때까지 신청을 받지 않습니다.'}</p>
</main>`,
    PUBLIC_CSS,
  );
}
