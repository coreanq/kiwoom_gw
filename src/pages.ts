/**
 * 관리·초대 HTML (서버에서 그린다). 스크립트는 통합 키 화면의 복사 스크립트 하나뿐이고, CSP 는 그 해시만 허용한다
 */

import { createHash } from 'node:crypto';
import { ORDER_OUTCOMES, ORDER_SIDES, type NameOf, type OrderEntry, type OrderFilter } from './audit.ts';
import { CONNECTOR_NAME, CREDENTIAL_ENV } from './guide.ts';
import { ORDER_TYPE_INFO } from './input.ts';
import type { Broker, Brokers } from './brokers/types.ts';
import { BROKER_IDS, BROKER_SHORT_NAMES, PERMISSIONS, type BrokerId, type Consent, type Mode, type Permission, type User, type UserStatus } from './store.ts';

export const PERMISSION_LABELS: Record<Permission, string> = {
  info: '종목정보',
  balance: '잔고',
  buy: '매수',
  sell: '매도',
  condition: '조건검색',
};

export const MODE_LABELS = { mock: '모의투자', real: '실전투자' } as const;

/** 모드 전부 (증권사를 모를 때: 이 서버에 없는 증권사의 사용자 카드) */
const ALL_MODES: readonly Mode[] = ['mock', 'real'];

/** 그 증권사 폼의 처음 모드: 모의투자가 있으면 모의투자 (예전 폼 그대로), 없으면 그 증권사의 첫 모드 */
export function defaultMode(broker: Pick<Broker<any>, 'modes'>): Mode {
  return broker.modes.includes('mock') ? 'mock' : broker.modes[0];
}

/** 관리 화면에서 증권사를 부르는 이름 (HTML): 이 서버에 있으면 그 이름, 없으면 짧은 이름과 "이 서버에 없음" */
export function brokerLabel(brokers: Brokers, id: BrokerId): string {
  const b = brokers[id];
  return b ? esc(b.name) : `<b class="warn">${esc(BROKER_SHORT_NAMES[id])} (이 서버에 없음)</b>`;
}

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

const ADMIN_CSS = `body{font-family:system-ui,sans-serif;max-width:1200px;margin:24px auto;padding:0 16px;color:#222}
h1{font-size:22px}h2{font-size:18px;margin-top:32px}
h3{font-size:16px;margin:24px 0 8px;padding:8px 12px;background:#eef2f8;border-left:4px solid #1c58c9;border-radius:0 6px 6px 0}
h3 .muted{font-weight:400;margin-left:8px}
.nav{font-size:14px;margin:8px 0 16px}
details{margin:6px 0}summary{cursor:pointer;font-size:14px;color:#1c58c9}
.scroll{overflow-x:auto}
.card{border:1px solid #ddd;border-radius:8px;padding:12px 16px;margin:12px 0}
.muted{color:#777;font-size:13px}.warn{color:#b00020}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0}
form.inline{display:inline}
input[type=text],input[type=email]{padding:4px 6px}
button{padding:4px 10px;cursor:pointer}
table{border-collapse:collapse;width:100%;font-size:13px}
td,th{border-bottom:1px solid #eee;padding:4px 6px;text-align:left}
.orders td,.orders th{white-space:nowrap}.orders td.wrap,.orders td.no,.orders td.kind,.orders td.msg,.orders td.stock{white-space:normal}
.list td{vertical-align:top;padding:8px 6px}.list th{white-space:nowrap;background:#f6f7f9}.list tr:hover td{background:#fafbfc}
.list td.perm label,.apps label,.list button{white-space:nowrap}.list .muted{font-size:12px}.list details{margin:6px 0 0}.list form{margin:2px 0}
.list input[type=text]{width:8em}.list input[type=email]{width:11em}
.list td.nw{white-space:nowrap}.signup{width:auto}.signup td,.signup th{padding-right:32px}
.users td.perm{min-width:15em;max-width:17em}.users td.mail,.apps td.who{overflow-wrap:anywhere;min-width:10em;max-width:14em}.apps td.reason{overflow-wrap:anywhere;min-width:10em}
.users td.access{min-width:9em}.users td.manage{min-width:14em}.users td.manage details[open]{min-width:20em}.users td.manage details>div{margin:6px 0}
td.no,td.kind{max-width:19ch;overflow-wrap:anywhere}td.no{min-width:19ch;font-family:ui-monospace,monospace}td.kind{min-width:8em}td.msg{min-width:12em}td.stock{min-width:6em;max-width:11em}
select{padding:3px 4px}.filter{margin:8px 0 12px;font-size:14px}
code,.token{font-family:ui-monospace,monospace;background:#f4f4f4;padding:2px 4px;border-radius:4px;word-break:break-all}
.token{display:block;padding:12px;font-size:15px;margin:8px 0}
.token[role=button]{cursor:pointer}.token[role=button]:focus-visible{outline:3px solid #1c58c9;outline-offset:2px}
.copied{min-height:1.5em;margin:0 0 8px;font-weight:700;color:#1c58c9}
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
.broker-tag{display:inline-block;font-size:14px;line-height:1.5;font-weight:700;color:var(--act);background:#e5edfb;border:1.5px solid var(--act);border-radius:999px;padding:3px 14px;margin:0 0 14px}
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

/** offered: 그 증권사가 쓰는 권한 (그 밖의 권한은 칸을 그리지 않는다) */
export function permissionBoxes(selected: readonly Permission[], formId?: string, offered: readonly Permission[] = PERMISSIONS): string {
  const formAttr = formId ? ` form="${esc(formId)}"` : '';
  return offered.map(
    (p) => `<label><input type="checkbox" name="perm" value="${p}"${formAttr}${selected.includes(p) ? ' checked' : ''}> ${PERMISSION_LABELS[p]}</label>`,
  ).join(' ');
}

/** offered: 그 증권사가 주는 모드 (그 밖의 모드는 고를 수 없다) */
export function modeSelect(mode: User['mode'], formId?: string, offered: readonly Mode[] = ALL_MODES): string {
  const formAttr = formId ? ` form="${esc(formId)}"` : '';
  return `<select name="mode"${formAttr}>${offered
    .map((m) => `<option value="${m}"${m === mode ? ' selected' : ''}>${MODE_LABELS[m]}</option>`)
    .join('')}</select>`;
}

const STATUS_LABELS: Record<UserStatus, string> = {
  approved: '승인됨 (키 입력 전)',
  active: '사용 중',
  suspended: '<b class="warn">정지</b>',
};

/**
 * 관리 화면의 동의 표시: 무엇에 동의했는지(체크 박스 항목), 어느 판, 언제. owner: 그 사용자·신청의 증권사.
 * 그 증권사 고지에 한 동의만 센다 (기록의 broker 가 없으면 키움 고지에 한 동의). 판은 그 증권사 고지의 지금 판과 비교한다
 */
export function consentLabel(consent: Consent | null, owner: BrokerId, brokers: Brokers): string {
  if (!consent || (consent.broker ?? 'kiwoom') !== owner) return '고지 동의 없음 (초대 링크나 동의 메일의 체크 박스에서 받습니다)';
  const notice = brokers[owner]?.notice;
  if (!notice) return `고지 동의 ${esc(consent.version)} 판, ${esc(kst(consent.at))} (증권사가 이 서버에 없어 판을 확인하지 못했습니다)`;
  const stale = consent.version === notice.version ? '' : ' · 옛 판이라 다시 동의가 필요합니다';
  const items = `체크 박스: 책임 고지 ${notice.items.length}개 항목, 개인정보 수집·이용과 국외 이전, 만 19세 이상`;
  return `고지 동의(${items}) ${esc(consent.version)} 판, ${esc(kst(consent.at))}${stale}`;
}

/**
 * 증권사 바꾸기: 이 서버의 다른 증권사마다 폼 하나 (그 증권사의 모드, 확인 체크). 바꾸면 통합 키·키 묶음·고지 동의를 지운다
 */
function switchForms(u: User, brokers: Brokers): string {
  const id = esc(u.id);
  // 모의투자가 없는 증권사로 바꾸면 모든 주문이 실제 주문이라고 확인 문구에 함께 적는다
  const realOnly = (b: Broker<any>) => b.modes.includes('mock') ? '' : ` <b class="warn">${esc(b.name)}에는 모의투자가 없어, 바꾸면 이 계정으로 내는 주문은 모두 실제 주문입니다.</b>`;
  // 옛 증권사에 남는 주문은 언제나 적는다
  const left = ` <b class="warn">${esc(ordersLeftLine(brokers[u.broker]?.name ?? BROKER_SHORT_NAMES[u.broker]))}</b>`;
  return Object.values(brokers)
    .filter((b): b is Broker<any> => !!b && b.id !== u.broker)
    .map((b) => `<form class="row" method="post" action="/admin/users/${id}/broker"><input type="hidden" name="broker" value="${esc(b.id)}"><b>증권사 바꾸기</b>
    ${modeSelect(b.modes.includes(u.mode) ? u.mode : defaultMode(b), undefined, b.modes)}
    <label class="muted"><input type="checkbox" name="confirm" required> 통합 키·키 묶음·고지 동의를 지우고 ${esc(b.name)}으로 바꿉니다 (주문 기록은 남습니다)${realOnly(b)}${left}</label> <button>${esc(b.name)}으로 바꾸기</button></form>`)
    .join('\n  ');
}

/**
 * 증권사를 바꿀 때 옛 증권사에 남는 주문 (확인 문구·결과 화면·메일). 주문과 예약 주문은 중계 서버가 아니라 증권사에 있다.
 * from: 옛 증권사 이름 (이 서버에 없으면 짧은 이름)
 */
export function ordersLeftLine(from: string): string {
  return `${from}에 이미 낸 주문과 예약 주문은 그대로 남아 있고, 이제 이 서버로는 취소할 수 없습니다. ${from} 앱에서 직접 확인하고 취소하세요.`;
}

/** 증권사를 바꾸며 모의투자에서 실전투자로 바뀌었을 때 (결과 화면·메일). to: 새 증권사 */
export function nowRealOrders(to: Pick<Broker<any>, 'name' | 'modes'>): string {
  const why = to.modes.includes('mock') ? '' : ` (${to.name}에는 모의투자가 없습니다)`;
  return `모의투자에서 실전투자로 바뀌었습니다. 이제부터 이 계정으로 내는 주문은 모두 실제 주문입니다${why}.`;
}

/**
 * 동의 칸에 쓰는 짧은 표시: 없음, 어느 판, 옛 판이면 다시 동의 필요 (온전한 문장은 consentLabel 이고 "더 보기" 안에 있다)
 */
function consentShort(consent: Consent | null, owner: BrokerId, brokers: Brokers): string {
  if (!consent || (consent.broker ?? 'kiwoom') !== owner) return '<b class="warn">없음</b>';
  const notice = brokers[owner]?.notice;
  if (!notice) return `${esc(consent.version)} 판 <span class="muted">(판 확인 못 함)</span>`;
  return `${esc(consent.version)} 판${consent.version === notice.version ? '' : ' <b class="warn">다시 동의 필요</b>'}`;
}

/** 사용자 표의 머리 줄 (userRow 의 칸과 같은 차례) */
const USER_HEADS = ['이름', '메일', '모드', '상태', '권한', '동의', '접속', '관리'];

/**
 * 사용자 표의 한 줄. 버튼은 상태에 맞는 것만: 초대 링크는 승인됨·사용 중, 재개는 정지된 사용자, 메일은 메일이 있는 사용자.
 * 메일 넣기는 메일 없는 사용자. 늘 쓰는 버튼(초대 링크, 정지·재개)은 관리 칸에 바로 두고, 나머지는 "더 보기" 로 접는다
 * (동의 문장, 동의·재발급 메일, 키 묶음 해제와 키 다툼을 푸는 방법, 삭제, 증권사 바꾸기).
 * 폼은 칸 하나 안에서 열고 닫는다: 이름·모드·권한은 이름 칸의 빈 폼(edit-…)에 form 속성으로 잇는다.
 * 모드·권한은 그 사용자의 증권사가 주는 것만 (증권사가 이 서버에 없으면 전부 보이지만 저장은 거절된다)
 */
function userRow(u: User, brokers: Brokers, orderCount: number): string {
  const broker = brokers[u.broker];
  const id = esc(u.id);
  const orders = `<a href="${esc(userOrdersPath(u.id))}">주문 기록 ${orderCount}건</a>`;
  // 증권사 바꾸기: 바꿀 수 있는 증권사마다 폼이 하나
  const switches = switchForms(u, brokers);
  const others = Object.values(brokers).filter((b): b is Broker<any> => !!b && b.id !== u.broker).map((b) => b.name).join(', ');
  const editForm = `edit-${id}`;
  const action = (path: string, label: string, extra = '') =>
    `<form class="inline" method="post" action="/admin/users/${id}/${path}">${extra}<button>${label}</button></form>`;
  const mail = u.email
    ? esc(u.email)
    : `<form method="post" action="/admin/users/${id}/email"><input type="email" name="email" placeholder="메일 주소" required maxlength="254"> <button>메일 넣기</button></form>`;
  const more = [
    `<div class="muted">${consentLabel(u.consent, u.broker, brokers)}</div>`,
    u.email ? action('consent-mail', '동의 메일') : '',
    u.email && u.status === 'active' ? action('reissue-mail', '재발급 메일') : '',
    u.keyPin ? `<div>${action('unpin', '키 묶음 해제')} <span class="muted">키 다툼이면 잘못 가진 사용자를 삭제하거나, 정지한 뒤 키 묶음 해제하세요. 묶음 해제만 하면 그 사용자가 다음 요청에서 키를 다시 묶습니다.</span></div>` : '',
    `<div>${action('delete', '삭제', '<label class="muted"><input type="checkbox" name="confirm" required> 삭제 확인</label> ')}</div>`,
    switches ? `<div><span class="muted">증권사 바꾸기 (${esc(others)})</span>\n  ${switches}</div>` : '',
  ].filter(Boolean).join('\n    ');
  return `<tr id="user-${id}">
  <td><form id="${editForm}" method="post" action="/admin/users/${id}"></form><input type="text" name="name" value="${esc(u.name)}" form="${editForm}" required maxlength="40"></td>
  <td class="mail">${mail}</td>
  <td>${modeSelect(u.mode, editForm, broker?.modes)}</td>
  <td class="nw">${STATUS_LABELS[u.status]}</td>
  <td class="perm">${permissionBoxes(u.permissions, editForm, broker?.permissions)} <button form="${editForm}">권한 저장</button></td>
  <td class="nw">${consentShort(u.consent, u.broker, brokers)}</td>
  <td class="muted access">접속 토큰 ${u.tokenHash ? '발급됨' : '아직 없음'} · ${esc(broker?.shortName ?? BROKER_SHORT_NAMES[u.broker])} 키 ${u.keyPin ? '묶임' : '안 묶임'}<br>최근 사용 ${esc(kst(u.lastUsedAt))}<br>${orders}</td>
  <td class="manage">${u.status === 'approved' || u.status === 'active' ? `${action('invite', '초대 링크 만들기')} ` : ''}${u.status === 'suspended' ? action('resume', '재개') : action('suspend', '정지')}
    <details><summary>더 보기</summary>
    ${more}
    </details></td>
</tr>`;
}

/** 그 증권사 구역의 사용자 표 */
function usersTable(users: User[], brokers: Brokers, orderCounts: ReadonlyMap<string, number>): string {
  return `<div class="scroll"><table class="list users"><tr>${USER_HEADS.map((h) => `<th>${h}</th>`).join('')}</tr>
${users.map((u) => userRow(u, brokers, orderCounts.get(u.id) ?? 0)).join('\n')}
</table></div>`;
}

/** 사용자 추가: 이 서버의 증권사마다 폼 하나 (그 증권사의 모드·권한, 숨은 증권사 칸) */
function createForm(b: Broker<any>): string {
  return `<div class="card"><form method="post" action="/admin/users">
  <input type="hidden" name="broker" value="${esc(b.id)}">
  <div class="row"><b>사용자 추가 (${esc(b.name)})</b> <input type="text" name="name" placeholder="이름" required maxlength="40"> ${modeSelect(defaultMode(b), undefined, b.modes)}</div>
  <div class="row">${permissionBoxes(b.permissions.filter((p) => p === 'info' || p === 'balance'), undefined, b.permissions)} <button>추가</button></div>
</form></div>`;
}

const SIDE_LABELS: Record<OrderEntry['side'], string> = {
  buy: '매수', sell: '매도', cancel: '취소', modify: '정정', 'reserve-buy': '예약매수', 'reserve-sell': '예약매도', 'reserve-cancel': '예약취소',
};

/** 유형 칸: 매수·매도(예약 포함)는 주문 유형(과 가격), 취소·정정은 원주문 번호 (정정은 새 가격), 예약취소는 예약번호 */
function orderKind(o: OrderEntry): string {
  if (o.side === 'reserve-cancel') return `예약번호 ${esc(o.originalOrderNo ?? '')}${o.registeredDate ? ` (등록일 ${esc(o.registeredDate)})` : ''}`;
  if (o.side === 'cancel') return `원주문 ${esc(o.originalOrderNo ?? '')}`;
  if (o.side === 'modify') return `원주문 ${esc(o.originalOrderNo ?? '')} → ${esc(o.price)}`;
  // 주문 유형 이름은 공개 API 의 것 (증권사마다 같다)
  const t = o.type && Object.hasOwn(ORDER_TYPE_INFO, o.type) ? ORDER_TYPE_INFO[o.type] : undefined;
  if (!t) return esc(o.type);
  return t.priced ? `${t.name} ${esc(o.price)}` : t.name;
}

/** 증권사 칸: 그 줄의 증권사 짧은 이름 (broker 가 없는 옛 줄은 키움. 이 서버에 없는 증권사도 짧은 이름) */
function orderBroker(o: OrderEntry, brokers: Brokers): string {
  const id = o.broker ?? 'kiwoom';
  return esc(brokers[id]?.shortName ?? BROKER_SHORT_NAMES[id]);
}

/** 사용자 한 명의 주문 기록 화면 주소 */
function userOrdersPath(userId: string): string {
  return `/admin/users/${encodeURIComponent(userId)}/orders`;
}

const OUTCOME_LABELS = { accepted: '접수', rejected: '거절', unknown: '<b class="warn">확인 필요</b>' } as const;
/** 조건 고르는 목록에 쓰는 이름 (태그 없이) */
const OUTCOME_NAMES: Record<OrderEntry['outcome'], string> = { accepted: '접수', rejected: '거절', unknown: '확인 필요' };

/** who: 사용자·메일 칸을 넣는다 (모든 사용자의 기록. 사용자 이름은 그 사용자의 주문 기록 화면으로 간다). 한 사용자의 화면에서는 뺀다 */
/** 종목 칸: 코드, 그 아래에 종목명 (기록 줄에 적힌 이름, 없으면 서버가 지금 아는 이름, 그것도 없으면 코드만) */
function stockCell(o: OrderEntry, nameOf: NameOf): string {
  const name = o.name ?? nameOf(o.code);
  return `<td class="stock">${esc(o.code)}${name ? `<br><span class="muted">${esc(name)}</span>` : ''}</td>`;
}

function orderTable(orders: OrderEntry[], brokers: Brokers, who = true, empty = '아직 주문이 없습니다.', nameOf: NameOf = () => undefined): string {
  if (orders.length === 0) return `<p class="muted">${empty}</p>`;
  const outcome = OUTCOME_LABELS;
  const amend = (o: OrderEntry) => o.side === 'cancel' || o.side === 'modify';
  const user = (o: OrderEntry) => (who ? `<td><a href="${esc(userOrdersPath(o.userId))}">${esc(o.userName)}</a></td><td>${esc(o.email ?? '-')}</td>` : '');
  const rows = orders
    .map(
      (o) => `<tr><td class="wrap">${esc(kst(o.at))}</td><td>${orderBroker(o, brokers)}</td>${user(o)}<td>${MODE_LABELS[o.mode]}</td>
<td>${SIDE_LABELS[o.side] ?? esc(o.side)}</td>${stockCell(o, nameOf)}<td>${o.side === 'reserve-cancel' ? '-' : amend(o) && o.qty === 0 ? '잔량 전부' : esc(o.qty)}</td>
<td class="kind">${orderKind(o)}</td><td>${outcome[o.outcome]}</td>
<td class="no">${esc(o.orderNo ?? '')}</td><td class="msg">${esc(o.message)}</td></tr>`,
    )
    .join('');
  return `<div class="scroll"><table class="orders"><tr><th>시각(KST)</th><th>증권사</th>${who ? '<th>사용자</th><th>메일</th>' : ''}<th>모드</th><th>구분</th><th>종목</th><th>수량</th><th>유형</th><th>결과</th><th>주문번호</th><th>메시지</th></tr>${rows}</table></div>`;
}

/** 관리 화면의 주문 기록에 건 조건과 그 결과. total: 조건에 맞는 전체 건수. users: 고를 수 있는 사용자 (기록에 나오는 사람) */
export interface OrderLogView {
  filter: OrderFilter;
  total: number;
  users: readonly { id: string; name: string }[];
  /** 기록 줄에 종목명이 없을 때 쓸 이름 */
  nameOf?: NameOf;
}

/** 주문 기록을 골라 보는 양식. 스크립트 없이 GET 으로 관리 화면을 다시 연다 (조건은 주소에 남는다) */
function orderFilterForm(view: OrderLogView): string {
  const f = view.filter;
  const select = (name: string, label: string, chosen: string | undefined, options: readonly (readonly [string, string])[]) =>
    `<label>${label} <select name="${name}"><option value="">전체</option>${options
      .map(([v, text]) => `<option value="${esc(v)}"${v === chosen ? ' selected' : ''}>${esc(text)}</option>`)
      .join('')}</select></label>`;
  return `<form method="get" action="/admin#orders" class="row filter">
${select('broker', '증권사', f.broker, BROKER_IDS.map((id) => [id, BROKER_SHORT_NAMES[id]] as const))}
${select('user', '사용자', f.userId, view.users.map((u) => [u.id, u.name] as const))}
${select('side', '구분', f.side, ORDER_SIDES.map((s) => [s, SIDE_LABELS[s]] as const))}
${select('outcome', '결과', f.outcome, ORDER_OUTCOMES.map((o) => [o, OUTCOME_NAMES[o]] as const))}
<label>종목 <input type="text" name="code" value="${esc(f.code ?? f.stockName ?? '')}" size="12" maxlength="40" placeholder="005930 또는 이름"></label>
<button>보기</button>
</form>`;
}

/**
 * 관리 화면의 사용자 구역: 증권사마다 하나 (그 증권사의 사용자 표, 끝에 그 증권사의 사용자 추가).
 * 이 서버에 없는 증권사는 그 증권사의 사용자가 있을 때만 구역이 나오고, 사용자 추가는 없다
 */
function brokerSections(users: User[], brokers: Brokers, orderCounts: ReadonlyMap<string, number>): { nav: string[]; html: string } {
  const nav: string[] = [];
  const sections: string[] = [];
  for (const id of BROKER_IDS) {
    const b = brokers[id];
    const mine = users.filter((u) => u.broker === id);
    if (!b && mine.length === 0) continue;
    const count = `사용자 ${mine.length}명`;
    const suspended = mine.filter((u) => u.status === 'suspended').length;
    nav.push(`<a href="#broker-${id}">${esc(b?.name ?? BROKER_SHORT_NAMES[id])} ${count}</a>`);
    sections.push(`<section id="broker-${id}">
<h3>${brokerLabel(brokers, id)}<span class="muted">${count}${suspended ? ` (정지 ${suspended}명)` : ''}</span></h3>
${mine.length > 0 ? usersTable(mine, brokers, orderCounts) : '<p class="muted">이 증권사의 사용자가 없습니다.</p>'}
${b ? createForm(b) : ''}
</section>`);
  }
  return { nav, html: sections.join('\n') };
}

/**
 * 증권사를 모르는 화면(관리, 링크 다시 받기, 개인정보 안내)에서 서버를 부르는 이름.
 * 증권사가 둘 이상 등록되어 있으면 "중계 서버", 키움 하나뿐이면 예전 그대로 "키움 중계 서버".
 * 사용자의 증권사를 아는 화면과 메일은 그 증권사 이름을 쓴다 (link-mail.ts). 보내는 이 이름(SENDER_NAME)은 그대로.
 */
export function serverName(brokers: Brokers): string {
  return Object.values(brokers).filter((b) => b !== undefined).length > 1 ? '중계 서버' : '키움 중계 서버';
}

/** 사용자의 증권사를 아는 화면(신청서, 키 입력, 계좌 고르기, 고지 확인, 신청 접수, 통합 키)의 이름표 */
export interface BrokerMark {
  /** 제목에 쓰는 서버 이름 */
  server: string;
  /** 어느 증권사의 화면인지 알리는 표시 (HTML). 증권사가 하나뿐인 서버에서는 '' */
  tag: string;
}

/**
 * 증권사가 둘 이상인 서버: 서버 이름은 "중계 서버" 이고, 화면 맨 위에 그 화면의 증권사를 따로 보여 준다 (증권사가 늘어도 같은 모양).
 * 증권사가 하나뿐인 서버: 예전 그대로 그 증권사 이름을 붙인 서버 이름이고 표시는 없다
 */
export function brokerMark(broker: Pick<Broker<any>, 'name' | 'shortName'>, brokers: Brokers): BrokerMark {
  if (Object.values(brokers).filter((b) => b !== undefined).length < 2) return { server: `${broker.shortName} 중계 서버`, tag: '' };
  return { server: '중계 서버', tag: `<p class="broker-tag">증권사: ${esc(broker.name)}</p>` };
}

/**
 * top: 사용자 목록 위에 넣을 신청 받기·메일 현황·신청 목록 (admin-pages.ts 가 그리고 값을 이스케이프한 HTML).
 * brokers: 이 서버의 증권사 (사용자 구역·사용자 추가·주문 기록의 증권사). orderCounts: 사용자 번호마다 주문 기록 건수.
 * 사용자는 증권사별 구역으로 나누고, 주문 기록은 모든 사용자의 최근 것 (사용자별 기록은 userOrdersPage)
 */
export function adminPage(
  adminEmail: string, users: User[], orders: OrderEntry[], top = '', brokers: Brokers = {}, orderCounts: ReadonlyMap<string, number> = new Map(),
  view: OrderLogView = { filter: {}, total: orders.length, users: [] },
): string {
  const name = serverName(brokers);
  const filtered = Object.keys(view.filter).length > 0;
  const clear = '<a href="/admin#orders">조건 지우기</a>';
  const found = !filtered
    ? ''
    : orders.length === 0
      ? `<p>조건에 맞는 주문이 없습니다. ${clear}</p>`
      : `<p>조건에 맞는 주문 ${view.total}건${view.total > orders.length ? ` 중 최근 ${orders.length}건` : ''} · ${clear}</p>`;
  const { nav, html } = brokerSections(users, brokers, orderCounts);
  return layout(
    `${name} 관리`,
    `<h1>${name} 관리</h1><p class="muted">${esc(adminEmail)} 로 로그인됨</p>
<p class="nav">바로 가기: ${[...nav, '<a href="#orders">주문 기록</a>'].join(' · ')}</p>
${top}
<h2>사용자 (전체 ${users.length}명)</h2>
${html || '<p class="muted">등록된 사용자가 없습니다.</p>'}
<h2 id="orders">주문 기록 (모든 사용자, 최근 100건)</h2>
<p class="muted">조건을 골라 "보기" 를 누르면 맞는 주문만 봅니다. 사용자 이름을 누르면 그 사용자의 주문 기록만 봅니다.</p>
${orderFilterForm(view)}
${found}
${filtered && orders.length === 0 ? '' : orderTable(orders, brokers, true, undefined, view.nameOf)}`,
  );
}

/**
 * 사용자 한 명의 주문 기록. user: 지금 있는 사용자 (삭제된 사용자면 null 이고, 이름은 가장 최근 기록의 것).
 * orders: 최신순으로 보여 줄 것. total: 그 사용자의 전체 건수
 */
export function userOrdersPage(user: User | null, orders: OrderEntry[], total: number, brokers: Brokers, nameOf?: NameOf): string {
  const name = user?.name ?? orders[0]?.userName ?? '';
  const who = user
    ? `메일 ${user.email ? esc(user.email) : '없음'} · ${brokerLabel(brokers, user.broker)} · ${MODE_LABELS[user.mode]} · ${STATUS_LABELS[user.status]}`
    : '<b class="warn">삭제된 사용자입니다.</b> 기록만 남아 있습니다.';
  const n = (o: OrderEntry['outcome']) => orders.filter((x) => x.outcome === o).length;
  const shown = total > orders.length ? `전체 ${total}건 중 최근 ${orders.length}건` : `전체 ${total}건`;
  return layout(
    `주문 기록: ${name}`,
    `<h1>주문 기록: ${esc(name)}</h1>
<p class="nav"><a href="/admin">관리 화면으로 돌아가기</a></p>
<p>${who}</p>
<p>${shown} · 접수 ${n('accepted')}건 · 거절 ${n('rejected')}건 · ${n('unknown') ? `<b class="warn">확인 필요 ${n('unknown')}건</b>` : '확인 필요 0건'}</p>
${orderTable(orders, brokers, false, undefined, nameOf)}`,
  );
}

/**
 * 통합 키 화면과 관리 화면의 초대 링크 화면: 값을 누르거나(Enter·Space) 하면 클립보드에 복사하고 "복사되었습니다" 를 알린다.
 * 복사할 곳은 data-copied 가 붙은 요소 하나이고, 그 속성 값이 "복사되었습니다." 뒤에 붙는 안내다.
 * 값은 스크립트에 넣지 않고 화면의 글자를 읽는다. CSP 는 이 스크립트의 sha256 만 허용한다 (COPY_SCRIPT_SRC)
 */
export const COPY_SCRIPT = "(function(){var k=document.querySelector('[data-copied]'),s=document.getElementById('copy-status');"
  + "function fail(){s.textContent='자동 복사가 되지 않았습니다. 값을 선택해 직접 복사하세요.'}"
  + "function copy(){if(!navigator.clipboard){fail();return}navigator.clipboard.writeText(k.textContent).then(function(){s.textContent='복사되었습니다. '+k.getAttribute('data-copied')},fail)}"
  + "k.addEventListener('click',copy);k.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();copy()}})})();";

/** CSP script-src 에 넣을 값: 위 스크립트의 해시 */
export const COPY_SCRIPT_SRC = `'sha256-${createHash('sha256').update(COPY_SCRIPT).digest('base64')}'`;

/** 통합 키 화면에 쓰는 증권사의 것: 짧은 이름과 화면 조각 */
export type RevealBroker = Pick<Broker<any>, 'shortName'> & { keyEntry: Pick<Broker<any>['keyEntry'], 'texts'> };

/** account: 통합 키 끝에 고른 계좌가 붙었는가 */
export function inviteRevealPage(user: User, broker: RevealBroker, combinedKey: string, origin: string, serverIp: string, mark: BrokerMark, account = false): string {
  const texts = broker.keyEntry.texts;
  return layout(
    `${mark.server} 통합 키`,
    `<main>
${mark.tag}<h1>${esc(user.name)}님의 통합 키</h1>
<p class="lead">AI 에이전트(Muse, Grok Bot 등)의 보안 저장소에 넣을 값입니다. 값을 한 번 누르면 복사됩니다. "복사되었습니다" 가 보이지 않으면 값을 선택해 직접 복사하세요.</p>
<div class="key" id="combined-key" role="button" tabindex="0" aria-describedby="copy-status" data-copied="AI 에이전트의 보안 입력 화면에 붙여 넣으세요.">${esc(combinedKey)}</div>
<p class="copied" id="copy-status" role="status"></p>
${texts.keyLayout(account)}
<p class="caution">이 화면을 닫으면 다시 볼 수 없습니다. 에이전트에 넣을 때까지 이 탭을 열어 두세요.</p>
<p class="caution">${esc(broker.shortName)} 키가 들어 있는 값입니다. 채팅이나 메모에 붙여 넣지 마세요.</p>

<h2>AI 에이전트에 넣기</h2>
<ol class="steps">
<li><strong>통합 키를 에이전트에 열려 있는 통합 키 입력 화면에 그대로 붙여 넣습니다.</strong>
<p>채팅창이 아니라 보안 저장소 입력 화면입니다 (Muse 는 보안 저장소 입력 화면, Grok Bot 은 보안 비밀 카드). 입력 화면이 보이지 않으면 에이전트에게 이렇게 말하세요. 에이전트가 입력 화면을 띄웁니다.</p>
<blockquote>"${esc(origin)} 의 사용법을 읽고 ${CONNECTOR_NAME} 커넥터로 ${esc(broker.shortName)} 연결을 도와줘."</blockquote>
<dl class="fields"><dt>항목 이름</dt><dd><code>${CONNECTOR_NAME}</code> (Muse 에서는 "Stock Openapi Gw" 처럼 보일 수 있음. Grok Bot 은 <code>${CREDENTIAL_ENV}</code>)</dd>
<dt>주소</dt><dd><code>${esc(origin)}/api</code></dd>
<dt>값</dt><dd>위의 통합 키</dd></dl>
<p class="note">예전에 따로 넣어 둔 값이 있으면 지우고 하나만 남기세요.</p></li>
${texts.ipStep(serverIp)}
<li><strong>에이전트가 연결을 확인합니다.</strong>
<p>에이전트가 이름과 계좌번호를 보여 주면 끝입니다. 쓰려던 계좌가 맞는지 확인하세요.</p></li>
</ol>

<h2>쓰는 동안</h2>
<ul class="rules">
<li>에이전트가 값을 채팅에 붙여 넣으라고 하면 넣지 말고 "보안 저장소로 받아 줘"라고 말하세요.</li>
<li>보안 입력 화면이 없는 에이전트에는 넣지 마세요. 쓸 수 있는 에이전트는 <a href="/" target="_blank" rel="noopener">사용법</a>의 "쓸 수 있는 AI 에이전트" 에 있습니다.</li>
<li>주문은 에이전트가 매번 확인을 받게 두세요. "항상 허용"으로 바꾸지 마세요.</li>
${texts.rules()}
</ul>
</main>
<script>${COPY_SCRIPT}</script>`,
    INVITE_CSS,
  );
}
