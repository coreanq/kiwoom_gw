/**
 * 공개 화면 HTML: 사용 신청(/apply), 메일 보냄(/apply/sent), 링크 다시 받기(/recover), 개인정보 안내(/privacy),
 * 메일 링크 화면(/l/:token: 신청 확인·취소, 키 입력, 동의, 사용 중단).
 * 이 파일의 화면 중 스크립트는 /apply·/recover 신청서의 Turnstile 위젯 하나뿐이다 (통합 키 화면의 복사 스크립트는 pages.ts). 사용자가 넣은 값은 모두 esc() 를 거친다.
 * 링크 화면의 폼에는 action 이 없다 (같은 주소로 POST — 토큰을 화면에 다시 쓰지 않는다). 키는 다시 채워 보여 주지 않는다.
 * 계좌 고르기 화면만 키를 숨은 칸(hidden)에 다시 담아 같은 주소로 POST 한다 (서버에는 두 단계 사이에 키를 두지 않는다).
 * 증권사마다 다른 칸(키 칸, 고지, 안내 조각)은 사용자의 증권사가 주는 것을 그대로 그린다 (broker.keyEntry, broker.notice).
 */

import type { Broker, Brokers, KeyTexts, Notice } from './brokers/types.ts';
import { consentMatches } from './consent.ts';
import { AGE_TEXT, PRIVACY_CONSENT_TEXT, PRIVACY_ITEMS } from './notice.ts';
import { brokerMark, defaultMode, esc, INVITE_CSS, layout, MODE_LABELS, PERMISSION_LABELS, serverName, type BrokerMark } from './pages.ts';
import type { Mode, Permission, User } from './store.ts';

const PUBLIC_CSS = `${INVITE_CSS}
fieldset{border:0;padding:0;margin:0 0 18px}
legend{font-size:14px;font-weight:700;margin:0 0 6px;padding:0}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:15px;line-height:1.6;margin:0 0 8px}
label.check input{width:auto;flex:none;margin:5px 0 0}
input[type=email],input[type=text]{font-family:var(--sans)}
input.mono{font-family:var(--mono)}
.help{color:var(--muted);font-size:13px;line-height:1.5;margin:-12px 0 18px}
.cf-turnstile{margin:0 0 12px}
.brokers{display:grid;grid-template-columns:repeat(auto-fit,minmax(9.5rem,1fr));gap:10px;margin:0 0 10px}
.brokers>*{display:block;border:1.5px solid #c6ccd5;border-radius:10px;padding:12px 14px;font-size:17px;font-weight:700;line-height:1.4;color:var(--ink);text-decoration:none}
.brokers small{display:block;font-size:13px;font-weight:400;color:var(--muted)}
.brokers .on{border-color:var(--act);border-width:2.5px;background:#e5edfb;color:var(--act)}
.brokers .on small{color:var(--act);font-weight:700}
.brokers a:hover{border-color:var(--act)}
.brokers .off{border-style:dashed;background:var(--surface);color:var(--muted);font-weight:400}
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

/** 신청서에 쓰는 증권사의 것: 이름(서버 이름), 고를 수 있는 모드와 권한, 고지 */
export type ApplyBroker = Pick<Broker<any>, 'id' | 'name' | 'shortName' | 'modes' | 'notice' | 'permissions'>;

/** 빈 신청서: 모드는 그 증권사의 처음 모드, 권한은 종목정보·잔고 중 그 증권사에 있는 것 */
function emptyApply(broker: ApplyBroker): ApplyValues {
  return {
    email: '', name: '', mode: defaultMode(broker), permissions: broker.permissions.filter((p) => p === 'info' || p === 'balance'),
    reason: '', notices: [], privacy: false, age: false,
  };
}

/**
 * 이 서버에 증권사가 둘 이상일 때만: 어느 증권사의 신청서인지 (고른 증권사는 강조, 고를 수 있는 다른 증권사는 링크,
 * 신청을 받지 않는 증권사는 흐리게) 와 고른 증권사의 숨은 칸. 링크의 첫째 증권사는 /apply, 나머지는 /apply?broker=..
 * 스크립트 없이 증권사마다 신청서를 서버가 그린다 (고지·모드·권한이 증권사마다 다르다)
 */
function brokerChoice(broker: ApplyBroker, offered: readonly ApplyBroker[], brokers: Brokers): string {
  const all = Object.values(brokers).filter((b): b is Broker<any> => !!b);
  if (all.length < 2) return '';
  const href = (id: string) => (id === offered[0]?.id ? '/apply' : `/apply?broker=${encodeURIComponent(id)}`);
  const items = all.map((b) => {
    if (b.id === broker.id) return `<span class="on" aria-current="true">${esc(b.name)}<small>선택됨: 이 신청서</small></span>`;
    if (offered.some((o) => o.id === b.id)) return `<a href="${esc(href(b.id))}">${esc(b.name)}<small>이 증권사로 바꾸기</small></a>`;
    return `<span class="off">${esc(b.name)}<small>지금은 신청을 받지 않습니다</small></span>`;
  });
  const others = offered.length > 1
    ? '다른 증권사를 누르면 그 증권사의 신청서로 바뀌고 적은 내용은 지워지니, 증권사부터 고르세요.'
    : `지금은 ${esc(broker.name)} 신청만 받습니다.`;
  return `<fieldset><legend>신청할 증권사</legend>
<div class="brokers">${items.join('')}</div>
<p class="note">이 신청서는 <b>${esc(broker.name)}</b> 신청서입니다. ${others} 메일 주소 하나로는 증권사 하나만 신청할 수 있습니다.</p>
</fieldset>
<input type="hidden" name="broker" value="${esc(broker.id)}">
`;
}

/**
 * broker: 신청하는 증권사 (모드·권한·고지는 그 증권사 것). offered: 지금 신청을 받는 증권사. brokers: 이 서버의 증권사.
 * 제목은 서버 이름(serverName)이고, 증권사가 둘 이상인 서버에서는 어느 증권사의 신청서인지 따로 보여 준다 (brokerChoice).
 * 증권사가 키움 하나뿐인 서버는 예전 신청서 그대로
 */
export function applyFormPage(siteKey: string, broker: ApplyBroker, offered: readonly ApplyBroker[], brokers: Brokers, values?: ApplyValues, error?: string): string {
  const v = values ?? emptyApply(broker);
  const name = `${brokerMark(broker, brokers).server} 사용 신청`;
  const choice = brokerChoice(broker, offered, brokers);
  const modes = broker.modes
    .map((m) => `<label class="check"><input type="radio" name="mode" value="${m}"${v.mode === m ? ' checked' : ''}> <span>${MODE_LABELS[m]}</span></label>`)
    .join('\n');
  const perms = broker.permissions
    .map((p) => `<label class="check"><input type="checkbox" name="perm" value="${p}"${v.permissions.includes(p) ? ' checked' : ''}> <span>${PERMISSION_LABELS[p]}</span></label>`)
    .join('\n');
  return layout(
    name,
    `<main>
<h1>${esc(name)}</h1>
<p class="lead">메일 주소가 아이디입니다. 신청하면 확인 메일이 갑니다. 메일의 링크에서 신청을 확인하면 운영자가 검토하고, 결과를 메일로 알려 드립니다.</p>
${errorBlock(error)}
<form method="post" action="/apply">
${choice}<label for="email">메일 주소</label>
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
${consentFields(broker.notice, v)}
${turnstileWidget(siteKey)}
<button>${choice ? `${esc(broker.name)}으로 신청하기` : '신청하기'}</button>
</form>
<p class="note">이미 신청했거나 통합 키를 잃어버렸다면 <a href="/recover">링크 다시 받기</a>에서 메일을 다시 받으세요.</p>
</main>
${TURNSTILE_SCRIPT}`,
    PUBLIC_CSS,
  );
}

export type RecoverPurpose = 'reissue' | 'stop';

/** brokers: 이 서버의 증권사 (제목의 서버 이름, serverName) */
export function recoverFormPage(siteKey: string, brokers: Brokers, values: { email: string; purpose: RecoverPurpose } = { email: '', purpose: 'reissue' }, error?: string): string {
  const radio = (value: RecoverPurpose, label: string) =>
    `<label class="check"><input type="radio" name="purpose" value="${value}"${values.purpose === value ? ' checked' : ''}> <span>${label}</span></label>`;
  return layout(
    `${serverName(brokers)} 링크 다시 받기`,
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

/** 그 증권사의 책임 고지 항목, 개인정보 동의(안내는 새 탭), 나이 확인 */
function consentFields(notice: Notice, v: ConsentValues): string {
  return `<fieldset><legend>책임 고지 (항목마다 확인)</legend>
${notice.items.map((n) => checkbox(`notice_${n.id}`, n.text, v.notices.includes(n.id))).join('\n')}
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

/** 신청 때 받은 동의가 그대로 적용된다는 안내 (체크 박스 대신) */
const CONSENT_ON_FILE = '<p class="note">신청할 때 동의한 책임 고지와 개인정보 안내가 그대로 적용됩니다. <a href="/privacy" target="_blank" rel="noopener">개인정보 안내 보기</a></p>';

/** 키 입력 화면에 쓰는 증권사의 것: 짧은 이름(서버 이름), 고지, 키 칸, 화면 조각 */
export type KeyPageBroker = Pick<Broker<any>, 'id' | 'shortName' | 'notice'> & { keyEntry: Pick<Broker<any>['keyEntry'], 'fields' | 'texts'> };

/** 초대·재발급 링크: 증권사 키를 받는다 (칸은 broker.keyEntry.fields). 그 증권사 고지의 지금 판 동의가 없는 사용자에게만 고지·개인정보·나이 동의도 받는다 */
export function keyEntryPage(kind: KeyLinkKind, user: Pick<User, 'name' | 'mode' | 'consent'>, broker: KeyPageBroker, serverIp: string, mark: BrokerMark, values: ConsentValues = NO_CONSENT, error?: string): string {
  const caution = KEY_CAUTIONS[kind];
  const texts = broker.keyEntry.texts;
  const fields = broker.keyEntry.fields
    .map((f) => `<label for="${esc(f.name)}">${esc(f.label)}</label>
<input type="text" name="${esc(f.name)}" id="${esc(f.name)}" class="mono" autocomplete="off" spellcheck="false" autocapitalize="off" maxlength="200" required>`)
    .join('\n');
  return layout(
    `${mark.server} 통합 키 만들기`,
    `<main>
${mark.tag}<h1>${esc(user.name)}님, ${KEY_HEADINGS[kind]}</h1>
<p class="lead">${texts.lead(user.mode)}</p>
${caution ? `<p class="caution">${esc(caution)}</p>` : ''}
${errorBlock(error)}
<form method="post">
${fields}
${texts.fieldNote()}
${consentMatches(user.consent, broker) ? CONSENT_ON_FILE : consentFields(broker.notice, values)}
${texts.storage()}
<button>통합 키 만들기</button>
</form>
<p class="note">이 링크는 AI 에이전트에게 주지 말고 직접 여세요. 통합 키를 만들기 전까지는 링크를 다시 열 수 있습니다.</p>

${texts.steps('key', user.mode, serverIp)}
</main>`,
    PUBLIC_CSS,
  );
}

/**
 * 키를 확인한 뒤 계좌가 여러 개일 때: 쓸 계좌를 고른다. 첫 화면에서 넣은 값(키 칸, 동의 체크)은 숨은 칸으로 다시 보낸다.
 * 서버는 두 단계 사이에 아무것도 두지 않고, 이 화면을 보여도 링크는 쓰지 않는다 (마지막 POST 에서 키를 다시 확인한다).
 * hidden 은 이름 → 값 (값은 여기서 esc 한다). 이 화면은 키 화면과 같은 no-store 머리글로 보낸다
 */
export function accountPickPage(
  kind: KeyLinkKind,
  user: Pick<User, 'name'>,
  hidden: readonly (readonly [string, string])[],
  accounts: readonly { id: string; label: string }[],
  mark: BrokerMark,
  error?: string,
): string {
  const caution = KEY_CAUTIONS[kind];
  return layout(
    '쓸 계좌 고르기',
    `<main>
${mark.tag}<h1>${esc(user.name)}님, 쓸 계좌를 고르세요</h1>
<p class="lead">이 키로 쓸 수 있는 계좌가 여러 개입니다. 잔고 조회와 주문에 쓸 계좌를 하나 고르면 통합 키가 나옵니다. 고른 계좌는 통합 키 끝에 붙습니다.</p>
${caution ? `<p class="caution">${esc(caution)}</p>` : ''}
${errorBlock(error)}
<form method="post">
${hidden.map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`).join('\n')}
<fieldset><legend>계좌</legend>
${accounts.map((a) => `<label class="check"><input type="radio" name="account" value="${esc(a.id)}" required> <span>${esc(a.label)}</span></label>`).join('\n')}
</fieldset>
<button>통합 키 만들기</button>
</form>
<p class="note">이 화면을 닫으면 아무것도 바뀌지 않습니다. 메일의 링크를 다시 열어 처음부터 하세요.</p>
</main>`,
    PUBLIC_CSS,
  );
}

/** 동의 링크: 그 증권사의 고지 전부와 개인정보·나이 동의만 받는다 (키 입력 없음, 통합 키는 그대로). 제목의 서버 이름도 그 증권사 것 */
export function consentPage(user: Pick<User, 'name'>, broker: Pick<Broker<any>, 'notice'>, mark: BrokerMark, values: ConsentValues = NO_CONSENT, error?: string): string {
  return layout(
    `${mark.server} 고지 확인`,
    `<main>
${mark.tag}<h1>${esc(user.name)}님, 고지를 확인해 주세요</h1>
<p class="lead">책임 고지와 개인정보 안내를 항목마다 확인하고 동의해 주세요. 지금 쓰는 통합 키는 바뀌지 않고 그대로 쓸 수 있습니다.</p>
${errorBlock(error)}
<form method="post">
${consentFields(broker.notice, values)}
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

/** 신청 확인 링크를 쓴 뒤: 접수 안내, 취소 방법(/recover), 기다리는 동안 증권사 키 받기 (texts 는 신청한 증권사의 것) */
export function confirmedPage(texts: KeyTexts, mode: Mode, serverIp: string, mark: BrokerMark): string {
  return layout(
    '신청이 접수되었습니다',
    `<main>
${mark.tag}<h1>신청이 접수되었습니다</h1>
<p class="lead">신청이 접수되었습니다. 운영자가 확인하면 메일로 알려 드립니다. 취소하려면 <a href="/recover">링크 다시 받기</a>에 같은 메일 주소를 넣으세요. 취소 링크를 보내 드립니다.</p>
${texts.steps('confirmed', mode, serverIp)}
</main>`,
    PUBLIC_CSS,
  );
}

export function publicMessagePage(title: string, message: string): string {
  return layout(title, `<main>\n<h1>${esc(title)}</h1>\n<p>${esc(message)}</p>\n</main>`, PUBLIC_CSS);
}

/** brokers: 이 서버의 증권사 (제목과 첫 문장의 서버 이름, serverName) */
export function privacyPage(contact: string | null, brokers: Brokers): string {
  const name = serverName(brokers);
  return layout(
    `${name} 개인정보 안내`,
    `<main>
<h1>개인정보 안내</h1>
<p class="lead">${name}가 사용 신청과 운영에 쓰는 개인정보입니다.</p>
${PRIVACY_ITEMS.map((item) => `<h2>${esc(item.title)}</h2>\n<p>${esc(item.text)}</p>`).join('\n')}
<h2>문의처</h2>
<p>${contact ? esc(contact) : '아직 정하지 않았습니다. 문의처가 정해질 때까지 신청을 받지 않습니다.'}</p>
</main>`,
    PUBLIC_CSS,
  );
}
