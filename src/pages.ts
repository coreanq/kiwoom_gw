/**
 * 관리·초대 HTML (서버에서 그린다). 스크립트는 통합 키 화면의 복사 스크립트 하나뿐이고, CSP 는 그 해시만 허용한다
 */

import { createHash } from 'node:crypto';
import type { OrderEntry } from './audit.ts';
import { CONNECTOR_NAME, CREDENTIAL_ENV, KIWOOM_PORTAL, QR_IMAGE_NORMAL_PATH, QR_IMAGE_PATH } from './guide.ts';
import { consentIsCurrent, NOTICE_ITEMS } from './notice.ts';
import { ORDER_TYPES } from './brokers/kiwoom/operations.ts';
import { PERMISSIONS, type Consent, type Permission, type User, type UserStatus } from './store.ts';

export const PERMISSION_LABELS: Record<Permission, string> = {
  info: '종목정보',
  balance: '잔고',
  buy: '매수',
  sell: '매도',
  condition: '조건검색',
};

export const MODE_LABELS = { mock: '모의투자', real: '실전투자' } as const;

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function kst(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(Date.parse(iso) + 9 * 3600_000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

const ADMIN_CSS = `body{font-family:system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#222}
h1{font-size:22px}h2{font-size:18px;margin-top:32px}
.card{border:1px solid #ddd;border-radius:8px;padding:12px 16px;margin:12px 0}
.muted{color:#777;font-size:13px}.warn{color:#b00020}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0}
form.inline{display:inline}
input[type=text],input[type=email]{padding:4px 6px}
button{padding:4px 10px;cursor:pointer}
table{border-collapse:collapse;width:100%;font-size:13px}
td,th{border-bottom:1px solid #eee;padding:4px 6px;text-align:left}
code,.token{font-family:ui-monospace,monospace;background:#f4f4f4;padding:2px 4px;border-radius:4px;word-break:break-all}
.token{display:block;padding:12px;font-size:15px;margin:8px 0}
`;

/**
 * 초대 화면 (사람이 보는 곳). 호가창 관례를 따라 파랑은 할 일(버튼·링크), 빨강은 비밀·주의.
 * 통합 키는 끊기지 않은 텍스트 하나로 두어, 복사할 때 공백이 끼지 않게 한다.
 */
export const INVITE_CSS = `
:root{--ink:#23262d;--muted:#5e6673;--rule:#e1e5eb;--surface:#f3f5f8;--act:#1c58c9;--secret:#d0242f;
--sans:"Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",system-ui,sans-serif;
--mono:"D2Coding","Consolas","SFMono-Regular",ui-monospace,monospace}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:var(--ink);font:16px/1.75 var(--sans);word-break:keep-all;overflow-wrap:anywhere}
main{max-width:40rem;margin:0 auto;padding:56px 20px 80px}
h1{font-size:26px;line-height:1.35;font-weight:800;letter-spacing:-.02em;margin:0 0 12px}
h2{font-size:19px;line-height:1.4;font-weight:700;margin:56px 0 16px}
p{margin:0 0 12px}
a{color:var(--act);text-underline-offset:3px}
a:focus-visible,button:focus-visible,input:focus-visible,.key:focus-visible{outline:3px solid var(--act);outline-offset:2px}
code{font-family:var(--mono);font-size:.92em;background:var(--surface);border-radius:4px;padding:1px 5px;word-break:break-all}
.lead{font-size:17px;margin-bottom:28px}
.note{color:var(--muted);font-size:14px;line-height:1.6}
form{border:1px solid var(--rule);border-radius:12px;padding:20px;margin:0 0 16px}
label{display:block;font-size:14px;font-weight:700;margin:0 0 6px}
input{display:block;width:100%;font:15px/1.4 var(--mono);color:var(--ink);padding:11px 12px;border:1px solid #c6ccd5;border-radius:8px;margin:0 0 18px;background:#fff}
button{display:block;width:100%;font:700 16px/1 var(--sans);color:#fff;background:var(--act);border:0;border-radius:8px;padding:15px 20px;cursor:pointer;margin:4px 0 12px}
button:hover{background:#174aab}
.error{border-left:3px solid var(--secret);background:#fdf1f2;color:#8e1520;padding:10px 14px;border-radius:0 8px 8px 0;margin:0 0 16px}
.key{font:500 17px/1.65 var(--mono);background:var(--surface);border:1px solid var(--rule);border-left:4px solid var(--secret);border-radius:12px;padding:18px 20px;margin:0 0 10px;word-break:break-all;-webkit-user-select:all;user-select:all;cursor:pointer}
.copied{min-height:1.6em;margin:0 0 10px;font-weight:700;color:var(--act)}
.anatomy{font-size:13px;color:var(--muted);margin:0 0 24px}
.anatomy span{display:inline-block;padding:1px 8px;border-radius:999px;font-weight:700}
.anatomy .t{background:#e6e9ee;color:var(--ink)}
.anatomy .a{background:#e5edfb;color:var(--act)}
.anatomy .s{background:#fbe7e9;color:var(--secret)}
.caution{border-left:3px solid var(--secret);padding:2px 0 2px 14px;margin:0 0 8px}
.ip{font:700 18px/1.4 var(--mono);background:none;padding:0;color:var(--ink)}
ol.steps{list-style:none;counter-reset:step;padding:0;margin:0}
ol.steps>li{counter-increment:step;position:relative;padding:0 0 28px 46px}
ol.steps>li::before{content:counter(step);position:absolute;left:0;top:0;width:30px;height:30px;border-radius:50%;border:1.5px solid var(--ink);background:#fff;font:700 14px/27px var(--mono);text-align:center}
ol.steps>li::after{content:"";position:absolute;left:15px;top:36px;bottom:6px;width:1.5px;background:var(--rule)}
ol.steps>li:last-child{padding-bottom:0}
ol.steps>li:last-child::after{display:none}
ol.steps strong{display:block;font-size:16px;line-height:1.6;margin:2px 0 4px}
ol.steps p{margin:0 0 8px}
figure{margin:12px 0 4px;max-width:240px}
figure img{display:block;width:100%;height:auto;border-radius:18px;border:1px solid var(--rule)}
figcaption{font-size:13px;color:var(--muted);line-height:1.5;margin-top:8px}
dl.fields{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;margin:10px 0 12px;padding:14px 16px;background:var(--surface);border-radius:10px;font-size:15px}
dl.fields dt{color:var(--muted)}
dl.fields dd{margin:0}
blockquote{margin:8px 0 0;padding:10px 14px;background:var(--surface);border-radius:10px}
ul.rules{padding-left:20px;margin:0}
ul.rules li{margin:0 0 8px}
@media (max-width:480px){main{padding-top:32px}h1{font-size:23px}.key{font-size:15px;padding:14px 16px}}
`;

export function layout(title: string, body: string, css = ADMIN_CSS): string {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
${css}</style></head><body>${body}</body></html>`;
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`);
}

export function permissionBoxes(selected: readonly Permission[], formId?: string): string {
  const formAttr = formId ? ` form="${esc(formId)}"` : '';
  return PERMISSIONS.map(
    (p) => `<label><input type="checkbox" name="perm" value="${p}"${formAttr}${selected.includes(p) ? ' checked' : ''}> ${PERMISSION_LABELS[p]}</label>`,
  ).join(' ');
}

export function modeSelect(mode: User['mode'], formId?: string): string {
  const formAttr = formId ? ` form="${esc(formId)}"` : '';
  return `<select name="mode"${formAttr}>${(['mock', 'real'] as const)
    .map((m) => `<option value="${m}"${m === mode ? ' selected' : ''}>${MODE_LABELS[m]}</option>`)
    .join('')}</select>`;
}

const STATUS_LABELS: Record<UserStatus, string> = {
  approved: '승인됨 (키 입력 전)',
  active: '사용 중',
  suspended: '<b class="warn">정지</b>',
};

/** 관리 화면의 동의 표시: 무엇에 동의했는지(체크 박스 항목), 어느 판, 언제 */
const CONSENT_ITEMS_LABEL = `체크 박스: 책임 고지 ${NOTICE_ITEMS.length}개 항목, 개인정보 수집·이용과 국외 이전, 만 19세 이상`;

export function consentLabel(consent: Consent | null): string {
  if (!consent) return '고지 동의 없음 (초대 링크나 동의 메일의 체크 박스에서 받습니다)';
  const stale = consentIsCurrent(consent) ? '' : ' · 옛 판이라 다시 동의가 필요합니다';
  return `고지 동의(${CONSENT_ITEMS_LABEL}) ${esc(consent.version)} 판, ${esc(kst(consent.at))}${stale}`;
}

/**
 * 사용자 카드. 버튼은 상태에 맞는 것만: 초대 링크는 승인됨·사용 중, 재개는 정지된 사용자, 메일은 메일이 있는 사용자.
 * 메일 넣기는 메일 없는 사용자. 키 묶음 해제 옆에 키 다툼을 푸는 방법
 */
function userCard(u: User): string {
  const id = esc(u.id);
  const editForm = `edit-${id}`;
  const action = (path: string, label: string, extra = '') =>
    `<form class="inline" method="post" action="/admin/users/${id}/${path}">${extra}<button>${label}</button></form>`;
  const emailForm = !u.email
    ? `<form class="row" method="post" action="/admin/users/${id}/email"><input type="email" name="email" placeholder="메일 주소" required maxlength="254"> <button>메일 넣기</button></form>`
    : '';
  return `<div class="card">
  <form id="${editForm}" method="post" action="/admin/users/${id}"></form>
  <div class="row"><input type="text" name="name" value="${esc(u.name)}" form="${editForm}" required maxlength="40">
    ${modeSelect(u.mode, editForm)}
    <span>${STATUS_LABELS[u.status]}</span></div>
  <div class="row">메일 ${u.email ? esc(u.email) : '없음'} · ${consentLabel(u.consent)}</div>
  <div class="row">${permissionBoxes(u.permissions, editForm)} <button form="${editForm}">권한 저장</button></div>
  <div class="row muted">접속 토큰 ${u.tokenHash ? '발급됨' : '아직 없음'} · 키움 키 ${u.keyPin ? '묶임' : '안 묶임'} · 최근 사용 ${esc(kst(u.lastUsedAt))}</div>
  ${emailForm}
  <div class="row">
    ${u.status === 'approved' || u.status === 'active' ? action('invite', '초대 링크 만들기') : ''}
    ${u.status === 'suspended' ? action('resume', '재개') : action('suspend', '정지')}
    ${u.keyPin ? `${action('unpin', '키 묶음 해제')} <span class="muted">키 다툼이면 잘못 가진 사용자를 삭제하거나, 정지한 뒤 키 묶음 해제하세요. 묶음 해제만 하면 그 사용자가 다음 요청에서 키를 다시 묶습니다.</span>` : ''}
    ${u.email ? action('consent-mail', '동의 메일') : ''}
    ${u.email && u.status === 'active' ? action('reissue-mail', '재발급 메일') : ''}
    ${action('delete', '삭제', '<label class="muted"><input type="checkbox" name="confirm" required> 삭제 확인</label> ')}
  </div>
</div>`;
}

const SIDE_LABELS: Record<OrderEntry['side'], string> = {
  buy: '매수', sell: '매도', cancel: '취소', modify: '정정', 'reserve-buy': '예약매수', 'reserve-sell': '예약매도', 'reserve-cancel': '예약취소',
};

/** 유형 칸: 매수·매도(예약 포함)는 주문 유형(과 가격), 취소·정정은 원주문 번호 (정정은 새 가격), 예약취소는 예약번호 */
function orderKind(o: OrderEntry): string {
  if (o.side === 'reserve-cancel') return `예약번호 ${esc(o.originalOrderNo ?? '')}${o.registeredDate ? ` (등록일 ${esc(o.registeredDate)})` : ''}`;
  if (o.side === 'cancel') return `원주문 ${esc(o.originalOrderNo ?? '')}`;
  if (o.side === 'modify') return `원주문 ${esc(o.originalOrderNo ?? '')} → ${esc(o.price)}`;
  const t = o.type ? ORDER_TYPES[o.type] : undefined;
  if (!t) return esc(o.type);
  return t.priced ? `${t.name} ${esc(o.price)}` : t.name;
}

function orderTable(orders: OrderEntry[]): string {
  if (orders.length === 0) return '<p class="muted">아직 주문이 없습니다.</p>';
  const outcome = { accepted: '접수', rejected: '거절', unknown: '<b class="warn">확인 필요</b>' } as const;
  const amend = (o: OrderEntry) => o.side === 'cancel' || o.side === 'modify';
  const rows = orders
    .map(
      (o) => `<tr><td>${esc(kst(o.at))}</td><td>${esc(o.userName)}</td><td>${esc(o.email ?? '-')}</td><td>${MODE_LABELS[o.mode]}</td>
<td>${SIDE_LABELS[o.side] ?? esc(o.side)}</td><td>${esc(o.code)}</td><td>${o.side === 'reserve-cancel' ? '-' : amend(o) && o.qty === 0 ? '잔량 전부' : esc(o.qty)}</td>
<td>${orderKind(o)}</td><td>${outcome[o.outcome]}</td>
<td>${esc(o.orderNo ?? '')}</td><td>${esc(o.message)}</td></tr>`,
    )
    .join('');
  return `<table><tr><th>시각(KST)</th><th>사용자</th><th>메일</th><th>모드</th><th>구분</th><th>종목</th><th>수량</th><th>유형</th><th>결과</th><th>주문번호</th><th>메시지</th></tr>${rows}</table>`;
}

/** top: 사용자 목록 위에 넣을 신청 받기·메일 현황·신청 목록 (admin-pages.ts 가 그리고 값을 이스케이프한 HTML) */
export function adminPage(adminEmail: string, users: User[], orders: OrderEntry[], top = ''): string {
  return layout(
    '키움 중계 서버 관리',
    `<h1>키움 중계 서버 관리</h1><p class="muted">${esc(adminEmail)} 로 로그인됨</p>
${top}
<h2>사용자</h2>
${users.map(userCard).join('') || '<p class="muted">등록된 사용자가 없습니다.</p>'}
<div class="card"><form method="post" action="/admin/users">
  <div class="row"><b>사용자 추가</b> <input type="text" name="name" placeholder="이름" required maxlength="40"> ${modeSelect('mock')}</div>
  <div class="row">${permissionBoxes(['info', 'balance'])} <button>추가</button></div>
</form></div>
<h2>주문 기록 (최근 100건)</h2>
${orderTable(orders)}`,
  );
}

/** 키움 REST API 키를 받는 단계 (키 입력 화면, 신청 확인 화면). last 는 마지막 단계 문구 */
export function kiwoomSteps(userMode: User['mode'], serverIp: string, last: string): string {
  const mode = MODE_LABELS[userMode];
  return `<ol class="steps">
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
</ol>`;
}

/**
 * 통합 키 화면: 키를 누르거나(Enter·Space) 하면 클립보드에 복사하고 "복사되었습니다" 를 알린다.
 * 키 값은 스크립트에 넣지 않고 화면의 글자를 읽는다. CSP 는 이 스크립트의 sha256 만 허용한다 (COPY_SCRIPT_SRC)
 */
const COPY_SCRIPT = "(function(){var k=document.getElementById('combined-key'),s=document.getElementById('copy-status');"
  + "function fail(){s.textContent='자동 복사가 되지 않았습니다. 값을 선택해 직접 복사하세요.'}"
  + "function copy(){if(!navigator.clipboard){fail();return}navigator.clipboard.writeText(k.textContent).then(function(){s.textContent='복사되었습니다. AI 에이전트의 보안 입력 화면에 붙여 넣으세요.'},fail)}"
  + "k.addEventListener('click',copy);k.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();copy()}})})();";

/** CSP script-src 에 넣을 값: 위 스크립트의 해시 */
export const COPY_SCRIPT_SRC = `'sha256-${createHash('sha256').update(COPY_SCRIPT).digest('base64')}'`;

export function inviteRevealPage(user: User, combinedKey: string, origin: string, serverIp: string): string {
  return layout(
    '키움 중계 서버 통합 키',
    `<main>
<h1>${esc(user.name)}님의 통합 키</h1>
<p class="lead">AI 에이전트(Muse, Grok Bot 등)의 보안 저장소에 넣을 값입니다. 값을 한 번 누르면 복사됩니다. "복사되었습니다" 가 보이지 않으면 값을 선택해 직접 복사하세요.</p>
<div class="key" id="combined-key" role="button" tabindex="0" aria-describedby="copy-status">${esc(combinedKey)}</div>
<p class="copied" id="copy-status" role="status"></p>
<p class="anatomy"><span class="t">접속 토큰</span>.<span class="a">키움 앱 키</span>.<span class="s">키움 시크릿 키</span></p>
<p class="caution">이 화면을 닫으면 다시 볼 수 없습니다. 에이전트에 넣을 때까지 이 탭을 열어 두세요.</p>
<p class="caution">키움 키가 들어 있는 값입니다. 채팅이나 메모에 붙여 넣지 마세요.</p>

<h2>AI 에이전트에 넣기</h2>
<ol class="steps">
<li><strong>통합 키를 에이전트에 열려 있는 통합 키 입력 화면에 그대로 붙여 넣습니다.</strong>
<p>채팅창이 아니라 보안 저장소 입력 화면입니다 (Muse 는 보안 저장소 입력 화면, Grok Bot 은 보안 비밀 카드). 입력 화면이 보이지 않으면 에이전트에게 이렇게 말하세요. 에이전트가 입력 화면을 띄웁니다.</p>
<blockquote>"${esc(origin)} 의 사용법을 읽고 ${CONNECTOR_NAME} 커넥터로 키움 연결을 도와줘."</blockquote>
<dl class="fields"><dt>항목 이름</dt><dd><code>${CONNECTOR_NAME}</code> (Muse 에서는 "Kiwoom Gw" 처럼 보일 수 있음. Grok Bot 은 <code>${CREDENTIAL_ENV}</code>)</dd>
<dt>주소</dt><dd><code>${esc(origin)}/api</code></dd>
<dt>값</dt><dd>위의 통합 키</dd></dl>
<p class="note">예전에 따로 넣어 둔 값이 있으면 지우고 하나만 남기세요.</p></li>
<li><strong>키움 포털에서 앱의 허용 IP 에 이 서버 IP 가 들어 있는지 확인합니다.</strong>
<p><code class="ip">${esc(serverIp)}</code></p>
<p class="note">없으면 키움이 요청을 거절합니다.</p></li>
<li><strong>에이전트가 연결을 확인합니다.</strong>
<p>에이전트가 이름과 계좌번호를 보여 주면 끝입니다. 쓰려던 계좌가 맞는지 확인하세요.</p></li>
</ol>

<h2>쓰는 동안</h2>
<ul class="rules">
<li>에이전트가 값을 채팅에 붙여 넣으라고 하면 넣지 말고 "보안 저장소로 받아 줘"라고 말하세요.</li>
<li>보안 입력 화면이 없는 에이전트에는 넣지 마세요. 쓸 수 있는 에이전트는 <a href="/" target="_blank" rel="noopener">사용법</a>의 "쓸 수 있는 AI 에이전트" 에 있습니다.</li>
<li>주문은 에이전트가 매번 확인을 받게 두세요. "항상 허용"으로 바꾸지 마세요.</li>
<li>키움에서 처음 성공한 앱 키가 이 통합 키에 묶입니다. 키를 바꾸려면 운영자에게 "키 묶음 해제"와 새 초대 링크를 요청하세요.</li>
</ul>
</main>
<script>${COPY_SCRIPT}</script>`,
    INVITE_CSS,
  );
}
