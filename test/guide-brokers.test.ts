/**
 * 가이드(/)가 등록된 증권사에 맞는지: 키움만 있는 서버(토스 꺼짐)와 키움·토스가 함께 있는 서버.
 * "증권사별로 되는 기능" 표는 broker.features 에서 만들어지므로, 가이드 글을 다시 읽어 각 증권사의 features 와 같은지 본다.
 * 키·토큰은 지어낸 값이고 네트워크는 쓰지 않는다 (fetch 를 부르면 던진다).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { OrderLog } from '../src/audit.ts';
import { Store } from '../src/store.ts';
import { FEATURES, type Feature, type FeatureSupport } from '../src/brokers/features.ts';
import { KiwoomClient } from '../src/brokers/kiwoom/client.ts';
import { kiwoomBroker } from '../src/brokers/kiwoom/index.ts';
import { TossClient } from '../src/brokers/toss/client.ts';
import { tossBroker } from '../src/brokers/toss/index.ts';
import type { Broker, Brokers } from '../src/brokers/types.ts';
import { FEATURE_COMMANDS, guideText } from '../src/guide.ts';
import { ENDPOINTS } from './helpers.ts';

const noNetwork = async (): Promise<Response> => {
  throw new Error('no network in tests');
};
const kiwoom = kiwoomBroker({ client: new KiwoomClient(ENDPOINTS, noNetwork) });
const toss = tossBroker({ client: new TossClient({ rest: 'https://toss.invalid', fetch: noNetwork }) });
const ORIGIN = 'https://gw.test';
const kiwoomOnlyGuide = guideText(ORIGIN, { kiwoom });
const both = guideText(ORIGIN, { kiwoom, toss });

/** "## 이름" 으로 시작하는 절 (다음 "## " 앞까지) */
const sectionOf = (text: string, heading: string) => {
  const i = text.indexOf(`\n## ${heading}`);
  assert.ok(i >= 0, `the guide has a "## ${heading}" section`);
  return text.slice(i + 1).split('\n## ')[0];
};
const rulesOf = (text: string) => sectionOf(text, 'AI 가 지킬 것');
/** "3. 결과 해석" 끝의 "토스증권에서 다른 값" 목록 (그 줄부터 다음 "## " 앞까지) */
const tossValuesOf = (text: string) => {
  const i = text.indexOf('\n토스증권에서 다른 값');
  assert.ok(i >= 0, 'the reference has the Toss values list');
  return text.slice(i + 1).split('\n## ')[0];
};
const usageOf = (text: string) => sectionOf(text, '2. 사용');
/** "### 이름" 으로 시작하는 작은 절 (다음 "### " 나 "## " 앞까지) */
const subOf = (text: string, heading: string) => {
  const i = text.indexOf(`\n### ${heading}`);
  assert.ok(i >= 0, `the guide has a "### ${heading}" part`);
  return text.slice(i + 1).split(/\n#{2,3} /)[0];
};

// ── 증권사별로 되는 기능 표 ─────────────────────────────

/** 가이드의 표를 다시 읽는다: 기능 이름 → 증권사 이름 → 됨(true)·안 됨(false)·되는 값 목록 */
function parseTable(text: string): { columns: string[]; rows: Map<string, Map<string, FeatureSupport>> } {
  const lines = subOf(text, '증권사별로 되는 기능').split('\n');
  const start = lines.findIndex((l) => l.startsWith('|'));
  assert.ok(start > 0, 'the part has a table');
  const cells = (l: string) => l.split('|').slice(1, -1).map((c) => c.trim());
  const header = cells(lines[start]);
  assert.match(lines[start + 1], /^\|(-+\|)+$/, 'a separator row follows the header');
  const columns = header.slice(3);
  const rows = new Map<string, Map<string, FeatureSupport>>();
  for (const l of lines.slice(start + 2)) {
    if (!l.startsWith('|')) break;
    const c = cells(l);
    assert.equal(c.length, header.length, l);
    const values = new Map<string, FeatureSupport>();
    columns.forEach((name, i) => {
      const cell = c[3 + i];
      values.set(name, cell === '됨' ? true : cell === '안 됨' ? false : cell.split(', '));
    });
    rows.set(c[0], values);
  }
  return { columns, rows };
}

test('the feature table parsed back from the guide equals each registered broker\'s features', () => {
  for (const [text, brokers] of [[kiwoomOnlyGuide, [kiwoom]], [both, [kiwoom, toss]]] as [string, Broker<any>[]][]) {
    const { columns, rows } = parseTable(text);
    assert.deepEqual(columns, brokers.map((b) => b.name), 'one column per registered broker, in order');
    assert.deepEqual([...rows.keys()], Object.keys(FEATURES), 'one row per feature, in the FEATURES order');
    for (const b of brokers) {
      for (const f of Object.keys(FEATURES) as Feature[]) assert.deepEqual(rows.get(f)!.get(b.name), b.features[f], `${b.name} ${f}`);
    }
  }
});

test('every feature names the stock_openapi_gw.py commands that use it, and those commands are in the usage section', () => {
  assert.deepEqual(Object.keys(FEATURE_COMMANDS), Object.keys(FEATURES));
  const usage = usageOf(both);
  for (const [f, cmds] of Object.entries(FEATURE_COMMANDS)) {
    assert.ok(cmds.length > 0, f);
    for (const cmd of cmds) assert.ok(usage.includes(`python3 stock_openapi_gw.py ${cmd}`), `${f}: usage shows ${cmd}`);
  }
});

test('the "not supported" section lists, from the feature table, exactly the features each broker lacks', () => {
  const s = sectionOf(both, '안 되는 것');
  const line = s.split('\n').find((l) => l.startsWith('- 증권사에 없는 기능'));
  assert.ok(line, 'a generated line for the features a broker lacks');
  assert.match(line!, /501/);
  assert.match(line!, /NOT_SUPPORTED/);
  const named = [...line!.matchAll(/([a-z-]+)\(/g)].map((m) => m[1]);
  assert.deepEqual(named, (Object.keys(FEATURES) as Feature[]).filter((f) => toss.features[f] === false), 'Toss lacks these, in order');
  assert.ok(line!.includes('토스증권'));
  assert.doesNotMatch(sectionOf(kiwoomOnlyGuide, '안 되는 것'), /증권사에 없는 기능/, 'Kiwoom lacks nothing: no line on a Kiwoom-only server');
});

// ── 키움만 있는 서버 ─────────────────────────────────

test('a Kiwoom-only server\'s guide never mentions Toss and keeps today\'s title and naming rule', () => {
  assert.doesNotMatch(kiwoomOnlyGuide, /토스|toss/i);
  assert.equal(kiwoomOnlyGuide.split('\n')[0], '# 키움 중계 서버 사용법 (AI 에이전트용: Muse, Grok Bot 등)');
  assert.ok(rulesOf(kiwoomOnlyGuide).includes('\n- 사용자에게 이 서버를 말할 때는 "키움 중계 서버" 또는 "중계 서버" 라고 하세요. relay, 릴레이 같은 말은 쓰지 마세요.\n'));
  assert.ok(!kiwoomOnlyGuide.includes('어느 증권사를 연결할까요'), 'only one broker: the agent does not ask which');
  assert.doesNotMatch(kiwoomOnlyGuide, /\(키움증권만\)|, 키움증권만/, 'no generated label when every registered broker has every feature');
});

test('both guides tell the agent to read features from me and what 501 NOT_SUPPORTED means', () => {
  for (const text of [kiwoomOnlyGuide, both]) {
    const first = rulesOf(text).split('\n- ')[1];
    assert.match(first, /stock_openapi_gw\.py me[^\n]*features/, 'the first rule reads features from me');
    const reference = text.split('## 3. 결과 해석')[1];
    assert.match(reference, /GET \/api\/me\n→ [^\n]*"broker"[^\n]*"brokerName"[^\n]*"features"/, 'me returns broker, brokerName, features');
    assert.match(reference, /미리보기와 결과[^\n]*"broker"[^\n]*"brokerName"/, 'order previews and results carry broker and brokerName');
    const errors = sectionOf(text, '오류와 대처');
    const e501 = errors.split('\n- ').find((l) => l.startsWith('501'));
    assert.ok(e501, 'the errors section explains 501');
    for (const re of [/NOT_SUPPORTED/, /보내지 않았습니다/, /흉내 내지 마세요/]) assert.match(e501!, re, String(re));
    const exit = usageOf(text).split('\n').find((l) => l.startsWith('종료 코드:'));
    assert.match(exit!, /NOT_SUPPORTED[^\n]*1|1[^\n]*NOT_SUPPORTED/, 'the exit codes say a NOT_SUPPORTED answer ends with 1');
  }
});

test('400 for a value outside the list: each guide says only what its server does (code NOT_SUPPORTED and allowed only for a value the server knows but the broker does not take)', () => {
  // 키움 표의 값은 파서의 어휘 그대로라, 키움 사용자에게 틀린 값은 code 없는 400 (input.ts 가 먼저 막는다)
  assert.doesNotMatch(kiwoomOnlyGuide, /400[^\n]*(code "NOT_SUPPORTED"|allowed)/, 'no 400-with-code promise on a Kiwoom-only server');
  assert.match(subOf(kiwoomOnlyGuide, '증권사별로 되는 기능'), /목록에 없는 값을 넣으면 400/);
  const scoped = /이 서버가 아는 값(인데|이지만) 그 증권사가 받지 않는 값/;
  assert.match(subOf(both, '증권사별로 되는 기능'), new RegExp(`400 에서 ${scoped.source}이면 code "NOT_SUPPORTED" 와 allowed[^\\n]*그 밖의 틀린 값은 error 문장만`));
  const features = rulesOf(both).split('\n- ').find((r) => r.includes('features') && r.includes('NOT_SUPPORTED'))!;
  assert.match(features, /목록에 없는 값은 400/);
  assert.match(features, new RegExp(`${scoped.source}이면 code "NOT_SUPPORTED" 와 allowed`));
  const e501 = sectionOf(both, '오류와 대처').split('\n- ').find((l) => l.startsWith('501'))!;
  assert.match(e501, new RegExp(`400 에 code "NOT_SUPPORTED" 와 allowed 가 오면 ${scoped.source}`));
  assert.match(sectionOf(both, '최근 추가 (2026-12-15)'), new RegExp(`${scoped.source}은 400`));
});

test('403 for a missing permission: the two-broker guide says a feature the broker lacks is 501 whatever the permissions (the Kiwoom-only line stays as deployed)', () => {
  const line = (text: string) => text.split('## 3. 결과 해석')[1].split('\n').find((l) => l.startsWith('응답은 JSON 입니다.'))!;
  assert.equal(line(kiwoomOnlyGuide), '응답은 JSON 입니다. 실패하면 {"error": "..."} 가 오고, 권한이 없는 기능은 403 이 옵니다.');
  assert.match(line(both), /권한이 없는 기능은 403 이 옵니다\. 그 증권사에 없는 기능은 권한이 있든 없든 501 \(code "NOT_SUPPORTED"\) 입니다\.$/);
});

// ── 키움·토스가 함께 있는 서버 ──────────────────────────

test('with both brokers the service is the "중계 서버": the title and the naming rule', () => {
  assert.equal(both.split('\n')[0], '# 중계 서버 사용법 (키움증권·토스증권, AI 에이전트용: Muse, Grok Bot 등)');
  const naming = rulesOf(both).split('\n- ').find((r) => r.includes('relay'));
  assert.ok(naming);
  assert.match(naming!, /"중계 서버"/);
  assert.match(naming!, /"키움 중계 서버"[^\n]*"토스 중계 서버"/);
  assert.match(naming!, /relay, 릴레이 같은 말은 쓰지 마세요/);
});

test('the connect flow follows spec 5.8: stored key → me → done; no key → which broker → mail link → secure input or /apply with the same broker → me', () => {
  const first = rulesOf(both).split('\n- ')[1];
  const at = (s: string, from = 0) => {
    const i = first.indexOf(s, from);
    assert.ok(i >= 0, `the first rule says ${s}`);
    return i;
  };
  const stored = at('저장된 통합 키');
  const me = at('stock_openapi_gw.py me', stored);
  const done = at('끝입니다', me);
  const which = at('"어느 증권사를 연결할까요? 키움증권, 토스증권"', done);
  const link = at('"메일로 받은 링크가 있나요?"', which);
  const input = at('보안 저장소 입력 화면을 띄워', link);
  const apply = at(`${ORIGIN}/apply`, input);
  const same = at('같은 증권사', apply);
  const after = at('저장한 뒤 me', same);
  const differs = at('다르면', after);
  assert.ok(stored < me && me < done && done < which && which < link && link < input && input < apply && apply < same && same < after && after < differs);
  assert.match(first.slice(me, which), /brokerName[^\n]*mode|증권사/, 'me confirms the broker');
  for (const word of ['권한', '계좌', 'features']) assert.ok(first.slice(me, which).includes(word), `me confirms ${word}`);
  assert.match(first.slice(stored, which), /어느 증권사인지 묻지 마세요/, 'a user with a stored key is never asked which broker');
  assert.match(first.slice(which, link), /추측하지/, 'the agent does not guess the broker');
  assert.match(first.slice(apply, after), /준비/, 'while waiting, that broker\'s preparation');
  assert.match(first.slice(after), /신청한 증권사가 기준/, 'the applied broker is the standard');
  // 예전 규칙도 그대로: /recover, 기다리지 않기, 채팅에 키 넣지 않기
  assert.match(first, /\/recover/);
  assert.match(first, /채팅에 키를 붙여 넣으라고 하지 마세요/);
});

test('the guide says Toss applications open only when the operator opened them', () => {
  for (const s of [sectionOf(both, '사람이 보고 있다면'), subOf(both, '1단계.')]) {
    assert.match(s, /토스증권은 운영자가 신청을 열었을 때만 신청서에서 고를 수 있습니다/);
    assert.match(s, /운영자에게 문의/);
  }
});

test('each broker has a preparation part: account, where the key comes from, server IP, mock or real', () => {
  const setup = sectionOf(both, '1. 처음 준비');
  assert.ok(setup.includes('### 2단계. 키움증권 계좌와 키움 ID'), 'the Kiwoom steps stay');
  const t = subOf(both, '2~4단계 (토스증권)');
  for (const re of [/토스증권 계좌/, /WTS[^\n]*설정 > Open API[^\n]*client_id[^\n]*client_secret/, /허용 IP 관리[^\n]*서버 IP/, /통합\(SOR\)/,
    /모의투자가 없어[^\n]*실제 주문/, /토큰은 키 하나에 하나만[^\n]*다른 프로그램/, /계좌가 여러 개면[^\n]*고르/]) {
    assert.match(t, re, String(re));
  }
  assert.ok(setup.indexOf('### 4단계.') < setup.indexOf('### 2~4단계 (토스증권)'), 'after the Kiwoom steps');
  assert.ok(setup.indexOf('### 2~4단계 (토스증권)') < setup.indexOf('### 5단계.'), 'before the common steps');
  const step6 = subOf(both, '6단계.');
  assert.match(step6, /client_id[^\n]*client_secret/);
  assert.match(step6, /토스증권에서 이 키를 확인하지 못했습니다/);
});

/** 사용법에서 그 명령의 첫 줄 번호 (명령 뒤가 공백이나 줄 끝: sector 가 sectors 줄에 걸리지 않게) */
const commandLine = (lines: string[], cmd: string) =>
  lines.findIndex((l) => l === `python3 stock_openapi_gw.py ${cmd}` || l.startsWith(`python3 stock_openapi_gw.py ${cmd} `));

test('Kiwoom-only passages are labelled 키움증권 when Toss is on the server', () => {
  const lines = usageOf(both).split('\n');
  for (const [f, cmds] of Object.entries(FEATURE_COMMANDS) as [Feature, string[]][]) {
    for (const cmd of cmds) {
      const i = commandLine(lines, cmd);
      assert.ok(i >= 0, cmd);
      const heading = lines.slice(0, i).reverse().find((l) => l.startsWith('### ')) ?? '';
      const labelled = lines[i].includes('키움증권만') || heading.includes('키움증권만');
      assert.equal(labelled, toss.features[f] === false, `${cmd}: labelled Kiwoom-only exactly when Toss lacks ${f}`);
    }
  }
  assert.match(sectionOf(both, '1. 처음 준비'), /키움증권에서 조건검색을 쓰려면[^\n]*영웅문4/, 'the 영웅문 rule is labelled');
  assert.match(usageOf(both), /키움은 앱 키 하나에 실시간 접속 하나만 허용합니다/, 'the realtime connection rule stays, as a Kiwoom rule');
  const reference = both.split('## 3. 결과 해석')[1];
  assert.match(reference, /아래 시세 주소는 모두 권한 info[^\n]*키움증권만/);
  assert.match(reference, /아래 내역 주소는 모두 권한 balance[^\n]*키움증권만/);
});

test('the Kiwoom-only labels on groups of features are true for each group (each broker has all or none of a group)', () => {
  const groups: Feature[][] = [
    ['investors', 'investors-total', 'market-investors', 'rank', 'themes', 'sectors', 'sector-investors', 'etf'],
    ['investors', 'investors-total', 'market-investors', 'strength', 'after-hours', 'short', 'credit', 'rank', 'themes', 'sectors', 'sector-investors', 'etf', 'news', 'probe'],
    ['history', 'pnl', 'journal', 'reservations'],
  ];
  for (const b of [kiwoom, toss]) for (const g of groups) assert.equal(new Set(g.map((f) => b.features[f] !== false)).size, 1, `${b.name}: ${g.join(', ')}`);
});

test('agent rules: features from me, 501 means missing, null means not given, broker name and account in every preview, Toss is real at each preview', () => {
  const rules = rulesOf(both);
  const features = rules.split('\n- ').find((r) => r.includes('features') && r.includes('NOT_SUPPORTED'));
  assert.ok(features, 'a rule on features and NOT_SUPPORTED');
  assert.match(features!, /권하거나 부르기 전에[^\n]*features/);
  assert.match(features!, /false[^\n]*권하지 마세요/);
  assert.match(features!, /501/);
  assert.match(features!, /흉내 내지 마세요/);
  const nulls = rules.split('\n- ').find((r) => r.includes('null') && r.includes('주지 않'));
  assert.ok(nulls, 'a rule on null values');
  assert.match(nulls!, /0 이나 짐작한 값으로 채우지/);
  // null 의 뜻을 따로 적은 칸(accounts → accountsError 등)은 그 뜻대로: 모든 null 이 "증권사가 주지 않음" 은 아니다
  assert.match(nulls!, /따로 뜻을 적은 칸은 그 뜻대로[^\n]*accounts[^\n]*accountsError[^\n]*그 밖의 칸은 그 증권사가 그 값을 주지 않는 것/);
  const account = rules.split('\n- ').find((r) => r.startsWith('증권사 이름과 계좌번호를 항상 같이 보여 주세요'));
  assert.ok(account, 'broker name and account number always');
  assert.match(account!, /주문 미리보기/);
  assert.match(account!, /brokerName/);
  assert.match(account!, /토스증권 주문은 통합 키를 만들 때 고른 계좌/);
  const real = rules.split('\n- ').find((r) => r.startsWith('토스증권에는 모의투자가 없어'));
  assert.ok(real, 'a rule that every Toss order is real');
  assert.match(real!, /토스증권 사용자에게는 주문 미리보기를 보여 줄 때마다 실제 주문/, 'scoped to Toss users (a mock Kiwoom user is not told it is real)');
  const orders = subOf(both, '주문 (매수는');
  assert.match(orders, /미리보기 내용\([^\n]*brokerName[^\n]*계좌번호/, 'the preview shown to the user names the broker and the account');
  assert.match(subOf(both, '토스증권 주문'), /미리보기를 보여 줄 때마다[^\n]*실제 주문/);
});

test('the Toss high-value flow: refused first (422, nothing accepted), the amount confirmed by the user, then --confirm-high-value; a resend inside 10 seconds is 409', () => {
  const s = subOf(both, '토스증권 주문');
  const hv = s.slice(s.indexOf('고액 주문'));
  for (const re of [/422 "rejected"/, /접수된 것은 없습니다/, /주문 금액을 사용자에게 확인받은 뒤에만/, /--confirm-high-value/, /"confirmHighValue": true/,
    /매수·매도·정정/, /10초 안에[^\n]*409/, /되풀이해서 보내지 마세요/, /확인하기 전에는 붙이지 마세요/]) {
    assert.match(hv, re, String(re));
  }
  assert.ok(hv.indexOf('422') < hv.indexOf('확인받은 뒤에만'), 'refused first, then confirmed by the user');
  const rule = rulesOf(both).split('\n- ').find((r) => r.includes('--confirm-high-value'));
  assert.ok(rule, 'the rules name the flag');
  assert.match(rule!, /금액을 확인받았을 때만/);
  assert.match(usageOf(both), /python3 stock_openapi_gw\.py buy [^\n]*--confirm-high-value/, 'the usage shows the flag');
});

test('Toss cancel is whole-order only, modify only while unfilled; both answer a new order number and the guide says which number to check', () => {
  const s = subOf(both, '토스증권 주문');
  assert.match(s, /취소\(cancel\)는 주문 전체만 됩니다[^\n]*수량을 빼거나 0[^\n]*남은 수량과 똑같이/);
  assert.match(s, /다른 수량이면 400[^\n]*아무것도 보내지 않습니다/);
  assert.match(s, /정정\(modify\)은 체결이 하나도 없는 주문만 됩니다/);
  assert.match(s, /일부라도 체결된 주문[^\n]*400[^\n]*아무것도 보내지 않[^\n]*남은 수량을 취소한 뒤 새로 주문/);
  assert.match(s, /수량은 정정 후 주문 수량/);
  assert.match(s, /orderNo\(새 주문번호[^\n]*originalOrderNo\(원래 주문번호\)/);
  assert.match(s, /취소: [^\n]*원래 주문번호[^\n]*order-status/);
  assert.match(s, /정정: [^\n]*원래 주문번호[^\n]*"replaced"[^\n]*새 주문번호\(orderNo\)/);
  assert.match(s, /"rejected" 이고 filledQty 가 null[^\n]*거부한 취소·정정 요청/);
  // 원래 주문이 돌아갔다고 단정하지 않는다: 원래 번호의 order-status 결과로만 판단
  assert.equal(s.split('order-status 결과로만 판단하세요').length - 1, 1);
  assert.match(s, /원래 주문번호로 order-status 를 다시 보고 그 결과로만 판단하세요/);
  assert.doesNotMatch(s, /이전 상태로 돌아가 있으니/);
  const usage = usageOf(both);
  assert.match(usage.split('\n').find((l) => l.startsWith('python3 stock_openapi_gw.py cancel'))!, /토스증권[^\n]*남은 수량 전부만/);
  assert.match(usage.split('\n').find((l) => l.startsWith('python3 stock_openapi_gw.py modify'))!, /토스증권[^\n]*체결이 없는 주문만[^\n]*정정 후 주문 수량/);
});

test('order status words: canceled, rejected, replaced, partial that ended, brokerStatus', () => {
  const orders = subOf(both, '주문 (매수는');
  assert.match(orders, /- "canceled": [^\n]*취소/);
  assert.match(orders, /- "replaced": [^\n]*새 주문번호/);
  assert.match(orders, /"partial" 인데 remainingQty 가 0 이면 중계 서버가 일부만 체결되고 끝난 주문으로 보여 주는 것입니다/);
  assert.match(orders, /- "rejected": 접수된 뒤 증권사\(거래소\)가 거부/);
  assert.match(orders, /- "notFound": [^\n]*증권사 목록에 늦게/);
  assert.match(orders, /토스증권의 "rejected" 에는 reason 이 없고 brokerStatus/);
  const tossValues = tossValuesOf(both);
  assert.match(tossValues, /"open", "partial", "filled", "rejected", "canceled", "replaced", "notFound", "unknown"/);
  assert.match(tossValues, /brokerStatus/);
});

test('rejected (422, not accepted) vs unknown (500, never resend) vs NOT_SUPPORTED (501, nothing sent), and the Toss "not sent" refusal', () => {
  const errors = sectionOf(both, '오류와 대처');
  assert.match(errors, /\n- 종료 코드 1, 422: 증권사가 거절했습니다[^\n]*"rejected" 이니 접수되지 않은 것/);
  assert.match(errors, /\n- "outcome": "unknown" \(HTTP 500, 또는 종료 코드 3\): 접수 여부를 모릅니다\. 절대 다시 보내지 마세요/);
  assert.match(errors, /\n- 501, code "NOT_SUPPORTED": [^\n]*보내지 않았습니다/);
  assert.match(errors, /\n- 503: 증권사가 답하지 않았습니다/);
  assert.match(errors, /\n- 409: [^\n]*증권사에는 가지 않았습니다/);
  const notSent = subOf(both, '토스증권 주문');
  assert.match(notSent, /"토스에 주문을 보내지 않았습니다"[^\n]*토큰[^\n]*계좌[^\n]*밀려/);
  assert.match(notSent, /접수된 것은 없으니[^\n]*다시 확인받고 보내도 됩니다/);
  assert.match(errors, /주문 요청[^\n]*401 이나 403[^\n]*보내지 않았습니다/, 'a 401 or 403 on an order request: that request was not sent');
});

test('no sentence promises that a suspension or a broker change stops an order already sent', () => {
  for (const line of both.split('\n')) {
    if (/정지|증권사를 바꾸|바꾸면|바꾼 뒤/.test(line)) assert.doesNotMatch(line, /(주문|예약)[^\n]*(멈춥니다|멈춰|취소됩니다|막힙니다|나가지 않습니다)/, line);
  }
});

test('switching broker: ask the operator; first say old orders stay live at the old broker; then the old key is dead, a new link, the new notice, a new key', () => {
  const rule = rulesOf(both).split('\n- ').find((r) => r.startsWith('증권사를 바꾸고 싶다고 하면'));
  assert.ok(rule);
  for (const re of [/운영자에게 요청/, /이미 넣은 주문과 예약은 그 증권사에 그대로 살아 있고/, /그 증권사 앱에서 직접 확인하고 취소/, /401/, /새 증권사의 키 입력 링크가 메일로/,
    /고지에 동의/, /통합 키를 새로 만들어/, /모의투자에서 토스증권으로 바꾸면[^\n]*실제 돈/]) {
    assert.match(rule!, re, String(re));
  }
  assert.ok(rule!.indexOf('그대로 살아 있고') < rule!.indexOf('401'), 'the old orders come before the request');
});

test('wanting both brokers: a separate mail address and account; this agent holds one combined key', () => {
  const rule = rulesOf(both).split('\n- ').find((r) => r.startsWith('두 증권사를 함께 쓰고 싶다고 하면'));
  assert.ok(rule);
  for (const re of [/계정 하나로는 한 번에 증권사 하나만/, /다른 메일 주소로 따로 신청/, /통합 키\(stock-openapi-gw\) 하나만/, /다른 에이전트/]) assert.match(rule!, re, String(re));
});

test('the Toss values the relay returns as null or with another meaning are each named, never given a value', () => {
  const s = tossValuesOf(both);
  const want: [string, string[]][] = [
    ['GET /api/stocks/{종목코드}:', ['upperLimit', 'lowerLimit', 'high250', 'low250', 'marketCap', 'per', 'pbr', 'eps', 'roe', 'sales', 'operatingProfit', 'netIncome', 'open, high, low, volume', 'change, changeRate']],
    ['GET /api/stocks/{종목코드}/profile:', ['state', 'auditInfo', 'listedShares', 'lastPrice', 'orderWarning', 'market']],
    ['GET /api/stocks/{종목코드}/chart:', ['period=minute&unit=N', '봉이 시작한 시각', 'amount']],
    ['GET /api/stocks/{종목코드}/orderbook:', ['totalAskQty', 'totalBidQty']],
    ['GET /api/index/{001|101}:', ['volume', 'amount', 'rising', 'unchanged', 'falling', 'upperLimit', 'lowerLimit']],
    ['GET /api/index/{001|101}/chart:', ['volume']],
    ['GET /api/balance:', ['수수료·세금을 뺀', 'evaluation - purchase', '해외 주식', 'profitRate', 'estimatedAssets', 'sellableQty', '국내 주식']],
    ['GET /api/orders/available:', ['orderableCash', 'orderableQty']],
    ['GET /api/orders/open', ['토스 상태 글자', 'name', 'originalOrderNo']],
    ['GET /api/orders/filled?date=', ['주문 하나가 한 줄', 'fillNo', 'orderType', 'exchange', 'totals', '거부한 취소·정정 요청의 기록은 나오지 않']],
    ['POST /api/orders/buy', ['brokerStatus', '"poll"']],
  ];
  for (const [head, words] of want) {
    const item = s.split('\n- ').find((l) => l.startsWith(head));
    assert.ok(item, `the Toss list has ${head}`);
    for (const w of words) assert.ok(item!.includes(w), `${head} names ${w}`);
  }
  assert.match(s, /null[^\n]*0 이나 다른 값으로 채우지/);
  assert.match(both, /토스증권에는[^\n]*cash/, 'cash is missing on Toss (from the table)');
});

test('Kiwoom-only facts that would be wrong for Toss are scoped in the two-broker guide', () => {
  const orders = subOf(both, '주문 (매수는');
  assert.match(orders, /--wait 0[^\n]*키움증권은 source 가 없습니다/);
  assert.match(orders, /토스증권[^\n]*source "poll"/);
  assert.match(orders, /키움증권은 일부만 체결되고 나머지가 취소된 주문도 "filled"/);
  assert.match(orders, /키움증권의 order-status 는 오늘 것만/);
  assert.match(usageOf(both), /fills --date[^\n]*토스증권은 체결이 있는 주문 하나가 한 줄/);
  assert.match(usageOf(both), /--type limit-ioc[^\n]*토스증권은 --type 에서 market, limit 만/);
  assert.match(usageOf(both), /토스증권은 chart 에서 minute:1, day 만/);
  assert.match(sectionOf(both, '안 되는 것'), /키움증권 주문은 KRX 로만[^\n]*토스증권 주문에는 거래소를 정하는 값을 보내지 않습니다/);
  const reference = both.split('## 3. 결과 해석')[1];
  assert.match(reference, /waitSec 가 1 이상일 때만 옵니다 \(키움증권/);
  assert.match(reference, /<접속 토큰>\.<client_id>\.<client_secret>/);
});

test('the two-broker guide keeps the section order and the 502/504 rule in one line', () => {
  const at = (h: string) => {
    const i = both.indexOf(`\n## ${h}`);
    assert.ok(i >= 0, `"## ${h}" exists`);
    return i;
  };
  const order = ['사람이 보고 있다면', '쓸 수 있는 AI 에이전트', 'AI 가 지킬 것', '1. 처음 준비', '2. 사용', '안 되는 것', '오류와 대처', '3. 결과 해석',
    '최근 추가 (2026-12-15)', '최근 추가 (2026-12-11)'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const groups = ['증권사별로 되는 기능', '시세·종목', '수급·순위·테마·업종·ETF', '뉴스', '내 계좌·기록', '주문 (매수는', '토스증권 주문', '예약주문', '조건검색', '종료 코드']
    .map((g) => usageOf(both).indexOf(`\n### ${g}`));
  groups.forEach((i, n) => assert.ok(i >= 0, `group ${n}`));
  assert.deepEqual(groups, [...groups].sort((a, b) => a - b));
  const lines = both.split('\n').filter((l) => /\b50[24]\b/.test(l));
  assert.ok(lines.length > 0);
  for (const l of lines) assert.match(l, /^- 중계 서버가 쓰지 않은 응답/, l);
});

test('the 2026-12-15 additions list every client change as a re-download item and the server-side changes as not needing one', () => {
  for (const text of [kiwoomOnlyGuide, both]) {
    const s = sectionOf(text, '최근 추가 (2026-12-15)');
    const [download, server] = s.split('서버가 하는 일이라 stock_openapi_gw.py 를 다시 받지 않아도 되는 것');
    assert.ok(server, 'two lists');
    assert.match(download, /다시 받아야/);
    assert.match(download, /curl -fsSLO https:\/\/gw\.test\/stock_openapi_gw\.py/);
    for (const re of [/--confirm-high-value/, /buy, sell, modify/, /NOT_SUPPORTED[^\n]*종료 코드 1/, /다시 받기 전의 클라이언트는[^\n]*종료 코드 3/, /도움말/]) {
      assert.match(download, re, String(re));
    }
    for (const re of [/me 의 broker, brokerName, features/, /미리보기와 결과의 broker, brokerName/, /501/]) assert.match(server, re, String(re));
    assert.doesNotMatch(server, /다시 받아야/);
  }
  assert.match(sectionOf(kiwoomOnlyGuide, '최근 추가 (2026-12-15)'), /키움증권 주문에는 쓰지 않습니다/);
});

test('a Toss-only broker list does not break the guide', () => {
  const tossOnly: Brokers = { toss };
  const text = guideText(ORIGIN, tossOnly);
  assert.deepEqual(parseTable(text).columns, ['토스증권']);
});

test('two-broker passages that depend on features are generated from them: Toss order types, chart values, the Kiwoom-only type label', () => {
  const tossCell = (f: Feature) => {
    const s = toss.features[f];
    return s === true ? '됨' : s === false ? '안 됨' : s.join(', ');
  };
  assert.ok(subOf(both, '토스증권 주문').includes(`주문 유형(order)은 ${tossCell('order')} 만 됩니다`), 'Toss order types');
  const values = tossValuesOf(both);
  assert.ok(values.includes(`/chart: ${tossCell('chart')} 만 됩니다`), 'stock chart values');
  assert.ok(values.includes(`/{001|101}/chart: ${tossCell('index-chart')} 만 되고`), 'index chart values');
  const typeLine = both.split('\n').find((l) => l.includes('type 은 그 밖에 "limit-ioc"'))!;
  assert.ok(typeLine.endsWith('(키움증권만)'), typeLine);
  assert.ok(both.includes('IOC 주문(limit-ioc, best-ioc, 키움증권만)'));
  // 키움만 있으면 표시가 없다 (오늘 글 그대로)
  assert.ok(kiwoomOnlyGuide.split('\n').find((l) => l.includes('type 은 그 밖에 "limit-ioc"'))!.endsWith('"best-ioc"(최유리지정가 IOC)'));
  assert.ok(kiwoomOnlyGuide.includes('IOC 주문(limit-ioc, best-ioc)은'));
});

test('a Toss fill that was never looked up has no source: every "always poll" line says it is for a fill that was looked up', () => {
  const lines = both.split('\n').filter((l) => l.includes('언제나') && l.includes('"poll"'));
  assert.equal(lines.length, 3, 'the usage line, the fill reference and the Toss values list');
  for (const l of lines) assert.ok(l.includes('조회가 된 fill'), l);
  assert.match(tossValuesOf(both), /조회가 한 번도 되지 않았으면 source 없이 \{"status": "unknown", "error"\}/);
});

test('cancel is offered only for an order still open; an ended Toss order is not offered a cancel (the Kiwoom-only sentence stays as deployed)', () => {
  const kept = 'filled 가 아니면 나중에 order-status 로 다시 확인할지, cancel 로 취소할지 물어보세요.';
  assert.ok(rulesOf(kiwoomOnlyGuide).includes(kept), 'Kiwoom-only: the deployed sentence (right for Kiwoom\'s words)');
  assert.ok(!kiwoomOnlyGuide.includes('끝난 주문'));
  const fill = rulesOf(both).split('\n- ').find((r) => r.startsWith('매수·매도를 --confirm 으로 보낸 뒤에는'))!;
  assert.match(fill, /아직 남은 주문\("open", 또는 remainingQty 가 남은 "partial"\)이면 cancel 로 취소할지도/);
  assert.match(fill, /끝난 주문\("canceled", "rejected"\)과 중계 서버가 끝난 주문으로 보여 주는 remainingQty 가 0 인 "partial" 에는 cancel 을 권하지 마세요[^\n]*400/);
  assert.ok(!fill.includes(kept), 'two-broker: no blanket cancel offer');
  const orders = subOf(both, '주문 (매수는');
  assert.match(orders, /토스증권에서 끝난 주문\("canceled", "rejected"\)과 중계 서버가 끝난 주문으로 보여 주는 remainingQty 가 0 인 "partial" 은 cancel 이 400[^\n]*remainingQty 가 남은 "open", "partial" 에만/);
});

test('a Toss "partial" with remainingQty 0 is what the relay shows, never stated as a certain end: no cancel, and the user confirms in the Toss app before a replacement order', () => {
  // 실제 토스증권에서 아직 확인하지 않았다 (docs/deploy.md 의 확인 목록): 끝났다고 단정하지 않는다
  for (const line of both.split('\n')) {
    assert.doesNotMatch(line, /remainingQty 가 0 이면 일부만 체결되고 끝난 주문입니다/, line);
    assert.doesNotMatch(line, /끝난 주문\([^)]*remainingQty 가 0 인 "partial"/, line);
  }
  const line = subOf(both, '주문 (매수는').split('\n').find((l) => l.startsWith('"partial" 인데 remainingQty 가 0 이면')) ?? '';
  assert.match(line, /중계 서버가 일부만 체결되고 끝난 주문으로 보여 주는 것입니다 \(토스증권\)/);
  assert.match(line, /cancel 을 권하지 마세요/);
  assert.match(line, /체결되지 않은 수량을 새로 주문하기 전에는[^\n]*남은 수량이 더 이상 대기 중이 아닌지[^\n]*토스증권 앱에서 먼저 확인받으세요/);
});

test('after a Toss "not sent" 422 a buy or sell is sent again only after more than 10 seconds: the 10-second duplicate block still holds (cancel and modify have none)', () => {
  const s = subOf(both, '토스증권 주문');
  const i = s.indexOf('- "토스에 주문을 보내지 않았습니다"');
  assert.ok(i >= 0, 'the "not sent" passage');
  const passage = s.slice(i);
  assert.match(passage, /접수된 것은 없으니[^\n]*다시 확인받고 보내도 됩니다\.\n  매수·매도는 같은 주문을 10초 안에 다시 보내면 409 로 막히니 \(토스에 가지 않음\), 다시 보낼 때는 10초 넘게 기다렸다가 보내세요\./);
  assert.doesNotMatch(passage, /취소·정정[^\n]*10초/, 'cancel and modify are not blocked for 10 seconds');
});

test('after a broker switch the new key link comes by mail or from the operator (no mail without an address)', () => {
  const switching = rulesOf(both).split('\n- ').find((r) => r.startsWith('증권사를 바꾸고 싶다고 하면'))!;
  assert.match(switching, /새 증권사의 키 입력 링크가 메일로 오거나 운영자가 전해 줍니다/);
  const e401 = sectionOf(both, '오류와 대처').split('\n- ').find((l) => l.startsWith('401'))!;
  assert.match(e401, /메일로 오거나 운영자가 전해 준 새 증권사의 키 입력 링크/);
});

test('the server serves the guide of its registered brokers at / and /guide', async () => {
  for (const brokers of [{ kiwoom }, { kiwoom, toss }] as Brokers[]) {
    const dir = mkdtempSync(join(tmpdir(), 'kb-guide-'));
    const app = createApp({
      store: new Store(join(dir, 'users.json')), brokers, orderLog: new OrderLog(join(dir, 'orders.jsonl')),
      admin: { verify: async () => null }, site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
    });
    for (const path of ['/', '/guide']) {
      assert.equal(await (await app.request(path)).text(), guideText(ORIGIN, brokers), `${Object.keys(brokers).join('+')} ${path}`);
    }
  }
});

// ── 답을 못 받은 주문, 혼자 도는 실행, 채팅에 올라온 키 ─────────

test('both guides put the lost-answer rule, the unattended-run rule and the pasted-key rule among the rules the AI keeps', () => {
  for (const [name, text] of [['kiwoom-only', kiwoomOnlyGuide], ['both', both]] as const) {
    const rules = rulesOf(text);
    assert.match(rules, /--confirm 으로 보낸 명령의 답을 받지 못했으면 접수 여부를 모르는 것입니다[\s\S]*도구가 시간 제한으로 명령을 끊어[\s\S]*절대 다시 보내지 마세요[\s\S]*1~2분 뒤 한 번 더[\s\S]*--wait 를 그보다 짧게/, `${name}: the lost-answer rule`);
    assert.match(rules, /예약 기능으로 사용자 없이 도는 실행\(브리핑 등\)에서는 조회만 하고, --confirm 을 붙인 명령은 절대 보내지 마세요/, `${name}: the unattended-run rule`);
    assert.match(rules, /채팅에 붙여 넣었으면 그 값을 쓰지도 저장하지도 마세요[\s\S]*https:\/\/gw\.test\/recover 에서 다시 받고[\s\S]*키 묶음 해제/, `${name}: the pasted-key rule`);
    assert.match(rules, /운영자에게 문의하라고 안내할 때는 https:\/\/gw\.test\/privacy 에 있는 문의처/, `${name}: where the operator's contact is`);
    assert.match(rules, /파일이 없으면 me 를 부르기 전에 다시 받습니다 \(curl -fsSLO https:\/\/gw\.test\/stock_openapi_gw\.py\)/, `${name}: fetch the client first`);
  }
  assert.ok(!rulesOf(kiwoomOnlyGuide).includes('토스'), 'the Kiwoom-only rules still do not mention Toss');
  assert.match(rulesOf(both), /토스증권은 balance 의 sellableQty 가 null 이니, 팔 수 있는 수량은 available 종목코드 sell 가격 의 orderableQty/);
});

test('both guides have a briefing section that only reads, and the two-broker guide says which parts Kiwoom alone gives', () => {
  for (const [name, text] of [['kiwoom-only', kiwoomOnlyGuide], ['both', both]] as const) {
    const briefing = subOf(usageOf(text), '브리핑 (예약 기능이 있는 에이전트)');
    assert.match(briefing, /한국 시간으로 확인받고[^\n]*관심 종목은 사용자에게 물어/, `${name}: time zone and watchlist come from the user`);
    assert.match(briefing, /조회만 합니다\. --confirm 을 붙인 명령\(매수, 매도, 취소, 정정, 예약주문\)은 절대 보내지 마세요/, `${name}: reads only`);
    assert.match(briefing, /index 001, index 101[^\n]*stock 종목코드, balance[^\n]*orders/, `${name}: the usual lookups`);
    assert.match(briefing, /지난 브리핑의 값이나 짐작한 값으로 채우지 마세요/, `${name}: no stale or guessed values`);
  }
  assert.ok(!subOf(usageOf(kiwoomOnlyGuide), '브리핑 (예약 기능이 있는 에이전트)').includes('토스'));
  assert.match(subOf(usageOf(both), '브리핑 (예약 기능이 있는 에이전트)'), /features 가 true 인 것만[^\n]*키움증권 사용자만 됩니다[^\n]*토스증권 사용자의 브리핑에는 넣지 말고/);
});

test('the Toss order section allows a resend after 409 only when the request before it was rejected with nothing accepted', () => {
  const tossOrders = subOf(usageOf(both), '토스증권 주문 (토스증권 사용자)');
  assert.match(tossOrders, /앞 요청이 422 로 거절되어 접수된 것이 없을 때에만, 10초 넘게 기다렸다가 한 번만 다시 보내세요/);
  assert.match(tossOrders, /그 밖의 409 는 앞 주문이 들어갔는지부터 확인합니다/);
  assert.match(both, /"unknown": 확인하다 오류가 남 \(error\)\. 주문 자체는 접수된 것입니다\. 위 outcome 의 "unknown"\(접수 여부를 모름\)과 다른 뜻입니다\./);
});
