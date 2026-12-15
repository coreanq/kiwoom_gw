/**
 * 관리 화면 HTML 중 공개 신청에 딸린 부분: 신청 받기·메일 발송 현황, 신청 목록, 운영자 작업의 결과 화면,
 * 화면에 한 번만 보여 주는 초대 링크. 신청자·사용자가 쓴 값은 모두 esc() 를 거친다.
 * 표(<tr>)는 쓰지 않는다 (관리 화면의 표는 주문 기록 하나뿐).
 */

import type { Broker, Brokers } from './brokers/types.ts';
import type { DeliverOutcome } from './link-mail.ts';
import type { MailKind, MailStats } from './mailer.ts';
import { brokerLabel, consentLabel, COPY_SCRIPT, esc, kst, layout, MODE_LABELS, modeSelect, PERMISSION_LABELS, permissionBoxes } from './pages.ts';
import type { Application, Permission, User } from './store.ts';

/** 운영자 메일 결과. nomailer: 메일 발송 설정이 없어 보내지 않음 */
export type AdminMailOutcome = DeliverOutcome | 'nomailer';

export const MAIL_OUTCOME_LABELS: Record<AdminMailOutcome, string> = {
  sent: '보냈습니다',
  budget: '오늘 한도 초과',
  throttled: '같은 주소에 너무 자주 보냄',
  reserve: '운영자 발송 예비분을 지키려고 보내지 않음',
  failed: '발송 실패',
  unsaved: '보냈지만 그 사이 사용자 정보가 바뀌어 링크를 저장하지 않았습니다 (메일의 링크는 쓸 수 없습니다)',
  nomailer: '메일 발송 설정 없음',
};

function outcomeHtml(o: AdminMailOutcome): string {
  return o === 'sent' ? esc(MAIL_OUTCOME_LABELS[o]) : `<b class="warn">${esc(MAIL_OUTCOME_LABELS[o])}</b>`;
}

function who(x: { name: string; email: string | null }): string {
  return `${esc(x.name)} (${x.email ? esc(x.email) : '메일 없음'})`;
}

function permissionList(perms: readonly Permission[]): string {
  return perms.map((p) => PERMISSION_LABELS[p]).join(', ') || '기능 없음';
}

// ── 관리 화면 위쪽: 신청 받기, 메일 발송, 신청 목록 ────────

export interface SignupView {
  /** 운영자 스위치 (meta.applyOpen) */
  switchOn: boolean;
  /** 신청을 열지 못하게 하는 빠진 조건의 이름. 비어 있으면 신청을 받는 중 */
  blockers: string[];
  /** 토스증권 공개 신청: 스위치(meta.tossApplyOpen), 받지 않는 이유 (비어 있으면 받는 중), 토스가 이 서버에 있는가 */
  toss: { switchOn: boolean; reasons: string[]; connected: boolean };
  /** 메일 발송 현황. null 이면 메일 발송 설정이 없다 */
  mail: MailStats | null;
}

const MAIL_KIND_LABELS: Record<MailKind, string> = { confirm: '신청 확인', recover: '재발급·중단 요청', admin: '운영자 발송' };

export function signupSection(v: SignupView): string {
  const open = v.blockers.length === 0;
  return `<h2>신청 받기</h2>
<div class="scroll"><table class="list signup"><tr><th>증권사</th><th>신청</th><th>스위치</th><th>바꾸기</th></tr>
<tr><td>키움증권</td><td><b>${open ? '받는 중' : '받지 않음'}</b>${open ? '' : ` <span class="warn">빠진 것: ${v.blockers.map(esc).join(', ')}</span>`}</td><td>${v.switchOn ? '켜짐' : '꺼짐'}</td><td><form class="inline" method="post" action="/admin/apply/open"><input type="hidden" name="open" value="${v.switchOn ? 'off' : 'on'}"><button>${v.switchOn ? '신청 받기 끄기' : '신청 받기 켜기'}</button></form></td></tr>
${tossRow(v.toss)}
</table></div>
<p class="muted">키움증권 신청을 끄면 공개 신청서가 닫혀 토스증권 신청도 받지 않습니다. 토스증권 신청을 받는 중이면 공개 신청서에서 키움증권과 토스증권 중 하나를 고릅니다. 토스증권 신청을 끄면 키움증권만 받고, 이미 들어온 토스증권 신청은 그대로 승인할 수 있습니다.</p>
<h2>메일 발송</h2>
${v.mail ? mailCard(v.mail) : '<p class="muted">메일 발송 설정 없음</p>'}`;
}

/** 토스증권 공개 신청 줄: 받는지, 받지 않는 이유, 스위치. 켜고 끄는 것은 운영자 스위치뿐이고 기본은 꺼짐 */
function tossRow(t: SignupView['toss']): string {
  const open = t.reasons.length === 0;
  // 토스가 이 서버에 없으면 켜기 버튼은 없다 (켜지지 않는다). 켜져 있으면 끄기 버튼은 언제나
  const button = t.switchOn || t.connected
    ? `<form class="inline" method="post" action="/admin/apply/toss"><input type="hidden" name="open" value="${t.switchOn ? 'off' : 'on'}"><button>${t.switchOn ? '토스 신청 받기 끄기' : '토스 신청 받기 켜기'}</button></form>`
    : '';
  return `<tr><td>토스증권</td><td><b>${open ? '받는 중' : '받지 않음'}</b>${open ? '' : ` <span class="muted">(${t.reasons.map(esc).join(', ')})</span>`}</td><td>${t.switchOn ? '켜짐' : '꺼짐'}</td><td>${button}</td></tr>`;
}

/** 종류별 오늘 보낸 수와 남은 양. 신청 확인·재발급은 월 한도와 429 차단에도 걸리고, 운영자 발송은 하루 한도만 본다 */
function mailCard(m: MailStats): string {
  const monthLeft = Math.max(0, m.budget.monthly - m.monthTotal);
  const left = (kind: MailKind) => {
    const today = Math.max(0, m.budget[kind] - m.sent[kind]);
    if (kind === 'admin') return today;
    return m.blockedUntil ? 0 : Math.min(today, monthLeft);
  };
  const rows = (['confirm', 'recover', 'admin'] as const)
    .map((k) => `  <div class="row">${MAIL_KIND_LABELS[k]}: 오늘 ${m.sent[k]} / ${m.budget[k]}통, 남음 ${left(k)}통</div>`)
    .join('\n');
  const blocked = m.blockedUntil
    ? `  <div class="row warn">Cloudflare 가 발송을 거절해(429) ${esc(kst(m.blockedUntil))} 까지 신청 확인·재발급 메일을 멈췄습니다. 운영자 발송은 나갑니다.</div>\n`
    : '';
  return `<div class="card">
  <div class="row muted">한국 시간 ${esc(m.day)} 기준</div>
${rows}
  <div class="row">이번 달 (${esc(m.month)}): ${m.monthTotal} / ${m.budget.monthly}통, 남음 ${monthLeft}통 <span class="muted">월 한도를 넘으면 운영자 발송만 나갑니다.</span></div>
${blocked}</div>`;
}

/** 승인 폼: 신청한 증권사의 모드·권한만 (신청한 값으로 채워 둠). 그 증권사가 이 서버에 없으면 승인하지 못한다는 안내 */
function approveForm(a: Application, broker: Broker<any> | undefined): string {
  if (!broker) return '<div class="warn">이 서버에 연결되지 않은 증권사의 신청이라 승인할 수 없습니다. 거절하거나, 그 증권사를 서버에 연결한 뒤 승인하세요.</div>';
  const mode = broker.modes.includes(a.mode) ? a.mode : broker.modes[0];
  return `<form method="post" action="/admin/applications/${esc(a.id)}/approve">${modeSelect(mode, undefined, broker.modes)} ${permissionBoxes(a.permissions, undefined, broker.permissions)} <button>승인</button></form>`;
}

/** 신청 표의 머리 줄 (applicationRow 의 칸과 같은 차례) */
const APPLICATION_HEADS = ['신청자', '상태', '증권사', '희망', '동의·시각', '사유', '처리'];

/**
 * 신청 표의 한 줄. 확인 대기: 처리 칸에서 모드·권한(신청한 값으로 채워 둠)을 정해 승인, 또는 거절.
 * 메일 확인 전: 보기만 한다 (주소 소유가 확인되지 않았다. 24시간 뒤 저절로 지워진다)
 */
function applicationRow(a: Application, brokers: Brokers): string {
  const id = esc(a.id);
  const waiting = a.state === 'pending';
  const act = waiting
    ? `${approveForm(a, brokers[a.broker])}
    <form class="inline" method="post" action="/admin/applications/${id}/reject"><button>거절</button></form> <span class="muted">거절하면 신청 내용을 지우고 거절 메일을 보냅니다.</span>`
    : '';
  return `<tr class="app" id="app-${id}">
  <td class="who"><b>${esc(a.name)}</b><br>${esc(a.email)}</td>
  <td>${waiting ? '확인 대기' : '메일 확인 전 <span class="muted">(24시간 안에 확인하지 않으면 지워집니다)</span>'}</td>
  <td class="nw">${brokerLabel(brokers, a.broker)}</td>
  <td class="nw">희망 ${MODE_LABELS[a.mode]}<br>${permissionList(a.permissions)}</td>
  <td class="muted">${consentLabel(a.consent, a.broker, brokers)}<br>신청 ${esc(kst(a.createdAt))}${a.confirmedAt ? `<br>메일 확인 ${esc(kst(a.confirmedAt))}` : ''}</td>
  <td class="reason">${esc(a.reason)}</td>
  <td>${act}</td>
</tr>`;
}

/** 확인 대기 신청을 먼저, 그다음 메일 확인 전 신청. brokers: 이 서버의 증권사 (신청한 증권사의 모드·권한·고지) */
export function applicationsSection(applications: Application[], cap: number, brokers: Brokers): string {
  const pending = applications.filter((a) => a.state === 'pending');
  const unconfirmed = applications.filter((a) => a.state === 'unconfirmed');
  const rows = [...pending, ...unconfirmed].map((a) => applicationRow(a, brokers)).join('\n');
  const table = rows
    ? `<div class="scroll"><table class="list apps"><tr>${APPLICATION_HEADS.map((h) => `<th>${h}</th>`).join('')}</tr>
${rows}
</table></div>`
    : '<p class="muted">신청이 없습니다.</p>';
  const rejectAll = pending.length > 0
    ? `<div class="card"><form method="post" action="/admin/applications/reject-all"><div class="row"><b>대기 전부 거절</b>
  <label class="muted"><input type="checkbox" name="confirm" required> 확인 대기 ${pending.length}건을 모두 거절하고 지웁니다</label> <button>대기 전부 거절</button></div></form></div>`
    : '';
  return `<h2>신청 (확인 대기 ${pending.length}건 / 한도 ${cap}건)</h2>
${table}
${rejectAll}`;
}

// ── 결과 화면 ─────────────────────────────────────────

function resultPage(title: string, body: string): string {
  return layout(title, `<h1>${esc(title)}</h1>\n${body}\n<p><a href="/admin">관리 화면으로</a></p>`);
}

export function refusedPage(message: string): string {
  return resultPage('처리하지 않았습니다', `<p>${esc(message)}</p>`);
}

/** 승인 결과. 초대 메일이 쓸 수 있게 나가지 않았으면 화면에 초대 링크를 만드는 버튼 */
export function approvedPage(user: User, outcome: AdminMailOutcome): string {
  const offer = outcome === 'sent'
    ? ''
    : `<p class="warn">${outcome === 'unsaved' ? '' : '초대 메일이 나가지 않았습니다. '}아래 버튼으로 초대 링크를 만들어 직접 전달하세요.</p>
<form method="post" action="/admin/users/${esc(user.id)}/invite"><button>초대 링크 만들기</button></form>`;
  return resultPage('신청 승인', `<p>${who(user)} 님을 승인했습니다. 지금 상태: 승인됨 (키 입력 전).</p>
<p>초대 메일: ${outcomeHtml(outcome)}</p>
${offer}`);
}

export function rejectedPage(a: Application, outcome: AdminMailOutcome): string {
  return resultPage('신청 거절', `<p>${who(a)} 님의 신청을 거절하고 신청 내용을 지웠습니다.</p>\n<p>거절 메일: ${outcomeHtml(outcome)}</p>`);
}

/** 대기 전부 거절: 지운 건수, 보낸·못 보낸 거절 메일 수와 못 보낸 이유 */
export function rejectedAllPage(outcomes: AdminMailOutcome[]): string {
  if (outcomes.length === 0) return resultPage('대기 전부 거절', '<p>거절할 대기 신청이 없습니다.</p>');
  const counts = new Map<AdminMailOutcome, number>();
  for (const o of outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
  const sent = counts.get('sent') ?? 0;
  const why = [...counts].filter(([o]) => o !== 'sent').map(([o, n]) => `${esc(MAIL_OUTCOME_LABELS[o])} ${n}건`).join(', ');
  return resultPage('대기 전부 거절', `<p>확인 대기 신청 ${outcomes.length}건을 거절하고 신청 내용을 지웠습니다.</p>
<p>거절 메일: 보낸 메일 ${sent}건, 보내지 못한 메일 ${outcomes.length - sent}건${why ? ` <b class="warn">(${why})</b>` : ''}</p>`);
}

/** 사용자에게 보낸 메일(동의·재발급)의 결과 */
export function mailResultPage(title: string, user: User, outcome: AdminMailOutcome): string {
  return resultPage(title, `<p>${who(user)}: ${outcomeHtml(outcome)}</p>`);
}

/**
 * 증권사 바꾸기의 결과. outcome null: 메일이 없는 사용자라 보내지 않았다.
 * 키 입력 메일이 쓸 수 있게 나가지 않았고 정지된 사용자가 아니면 화면에 초대 링크를 만드는 버튼
 */
/** notes: 첫 문단 바로 뒤에 강조해 알릴 문장 (모의투자→실전투자 nowRealOrders, 옛 증권사에 남는 주문 ordersLeftLine) */
export function brokerSwitchedPage(user: User, from: string, to: string, outcome: AdminMailOutcome | null, notes: readonly string[]): string {
  const mail = outcome === null ? '<p>메일이 없는 사용자라 메일을 보내지 않았습니다.</p>' : `<p>키 입력 메일: ${outcomeHtml(outcome)}</p>`;
  const offer = outcome === 'sent' || user.status === 'suspended'
    ? ''
    : `<p class="warn">아래 버튼으로 초대 링크를 만들어 직접 전달하세요.</p>
<form method="post" action="/admin/users/${esc(user.id)}/invite"><button>초대 링크 만들기</button></form>`;
  const status = user.status === 'suspended' ? '정지 (재개하면 키 입력 전)' : '승인됨 (키 입력 전)';
  return resultPage('증권사 변경', `<p>${who(user)} 님의 증권사를 ${esc(from)}에서 ${esc(to)}으로 바꿨습니다. 지금 상태: ${status}.</p>
${notes.map((n) => `<p class="warn"><b>${esc(n)}</b></p>\n`).join('')}<p>지금까지 쓰던 통합 키와 키 묶음, 고지 동의를 지웠습니다. 새 증권사의 키를 넣어 새 통합 키를 받아야 합니다. 주문 기록은 그대로 남습니다.</p>
${mail}
${offer}`);
}

const LINK_PAGES = {
  invite: {
    title: '초대 링크',
    what: (brokerName: string) => `링크에서 ${brokerName} 키를 넣으면 통합 키가 한 번 나오고, 그때 기존 통합 키(접속 토큰)는 무효가 됩니다.`,
  },
} as const;

/** 화면에 한 번만 보여 주는 링크 (초대). validity 는 "7일" 같은 유효 시간. broker: 그 사용자의 증권사 (키를 넣을 곳) */
export function linkCreatedPage(user: User, kind: keyof typeof LINK_PAGES, link: string, validity: string, broker: Pick<Broker<any>, 'name'>): string {
  const p = LINK_PAGES[kind];
  return layout(
    p.title,
    `<h1>${esc(user.name)}님 ${p.title}</h1>
<p class="token" role="button" tabindex="0" aria-describedby="copy-status" data-copied="사용자에게 직접 전달하세요.">${esc(link)}</p>
<p class="copied" id="copy-status" role="status"></p>
<p>링크를 누르면 복사됩니다. 이 링크를 ${esc(user.name)}님에게 보내 주세요. ${esc(validity)} 안에 한 번 쓸 수 있습니다. ${esc(p.what(broker.name))}</p>
<p>링크는 AI 에이전트에게 주지 말고 직접 열라고 전해 주세요.</p>
<p class="muted">이 화면을 벗어나면 링크를 다시 볼 수 없습니다. 잃어버리면 새로 만드세요. 새로 만들면 이전 링크는 더 쓸 수 없습니다.</p>
<p><a href="/admin">관리 화면으로</a></p>
<script>${COPY_SCRIPT}</script>`,
  );
}
