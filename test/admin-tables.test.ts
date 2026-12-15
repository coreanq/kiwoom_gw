/**
 * 관리 화면의 세 목록은 표다: 신청 받기(증권사마다 한 줄), 신청(신청마다 한 줄), 사용자(증권사 구역마다 표 하나, 사용자마다 한 줄).
 * 버튼은 줄의 칸 안에 있다. 폼은 칸 하나 안에서 열고 닫는다 (칸을 넘는 폼은 브라우저가 비워 버려 버튼이 아무것도 보내지 못한다)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applicationsSection, signupSection, type SignupView } from '../src/admin-pages.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TossClient } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import { NOTICE_VERSION } from '../src/notice.ts';
import { adminPage } from '../src/pages.ts';
import { Store, type ApplicationInput } from '../src/store.ts';
import { ENDPOINTS, currentConsent } from './helpers.ts';

const noNetwork = async (): Promise<Response> => { throw new Error('no network in this test'); };
const kiwoom = kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, noNetwork) });
const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.invalid', fetch: noNetwork }) });
const both = { kiwoom, toss };

const newStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'kgw-tables-')), 'users.json'));

/** 표 하나: 그 클래스의 <table …> 부터 </table> 까지 */
const tableOf = (html: string, cls: string) => {
  const m = new RegExp(`<table class="list ${cls}">[\\s\\S]*?</table>`).exec(html);
  assert.ok(m, `a table with class "list ${cls}"`);
  return m[0];
};
const rowsOf = (table: string) => [...table.matchAll(/<tr[^>]*>(?:(?!<tr)[\s\S])*?<\/tr>/g)].map((m) => m[0]).filter((r) => r.includes('<td'));
const headsOf = (table: string) => [...table.matchAll(/<th>([^<]*)<\/th>/g)].map((m) => m[1]);
const cellsOf = (row: string) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
const rowOf = (html: string, id: string) => {
  const m = new RegExp(`<tr[^>]*id="${id}"[^>]*>[\\s\\S]*?</tr>`).exec(html);
  assert.ok(m, `a row with id ${id}`);
  return m[0];
};

/** 폼마다 칸 하나 안에서 열고 닫는가, 표의 칸 밖에 폼이 없는가 */
function assertFormsInsideCells(table: string, what: string): void {
  const cells = cellsOf(table.replace(/<tr[^>]*>/g, '').replace(/<\/tr>/g, ''));
  let forms = 0;
  for (const cell of cells) {
    const opened = cell.split('<form').length - 1;
    assert.equal(opened, cell.split('</form>').length - 1, `${what}: every form opened in a cell closes in that cell`);
    forms += opened;
  }
  assert.equal(forms, table.split('<form').length - 1, `${what}: no form outside the cells`);
  assert.ok(!/<td[^>]*>(?:(?!<\/td>)[\s\S])*<td/.test(table), `${what}: no cell inside a cell`);
}

// ── 사용자 ────────────────────────────────────────────────

function users() {
  const store = newStore();
  const active = store.createUser({ name: '김철수', mode: 'real', permissions: ['info', 'buy'] });
  store.redeemInvite(store.createInvite(active.id));
  store.updateUser(active.id, { email: 'chulsoo@example.com', consent: currentConsent(), keyPin: 'pin' });
  const noMail = store.createUser({ name: '박민수', mode: 'mock', permissions: ['info'] });
  const suspended = store.createUser({ name: '이영희', mode: 'mock', permissions: [] });
  store.updateUser(suspended.id, { email: 'younghee@example.com', status: 'suspended' });
  const tossUser = store.createUser({ name: '최지우', mode: 'real', permissions: ['info'], broker: 'toss' });
  return { store, active, noMail, suspended, tossUser };
}

test('users are one table per broker section, one row per user, and no user card is left', () => {
  const { store, active, noMail, suspended, tossUser } = users();
  const html = adminPage('boss@example.com', store.listUsers(), [], '', both, new Map([[active.id, 3]]));
  const sections = html.split('<section id="broker-').slice(1);
  assert.equal(sections.length, 2);
  const [k, t] = sections.map((s) => tableOf(s, 'users'));
  assert.deepEqual(headsOf(k), ['이름', '메일', '모드', '상태', '권한', '동의', '접속', '관리']);
  assert.deepEqual(rowsOf(k).map((r) => /id="user-([^"]+)"/.exec(r)?.[1]), [active.id, noMail.id, suspended.id]);
  assert.deepEqual(rowsOf(t).map((r) => /id="user-([^"]+)"/.exec(r)?.[1]), [tossUser.id]);
  for (const r of [...rowsOf(k), ...rowsOf(t)]) assert.equal(cellsOf(r).length, 8, 'eight cells in every row');
  assertFormsInsideCells(k, 'kiwoom users');
  assertFormsInsideCells(t, 'toss users');
  assert.ok(!html.includes(`<div class="card">\n  <form id="edit-`), 'no user card');
  for (const s of sections) assert.match(s, /<div class="card"><form method="post" action="\/admin\/users">/, 'the add-user form stays below the table');
});

test('a user row holds what the card held, each in its cell, with the buttons the state allows', () => {
  const { store, active, noMail, suspended } = users();
  const html = adminPage('boss@example.com', store.listUsers(), [], '', both, new Map([[active.id, 3]]));

  const [name, mail, mode, status, perms, consent, access, manage] = cellsOf(rowOf(html, `user-${active.id}`));
  assert.ok(name.includes(`<form id="edit-${active.id}" method="post" action="/admin/users/${active.id}"></form>`), 'the edit form sits whole in the name cell');
  assert.match(name, new RegExp(`<input type="text" name="name" value="김철수" form="edit-${active.id}"`));
  assert.ok(mail.includes('chulsoo@example.com') && !mail.includes('name="email"'));
  assert.match(mode, new RegExp(`<select name="mode" form="edit-${active.id}"`));
  assert.ok(status.includes('사용 중'));
  assert.match(perms, new RegExp(`name="perm" value="buy" form="edit-${active.id}" checked`));
  assert.match(perms, new RegExp(`<button form="edit-${active.id}">권한 저장</button>`));
  assert.match(consent, new RegExp(`${NOTICE_VERSION} 판`), 'the short consent state');
  assert.ok(access.includes('접속 토큰 발급됨') && access.includes('키 묶임') && access.includes('최근 사용'));
  assert.ok(access.includes(`<a href="/admin/users/${active.id}/orders">주문 기록 3건</a>`));
  // 늘 쓰는 버튼은 칸에 바로, 나머지는 "더 보기" 안에
  const [shown, folded] = manage.split('<details>');
  assert.match(shown, new RegExp(`action="/admin/users/${active.id}/invite"><button>초대 링크 만들기</button>`));
  assert.match(shown, new RegExp(`action="/admin/users/${active.id}/suspend"><button>정지</button>`));
  assert.match(folded, /<summary>더 보기<\/summary>/);
  for (const path of ['unpin', 'consent-mail', 'reissue-mail', 'delete', 'broker']) assert.ok(folded.includes(`action="/admin/users/${active.id}/${path}"`), path);
  assert.ok(folded.includes('고지 동의(체크 박스:'), 'the full consent line is in the folded part');
  assert.match(folded, /<input type="checkbox" name="confirm" required> 삭제 확인/);

  const m = cellsOf(rowOf(html, `user-${noMail.id}`));
  assert.match(m[1], new RegExp(`<form[^>]*action="/admin/users/${noMail.id}/email"><input type="email" name="email"[^>]*> <button>메일 넣기</button></form>`), 'the mail cell takes an address');
  assert.ok(m[5].includes('<b class="warn">없음</b>'), 'no consent stands out');
  assert.ok(!m[7].includes('/consent-mail"') && !m[7].includes('/unpin"'), 'no mail, no key pin: no such buttons');

  const s = cellsOf(rowOf(html, `user-${suspended.id}`));
  assert.ok(s[3].includes('<b class="warn">정지</b>'));
  assert.ok(s[7].includes('/resume"><button>재개</button>') && !s[7].includes('/suspend"') && !s[7].includes('/invite"'));
});

test('a section without users has no table, only the note and the add-user form', () => {
  const html = adminPage('boss@example.com', [], [], '', both);
  assert.ok(!html.includes('<table class="list users">'));
  assert.equal(html.split('이 증권사의 사용자가 없습니다.').length - 1, 2);
});

// ── 신청 받기 ──────────────────────────────────────────────

const view = (over: Partial<SignupView> = {}): SignupView => ({
  switchOn: true, blockers: [], toss: { switchOn: false, reasons: ['토스 신청 스위치 꺼짐'], connected: true }, mail: null, ...over,
});

test('the apply switches are a table with a row per broker, and the first row is named Kiwoom', () => {
  const html = signupSection(view());
  const table = tableOf(html, 'signup');
  assert.deepEqual(headsOf(table), ['증권사', '신청', '스위치', '바꾸기']);
  const [k, t] = rowsOf(table).map(cellsOf);
  assert.deepEqual([k[0], k[1], k[2]], ['키움증권', '<b>받는 중</b>', '켜짐']);
  assert.match(k[3], /<form class="inline" method="post" action="\/admin\/apply\/open"><input type="hidden" name="open" value="off"><button>신청 받기 끄기<\/button><\/form>/);
  assert.equal(t[0], '토스증권');
  assert.ok(t[1].includes('<b>받지 않음</b>') && t[1].includes('토스 신청 스위치 꺼짐'));
  assert.equal(t[2], '꺼짐');
  assert.match(t[3], /action="\/admin\/apply\/toss"><input type="hidden" name="open" value="on"><button>토스 신청 받기 켜기<\/button>/);
  assertFormsInsideCells(table, 'signup');
  assert.match(html, /키움증권 신청을 끄면 공개 신청서가 닫혀 토스증권 신청도 받지 않습니다/, 'the first switch closes the whole form: say so');
});

test('the apply table says what is missing, and has no button to open Toss on a server without Toss', () => {
  const html = signupSection(view({ switchOn: false, blockers: ['스위치'], toss: { switchOn: false, reasons: ['신청 받기가 닫혀 있음', '토스증권 연결 없음'], connected: false } }));
  const [k, t] = rowsOf(tableOf(html, 'signup')).map(cellsOf);
  assert.ok(k[1].includes('<b>받지 않음</b>') && k[1].includes('빠진 것: 스위치'));
  assert.equal(k[2], '꺼짐');
  assert.ok(k[3].includes('신청 받기 켜기'));
  assert.ok(t[1].includes('토스증권 연결 없음'));
  assert.equal(t[3], '', 'nothing to press');
});

// ── 신청 ─────────────────────────────────────────────────

function applications() {
  const store = newStore();
  const input = (email: string, over: Partial<ApplicationInput> = {}): ApplicationInput => ({
    email, name: '신청자', mode: 'real', permissions: ['info', 'buy'], reason: '테스트 사유 <b>',
    consent: { version: NOTICE_VERSION, at: '2026-12-10T00:00:00.000Z' }, ...over,
  });
  const waiting = store.upsertApplication(input('wait@example.com'));
  store.confirmApplication(waiting.id);
  const unconfirmed = store.upsertApplication(input('new@example.com', { name: '새신청' }));
  return { store, waiting, unconfirmed };
}

test('applications are one table, a row each: those waiting for a decision first, with approve and reject in the row', () => {
  const { store, waiting, unconfirmed } = applications();
  const html = applicationsSection(store.listApplications(), 30, both);
  assert.match(html, /<h2>신청 \(확인 대기 1건 \/ 한도 30건\)<\/h2>/);
  const table = tableOf(html, 'apps');
  assert.deepEqual(headsOf(table), ['신청자', '상태', '증권사', '희망', '동의·시각', '사유', '처리']);
  const rows = rowsOf(table);
  assert.deepEqual(rows.map((r) => /id="app-([^"]+)"/.exec(r)?.[1]), [waiting.id, unconfirmed.id]);
  assertFormsInsideCells(table, 'applications');

  const [who, state, broker, wish, consent, reason, act] = cellsOf(rows[0]);
  assert.ok(who.includes('<b>신청자</b>') && who.includes('wait@example.com'));
  assert.equal(state, '확인 대기');
  assert.ok(broker.includes('키움증권'));
  assert.ok(wish.includes('실전투자') && wish.includes('종목정보, 매수'));
  assert.ok(consent.includes('고지 동의(체크 박스:') && consent.includes('신청 '));
  assert.equal(reason, '테스트 사유 &lt;b&gt;', 'the reason is escaped');
  assert.match(act, new RegExp(`<form method="post" action="/admin/applications/${waiting.id}/approve">[\\s\\S]*<button>승인</button>[\\s\\S]*</form>`));
  assert.match(act, new RegExp(`<form class="inline" method="post" action="/admin/applications/${waiting.id}/reject"><button>거절</button></form>`));

  const second = cellsOf(rows[1]);
  assert.ok(second[1].includes('메일 확인 전'));
  assert.ok(!second[6].includes('<form'), 'nothing to decide before the mail is confirmed');
  assert.match(html, /<button>대기 전부 거절<\/button>/, 'reject-all stays below the table');
});

test('no applications: the note, and no table', () => {
  const html = applicationsSection([], 30, both);
  assert.ok(html.includes('신청이 없습니다.') && !html.includes('<table'));
});
