/**
 * 관리·초대 HTML (스크립트 없음, 서버에서 그린다)
 */

import type { OrderEntry } from './audit.ts';
import { PERMISSIONS, type Permission, type User } from './store.ts';

export const PERMISSION_LABELS: Record<Permission, string> = {
  info: '종목정보',
  balance: '잔고',
  buy: '매수',
  sell: '매도',
  condition: '조건검색',
};

const MODE_LABELS = { mock: '모의투자', real: '실전투자' } as const;

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function kst(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(Date.parse(iso) + 9 * 3600_000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#222}
h1{font-size:22px}h2{font-size:18px;margin-top:32px}
.card{border:1px solid #ddd;border-radius:8px;padding:12px 16px;margin:12px 0}
.muted{color:#777;font-size:13px}.warn{color:#b00020}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0}
form.inline{display:inline}
input[type=text]{padding:4px 6px}
button{padding:4px 10px;cursor:pointer}
table{border-collapse:collapse;width:100%;font-size:13px}
td,th{border-bottom:1px solid #eee;padding:4px 6px;text-align:left}
code,.token{font-family:ui-monospace,monospace;background:#f4f4f4;padding:2px 4px;border-radius:4px;word-break:break-all}
.token{display:block;padding:12px;font-size:15px;margin:8px 0}
</style></head><body>${body}</body></html>`;
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`);
}

function permissionBoxes(selected: readonly Permission[], formId?: string): string {
  const formAttr = formId ? ` form="${esc(formId)}"` : '';
  return PERMISSIONS.map(
    (p) => `<label><input type="checkbox" name="perm" value="${p}"${formAttr}${selected.includes(p) ? ' checked' : ''}> ${PERMISSION_LABELS[p]}</label>`,
  ).join(' ');
}

function modeSelect(mode: User['mode'], formId?: string): string {
  const formAttr = formId ? ` form="${esc(formId)}"` : '';
  return `<select name="mode"${formAttr}>${(['mock', 'real'] as const)
    .map((m) => `<option value="${m}"${m === mode ? ' selected' : ''}>${MODE_LABELS[m]}</option>`)
    .join('')}</select>`;
}

function userCard(u: User): string {
  const id = esc(u.id);
  const editForm = `edit-${id}`;
  const action = (path: string, label: string, extra = '') =>
    `<form class="inline" method="post" action="/admin/users/${id}/${path}">${extra}<button>${label}</button></form>`;
  return `<div class="card">
  <form id="${editForm}" method="post" action="/admin/users/${id}"></form>
  <div class="row"><input type="text" name="name" value="${esc(u.name)}" form="${editForm}" required maxlength="40">
    ${modeSelect(u.mode, editForm)}
    <span>${u.status === 'active' ? '사용 중' : '<b class="warn">정지</b>'}</span></div>
  <div class="row">${permissionBoxes(u.permissions, editForm)} <button form="${editForm}">권한 저장</button></div>
  <div class="row muted">접속 토큰 ${u.tokenHash ? '발급됨' : '아직 없음'} · 키움 키 ${u.keyPin ? '묶임' : '안 묶임'} · 최근 사용 ${esc(kst(u.lastUsedAt))}</div>
  <div class="row">
    ${action('invite', '초대 링크 만들기')}
    ${u.status === 'active' ? action('suspend', '정지') : action('resume', '재개')}
    ${u.keyPin ? action('unpin', '키 묶음 해제') : ''}
    ${action('delete', '삭제', '<label class="muted"><input type="checkbox" name="confirm" required> 삭제 확인</label> ')}
  </div>
</div>`;
}

function orderTable(orders: OrderEntry[]): string {
  if (orders.length === 0) return '<p class="muted">아직 주문이 없습니다.</p>';
  const outcome = { accepted: '접수', rejected: '거절', unknown: '<b class="warn">확인 필요</b>' } as const;
  const rows = orders
    .map(
      (o) => `<tr><td>${esc(kst(o.at))}</td><td>${esc(o.userName)}</td><td>${MODE_LABELS[o.mode]}</td>
<td>${o.side === 'buy' ? '매수' : '매도'}</td><td>${esc(o.code)}</td><td>${esc(o.qty)}</td>
<td>${o.type === 'market' ? '시장가' : `지정가 ${esc(o.price)}`}</td><td>${outcome[o.outcome]}</td>
<td>${esc(o.orderNo ?? '')}</td><td>${esc(o.message)}</td></tr>`,
    )
    .join('');
  return `<table><tr><th>시각(KST)</th><th>사용자</th><th>모드</th><th>구분</th><th>종목</th><th>수량</th><th>유형</th><th>결과</th><th>주문번호</th><th>메시지</th></tr>${rows}</table>`;
}

export function adminPage(adminEmail: string, users: User[], orders: OrderEntry[]): string {
  return layout(
    '키움 중계 서버 관리',
    `<h1>키움 중계 서버 관리</h1><p class="muted">${esc(adminEmail)} 로 로그인됨</p>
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

export function inviteCreatedPage(user: User, link: string): string {
  return layout(
    '초대 링크',
    `<h1>${esc(user.name)}님 초대 링크</h1>
<p class="token">${esc(link)}</p>
<p>이 링크를 ${esc(user.name)}님에게 보내 주세요. 24시간 안에 한 번만 열 수 있고, 열면 새 접속 토큰이 나오며 기존 토큰은 무효가 됩니다.</p>
<p class="muted">이 화면을 벗어나면 링크를 다시 볼 수 없습니다. 잃어버리면 새로 만드세요.</p>
<p><a href="/admin">관리 화면으로</a></p>`,
  );
}

export function invitePromptPage(user: User): string {
  return layout(
    '키움 중계 서버 초대',
    `<h1>${esc(user.name)}님, 키움 중계 서버 초대입니다</h1>
<p>아래 버튼을 누르면 접속 토큰이 <b>한 번만</b> 표시됩니다. 피클에 바로 넣을 수 있을 때 눌러 주세요.</p>
<form method="post"><button>접속 토큰 보기</button></form>`,
  );
}

export function inviteRevealPage(user: User, token: string, origin: string, serverIp: string): string {
  return layout(
    '키움 중계 서버 접속 토큰',
    `<h1>${esc(user.name)}님의 접속 토큰</h1>
<span class="token">${esc(token)}</span>
<p class="warn">이 화면을 닫으면 다시 볼 수 없습니다. 지금 피클에 넣어 두세요.</p>
<h2>설정 순서</h2>
<ol>
<li>키움 OpenAPI 포털에서 <b>${MODE_LABELS[user.mode]}</b> 앱 키를 발급받고, IP 등록에 <code>${esc(serverIp)}</code> 를 추가하세요.</li>
<li>피클 → 연결 추가에 아래를 넣으세요.
<ul>
<li>주소: <code>${esc(origin)}/api</code></li>
<li>피클 지시문: "키움 요청을 처리하기 전에 <code>${esc(origin)}</code> 의 사용법을 읽고 따르세요."</li>
<li>헤더 <code>Authorization</code>: <code>Bearer ${esc(token)}</code></li>
<li>헤더 <code>X-Kiwoom-App-Key</code>: 내 키움 앱 키</li>
<li>헤더 <code>X-Kiwoom-Secret-Key</code>: 내 키움 시크릿 키</li>
</ul></li>
<li>키움 앱 키와 시크릿은 피클에만 넣으세요. 이 페이지나 운영자에게 보내지 않습니다.</li>
<li>키움에서 처음 성공한 앱 키가 이 토큰에 묶입니다. 그 뒤 키를 바꾸면 운영자에게 "키 묶음 해제"를 요청하세요.</li>
</ol>`,
  );
}
