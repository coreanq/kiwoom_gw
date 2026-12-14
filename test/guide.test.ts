import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { guideText } from '../src/guide.ts';

const text = guideText('https://gw.test');
const usage = text.split('## 2. 사용')[1].split('\n## ')[0];
const reference = text.split('## 3. 결과 해석')[1];
const rules = text.split('## AI 가 지킬 것')[1].split('\n## ')[0];

test('the usage section lists every added command', () => {
  for (const cmd of ['investors ', 'investors-total ', 'market-investors ', 'strength ', 'after-hours ', 'short ', 'credit ', 'rank ', 'themes ',
    'theme ', 'sectors ', 'sector ', 'sector-investors ', 'etf ', 'etf list', 'news ', 'news-detail ', 'probe ', 'history ', 'pnl ', 'pnl-today ',
    'journal ', 'reserved ', 'fills --date ', 'reserve-buy ', 'reserve-sell ', 'reserve-cancel ']) {
    assert.ok(usage.includes(`kiwoom_gw.py ${cmd}`), `usage lists ${cmd.trim()}`);
  }
});

test('the reference lists every added endpoint', () => {
  for (const p of ['/investors?', '/investors/total?', '/api/market/investors?', '/strength?', '/after-hours', '/short?', '/credit?',
    '/api/rankings/', '/api/themes?', '/api/themes/', '/api/sectors?', '/api/sectors/investors?', '/stocks?', '/api/etf/', '/api/etfs?',
    '/api/news?', '/api/news/', '/api/probe/realtime', '/api/history?', '/api/pnl?', '/api/pnl/today?', '/api/journal?', '/api/reservations',
    '/api/orders/filled?date=', 'POST /api/reservations/buy', 'POST /api/reservations/sell', 'POST /api/reservations/cancel']) {
    assert.ok(reference.includes(p), `reference mentions ${p}`);
  }
});

test('the guide says how far back history goes is unconfirmed and that history may lag by settlement', () => {
  assert.match(usage, /얼마나 거슬러[^\n]*확인하지 않았/);
  assert.match(usage, /history[^\n]*D\+2/);
});

test('reservations: the quantity rule covers them and accepted only means registered', () => {
  assert.match(rules, /예약 매수·매도[^\n]*수량[^\n]*반드시 물어/);
  assert.match(usage, /예약의 "accepted" 는 예약이 등록됐다는 뜻/);
  assert.match(usage, /reserved/);
});

// ── 구성: 연결 방법 → 명령(용도별) → 안 되는 것 → 오류와 대처 → 최근 추가 ──────────────

const section = (heading: string) => {
  const i = text.indexOf(`\n## ${heading}`);
  assert.ok(i >= 0, `the guide has a "## ${heading}" section`);
  return text.slice(i + 1).split('\n## ')[0];
};

test('the guide is ordered: connection, commands by purpose, what does not work, errors, recent additions', () => {
  const at = (h: string) => {
    const i = text.indexOf(`\n## ${h}`);
    assert.ok(i >= 0, `"## ${h}" exists`);
    return i;
  };
  const order = ['사람이 보고 있다면', 'AI 가 지킬 것', '1. 처음 준비', '2. 사용', '안 되는 것', '오류와 대처', '최근 추가 (2026-12-11)'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections come in this order');
  assert.ok(at('최근 추가 (2026-12-11)') > at('3. 결과 해석'), 'the recent additions are the last section');
});

test('the commands are grouped by purpose, in this order, and each command sits in its group', () => {
  const groups = ['시세·종목', '수급·순위·테마·업종·ETF', '뉴스', '내 계좌·기록', '주문', '예약주문', '조건검색'];
  const idx = groups.map((g) => usage.indexOf(`\n### ${g}`));
  idx.forEach((i, n) => assert.ok(i >= 0, `group ${groups[n]} exists`));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), 'groups are in the planned order');
  const body = (n: number) => usage.slice(idx[n], idx[n + 1] ?? usage.length);
  const expected: Array<[number, string[]]> = [
    [0, ['stock 005930', 'search ', 'profile ', 'chart 005930', 'orderbook ', 'index 001', 'after-hours ', 'strength ', 'short ', 'credit ']],
    [1, ['investors ', 'investors-total ', 'market-investors ', 'rank change', 'themes ', 'theme 319', 'sectors ', 'sector 013', 'sector-investors ', 'etf 069500', 'etf list']],
    [2, ['news [', 'news-detail ']],
    [3, ['balance', 'cash', 'history ', 'pnl ', 'pnl-today ', 'journal', 'orders', 'fills ', 'order-status ']],
    [4, ['available ', 'buy 005930 10 ', 'sell ', 'cancel ', 'modify ']],
    [5, ['reserved', 'reserve-buy ', 'reserve-sell ', 'reserve-cancel ']],
    [6, ['conditions', 'condition-search ']],
  ];
  for (const [n, cmds] of expected) for (const c of cmds) assert.ok(body(n).includes(`kiwoom_gw.py ${c}`), `${groups[n]} lists ${c.trim()}`);
});

test('the not-supported section names what cannot be done', () => {
  const s = section('안 되는 것');
  for (const re of [/실시간 알림/, /푸시|push/i, /기간 예약/, /조건부지정가/, /NXT/, /SOR/, /신용/, /대주/, /해외주식/, /선물옵션/, /ka10009/]) {
    assert.match(s, re, String(re));
  }
  assert.match(s, /ka10009[^\n]*(존재하지 않|없)/, 'ka10009 is said not to exist');
});

test('the errors section says what to do for each kind of failure', () => {
  const s = section('오류와 대처');
  for (const re of [/400/, /401/, /403/, /409/, /422/, /500|unknown/, /종료 코드/, /다시 보내지|다시 주문하지/]) assert.match(s, re, String(re));
});

test('the errors section names 422, 503, 500 for an unknown order, and the rule for an answer the relay did not write', () => {
  const s = section('오류와 대처');
  assert.match(s, /\n- 종료 코드 1, 422: 키움이 거절했습니다[^\n]*"rejected"/, '422: the broker refused');
  assert.match(s, /\n- 503: 키움이 답하지 않았습니다[^\n]*조회는[^\n]*다시/, '503: the broker did not answer, a lookup may be tried again');
  assert.match(s, /\n- "outcome": "unknown" \(HTTP 500, 또는 종료 코드 3\): 접수 여부를 모릅니다\. 절대 다시 보내지 마세요/, 'an unknown order is 500 and is never resent');
  const rule = s.split('\n- ').find((b) => b.startsWith('중계 서버가 쓰지 않은 응답'));
  assert.ok(rule, 'the errors section has the rule for an answer the relay did not write');
  for (const re of [/"cloudflare_error": true/, /502/, /504/, /520~527/, /HTML/, /Bad gateway/, /retryable/, /중계 서버의 답이 아닙니다/,
    /--confirm/, /buy, sell, cancel, modify, reserve-\*/, /접수 여부를 모릅니다/, /다시 보내지/, /사용자에게/, /조회/]) assert.match(rule!, re, String(re));
});

test('the recent additions say an old client ends a lost confirmed order with exit code 1, so the script must be downloaded again', () => {
  const line = section('최근 추가 (2026-12-11)').split('\n').find((l) => /중계 서버가 쓰지 않은 응답/.test(l));
  assert.ok(line, 'the re-download list names the answer the relay did not write');
  for (const re of [/--confirm/, /종료 코드 3/, /다시 받기 전의 클라이언트는 종료 코드 1/, /거절로 읽지 말고/, /접수 여부를 모르는/]) assert.match(line!, re, String(re));
});

test('the guide no longer says 502 or 504 come from the relay: only the rule for an answer it did not write names them', () => {
  const lines = text.split('\n').filter((l) => /\b50[24]\b/.test(l));
  assert.ok(lines.length > 0, 'the rule names 502 and 504');
  for (const l of lines) assert.match(l, /^- 중계 서버가 쓰지 않은 응답/, l);
});

test('the recent additions section lists the new commands', () => {
  const s = section('최근 추가 (2026-12-11)');
  for (const cmd of ['investors', 'investors-total', 'market-investors', 'strength', 'after-hours', 'short', 'credit', 'rank', 'themes', 'theme', 'sectors',
    'sector', 'sector-investors', 'etf', 'news', 'news-detail', 'probe', 'history', 'pnl', 'pnl-today', 'journal', 'reserved', 'fills --date',
    'reserve-buy', 'reserve-sell', 'reserve-cancel']) {
    assert.ok(s.includes(cmd), `recent additions lists ${cmd}`);
  }
});

test('review rulings reach the guide: reserved is today\'s registrations, reservation timing, who may look, pnl --code', () => {
  assert.match(usage, /reserved \[주문일\][^\n]*오늘 등록한 예약/);
  assert.match(reference, /GET \/api\/reservations [^\n]*오늘 등록한 예약/);
  assert.match(usage, /07:30 전에 넣으면 그날 아침/);
  assert.doesNotMatch(text, /다음 거래일 장 시작 전\(KRX 08:20\)/, 'the old fixed 08:20 wording is gone');
  const reservations = usage.split('\n### 예약주문')[1].split('\n### ')[0];
  assert.match(reservations, /권한 balance, buy, sell 중 하나[^\n]*reserved|reserved[^\n]*권한 balance, buy, sell 중 하나/, 'reserved is open to balance, buy or sell');
  const account = usage.split('\n### 내 계좌·기록')[1].split('\n### ')[0];
  assert.doesNotMatch(account, /reserved/, 'reserved is no longer listed under the balance-only group');
  assert.match(usage, /pnl[^\n]*--code[^\n]*그 종목만[^\n]*(totals|합계)[^\n]*(빠|없|null)/, 'pnl --code drops the account-wide totals');
  assert.doesNotMatch(reference, /ka10072/, 'ka10072 is no longer used');
  assert.match(reference, /sellAmount[^\n]*(크기|양수)/, 'sell fields are magnitudes');
});

test('the guide says how to cancel a reservation registered on an earlier day: reserved --registered', () => {
  const reservations = usage.split('\n### 예약주문')[1].split('\n### ')[0];
  assert.match(reservations, /reserved --registered/);
  assert.match(reservations, /reserve-cancel[\s\S]*--registered[\s\S]*이전[^\n]*등록/, '--registered is for earlier registrations, next to reserve-cancel');
  assert.match(reservations, /등록일을 모르면[^\n]*하루씩/, 'try earlier days one at a time');
  assert.match(reservations, /reserved 주문일[^\n]*registeredDate[^\n]*취소[^\n]*(못|없)/, 'rows by order date cannot be used to cancel');
  assert.match(reference, /GET \/api\/reservations\?registered=YYYYMMDD/);
  assert.match(reservations, /lookupError[^\n]*(직접 확인|사용자)/, 'a failed preview lookup means the user must confirm number and date');
});

test('the guide explains the condition-search changes field in the 조건검색 group, the result reference and the recent additions', () => {
  const group = usage.split('\n### 조건검색')[1].split('\n### ')[0];
  assert.match(group, /changes[^\n]*마지막으로 같은 조건을 검색한 때와 비교/);
  assert.match(group, /서버가 다시 시작되면 null/);
  assert.match(group, /실시간 알림이 아니라 물어볼 때 비교/);
  assert.match(reference, /POST \/api\/conditions\/\{seq\}\/search[^\n]*"changes"/);
  assert.match(section('최근 추가 (2026-12-11)'), /changes/);
});

test('the guide says truncated results are not compared and where the reason is', () => {
  const group = usage.split('\n### 조건검색')[1].split('\n### ')[0];
  assert.match(group, /truncated[^\n]*비교하지 않[^\n]*changesNote/);
  assert.match(reference, /changes:[^\n]*changesNote/);
});

test('the guide explains waiting for the fill: --wait, fill.source, rejected, never resent, a wait inside one request', () => {
  const orders = usage.split('\n### 주문')[1].split('\n### ')[0];
  assert.match(orders, /--confirm[^\n]*--wait/, 'the order lines show --wait');
  assert.match(orders, /--wait[^\n]*기본 20/, 'the default is 20 seconds');
  assert.match(orders, /--wait 0[^\n]*예전/, '--wait 0 keeps the old quick check');
  assert.match(orders, /source[^\n]*"realtime"/);
  assert.match(orders, /source[^\n]*"poll"|"poll"[^\n]*조회/);
  assert.match(orders, /"rejected"[^\n]*reason/);
  assert.match(orders, /기다리는 동안[^\n]*다시 보내지 않/, 'waiting never resends the order');
  assert.match(orders, /요청 하나[^\n]*(알림|push)[^\n]*아닙니다/, 'a wait inside one request, not a push');
  assert.match(orders, /"partial"[^\n]*"open"[^\n]*order-status|"open"[^\n]*"partial"[^\n]*order-status/, 'on partial/open offer order-status later');
  assert.doesNotMatch(orders, /몇 초 동안 체결 여부/, 'the old "a few seconds" wording is gone');
  assert.match(reference, /"waitSec"/);
  assert.match(reference, /"fill": \{[^\n]*source/);
  assert.match(section('최근 추가 (2026-12-11)'), /--wait/);
  assert.match(section('안 되는 것'), /실시간 알림\(push\)/, 'push notifications are still not available');
});

// ── 메일 링크, 403 이유, notice, 실시간 접속, 문서 ──────────────────────

const repoFile = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the agent asks "메일로 받은 링크가 있나요?" before it opens the secure input for the combined key', () => {
  const question = '메일로 받은 링크가 있나요?';
  assert.ok(rules.includes(question), 'the rules carry the question');
  const first = rules.split('\n- ')[1];
  assert.ok(first.indexOf(question) >= 0 && first.indexOf(question) < first.indexOf('보안 저장소 입력 화면을 띄워'), 'asked before opening the input (first rule)');
  const step5 = text.split('### 5단계')[1].split('\n### ')[0];
  assert.ok(step5.indexOf(question) >= 0 && step5.indexOf(question) < step5.indexOf('보안 저장소 입력 화면'), 'asked before opening the input (step 5)');
  assert.match(first, /없으면[^\n]*\/apply/, 'no link: point the user to /apply');
  assert.match(first, /\/recover/, 'lost key or link: /recover');
});

test('the agent never fills /apply, never opens or posts mail links, never asks for a pasted link; the user opens them', () => {
  assert.match(rules, /\/apply[^\n]*(채우|제출)[^\n]*(마세요|않)/, 'never fills the application form');
  assert.match(rules, /\/recover[^\n]*(메일 주소|이메일)[^\n]*(직접|본인)/, 'the user types the email on /recover themselves');
  const link = rules.split('\n- ').find((r) => r.includes('/invite/') && r.includes('/l/'));
  assert.ok(link, 'one rule names both /l/ and the old /invite/ links');
  assert.match(link, /열지/);
  assert.match(link, /POST/);
  assert.match(link, /붙여[^\n]*(달라|넣으라)/, 'does not ask the user to paste the link');
  assert.match(link, /브라우저[^\n]*직접|직접[^\n]*브라우저/, 'the user opens it in their own browser');
  assert.match(text.split('## 사람이 보고 있다면')[1].split('\n## ')[0], /\/apply/, 'the human section tells where to apply');
});

test('the errors section gives the 403 reasons (permission, consent needed, suspended, key taken) and the notice field', () => {
  const s = section('오류와 대처');
  const e403 = s.split('\n- ').filter((l) => /^403/.test(l)).join('\n');
  assert.match(e403, /동의[^\n]*(메일로 받은|동의 링크)[^\n]*동의/, 'consent: agree from the mailed link');
  assert.match(e403, /정지[^\n]*운영자/, 'suspended: contact the operator');
  assert.match(e403, /권한/, 'the permission 403 is still explained');
  assert.match(e403, /"이미 다른 사용자에게 등록되어 있습니다"[^\n]*다른 키로 다시 해 보지 말고[^\n]*운영자에게 문의/, 'key taken: no retry with other keys, contact the operator');
  assert.ok(s.split('\n- ').filter((l) => /^503/.test(l)).every((l) => /^503: 키움이 답하지 않았습니다/.test(l)), 'the relay answers 503 only when Kiwoom did not answer');
  assert.doesNotMatch(text, /겹쳐|키 다시 넣기/, 'no stopped-for-overlap rule or re-key link anywhere in the guide');
  assert.match(s, /notice[^\n]*그대로/, 'the notice text is told as it is');
  assert.match(reference, /notice/, 'the reference documents the notice field');
});

test('the order section says Kiwoom allows one realtime connection per app key, and what that means for waiting', () => {
  const orders = usage.split('\n### 주문')[1].split('\n### ')[0];
  assert.match(orders, /키움은 앱 키 하나에 실시간 접속 하나만 허용합니다\. 같은 앱 키로 다른 프로그램이 실시간 접속 중이면 체결을 기다리는 동안 그 접속이 끊기고, 반대로 그 프로그램이 접속하면 이쪽은 조회로 확인합니다\./);
});

test('the recent additions do not tell users to re-download kiwoom_gw.py for something the server does (condition changes)', () => {
  const s = section('최근 추가 (2026-12-11)');
  for (const line of s.split('\n')) {
    assert.ok(!(/changes/.test(line) && /다시 받/.test(line)), `changes is not a re-download item: ${line}`);
  }
  assert.match(s, /changes[^\n]*서버/, 'says changes comes from the server');
  assert.match(s, /다시 받[^\n]*(notice|403|503)|(notice|403|503)[^\n]*다시 받/, 'the client printing notice and 403/503 messages is a real re-download item');
});

test('README lists the new env vars with a meaning, and points to the operator steps in docs/deploy.md', () => {
  const readme = repoFile('README.md');
  for (const name of ['EMAIL_ACCOUNT_ID', 'EMAIL_API_TOKEN', 'EMAIL_FROM', 'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'OPERATOR_CONTACT',
    'MAIL_DAILY_CONFIRM', 'MAIL_DAILY_RECOVER', 'MAIL_DAILY_ADMIN', 'MAIL_MONTHLY']) {
    assert.match(readme, new RegExp(`\\| \`${name}\`[^\\n]*\\|[^\\n]+\\|`), `README table row for ${name}`);
  }
  for (const [name, d] of [['MAIL_DAILY_CONFIRM', '50'], ['MAIL_DAILY_RECOVER', '20'], ['MAIL_DAILY_ADMIN', '30'], ['MAIL_MONTHLY', '2700']]) {
    assert.match(readme, new RegExp(`\\| \`${name}\`[^\\n]*기본 ${d}`), `${name} shows its default ${d}`);
  }
  assert.match(readme, /\/apply/);
  assert.match(readme, /docs\/deploy\.md[^\n]*(신청|운영자 설정|공개 신청)|(신청|운영자 설정|공개 신청)[^\n]*docs\/deploy\.md/);
});

test('docs/deploy.md: backup first, the operator steps in order, a live-check list, secrets only in pm2 config', () => {
  const deploy = repoFile('docs/deploy.md');
  assert.match(deploy, /백업[^\n]*data\/users\.json|data\/users\.json[^\n]*백업/);
  const order = ['SPF', 'EMAIL_ACCOUNT_ID', 'TURNSTILE_SITE_KEY', 'OPERATOR_CONTACT', 'Email Routing', '/admin', '신청 받기 켜기']
    .map((k) => {
      const i = deploy.indexOf(k, deploy.indexOf('공개 신청 열기'));
      assert.ok(i >= 0, `operator steps mention ${k}`);
      return i;
    });
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'operator steps come in this order');
  assert.match(deploy, /DKIM/);
  assert.match(deploy, /Email Sending/);
  assert.match(deploy, /실제 브라우저|브라우저로[^\n]*\/apply/);
  assert.match(deploy, /Turnstile[^\n]*(CSP|위젯)/);
  assert.match(deploy, /src\/notice\.ts/);
  assert.match(deploy, /본인[^\n]*(메일|주소)[^\n]*(시험|테스트)|시험 신청|테스트 신청/);
  assert.match(deploy, /pm2[^\n]*(비밀|값)[^\n]*(저장소|채팅)|(저장소|채팅)[^\n]*pm2/, 'secrets only in the pm2 config, not the repo or chat');
});

test('docs/deploy.md: the first deploy, then the users.json wipe, then the operator re-created; the key dispute steps; the update steps in order', () => {
  const deploy = repoFile('docs/deploy.md');
  const s7 = deploy.split('## 7.')[1].split('\n## ')[0];
  assert.match(s7, /처음 배포한 직후 `data\/users\.json` 을 지우고/, 'delete users.json right after the first deploy');
  assert.match(s7, /예전 사용자는 옮기지 않습니다/);
  const deployAt = s7.indexOf('bash ~/cloudshell-deploy.sh');
  const wipe = "bash ~/kiwoom_vm.sh '. ~/.nvm/nvm.sh; pm2 stop kiwoom-gw && rm -f ~/kiwoom-gw/data/users.json && pm2 restart kiwoom-gw'";
  const wipeAt = s7.indexOf(wipe);
  const recreateAt = s7.search(/사용자 추가 → 초대 링크 만들기 → [^\n]*키움 키를 넣고 고지에 동의 → [^\n]*통합 키를 AI 에이전트/);
  assert.ok(deployAt >= 0 && wipeAt >= 0 && recreateAt >= 0, 'deploy, wipe and re-create are all there');
  assert.ok(deployAt < wipeAt && wipeAt < recreateAt, 'deploy first (users.json still there), then stop-delete-restart in one command, then re-create the operator');
  assert.match(s7, /\*\*데이터를 반드시 백업\*\*/, 'the backup is required');
  assert.match(s7, /새 빌드는 처음 읽을 때 파일을 새 모양으로 바꿔 씁니다/, 'the new build rewrites the old file on first load');
  assert.match(s7, /되돌아가면 1번의 백업으로 `data\/users\.json` 을 되돌립니다/, 'after a rollback, restore users.json from the step-1 backup');
  assert.doesNotMatch(s7, /되돌릴 것이 없습니다/);
  assert.match(s7, /같은 키를 묶은 사용자들은[^\n]*그대로 쓰게 됩니다[^\n]*처음 묶을 때만/, 'not wiping keeps old shared keys working');
  assert.match(s7, /메모리의 사용자를 파일에 다시 써 넣지 못하게 먼저 멈춥니다/, 'why it stops before deleting');
  assert.doesNotMatch(s7, /pm2 reload/, 'does not rely on reload starting a stopped app');
  const dispute = deploy.split('## 키 다툼')[1].split('\n## ')[0];
  assert.match(dispute, /403/);
  assert.match(dispute, /아무도 멈추지 않습니다/);
  assert.match(dispute, /\*\*삭제\*\*하거나 \*\*정지한 뒤 키 묶음 해제\*\*/, 'delete, or suspend then unpin');
  assert.match(dispute, /\*\*키 묶음 해제만 하면\*\*[^\n]*다시 묶습니다/, 'unpin alone lets them re-bind');

  const update = deploy.split('## 업데이트')[1].split('\n## ')[0];
  const steps = [...update.matchAll(/^(\d)\. (.*)$/gm)].map((m) => m[2]);
  assert.match(steps[0], /백업/, 'the backup comes first');
  const at = (re: RegExp) => steps.findIndex((s) => re.test(s));
  assert.ok(at(/pack\.sh/) < at(/ecosystem\.config\.cjs/) && at(/ecosystem\.config\.cjs/) < at(/cloudshell-deploy/), steps.join(' | '));
  assert.doesNotMatch(update, /\d번 전에/, 'no step says to do it before an earlier-numbered one');
});

test('the example pm2 config has the new settings as empty placeholders with Korean comments', () => {
  const example = repoFile('deploy/ecosystem.config.cjs.example');
  for (const name of ['EMAIL_ACCOUNT_ID', 'EMAIL_API_TOKEN', 'EMAIL_FROM', 'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'OPERATOR_CONTACT']) {
    assert.match(example, new RegExp(`${name}: '',\\s*//[^\\n]*[가-힣]`), `${name} is an empty placeholder with a comment`);
  }
});

test('a fresh install: the example config passes check_config once make_config has filled it in', () => {
  // vm-install.sh 의 make_config 가 하는 sed 치환을 그대로 읽어 같은 순서로 적용한다 (스크립트와 어긋나지 않게)
  const script = repoFile('deploy/vm-install.sh');
  const makeConfig = script.split('make_config() {')[1].split('\n}')[0];
  const subs = [...makeConfig.matchAll(/-e "s#(.+?)#(.*?)#"/g)];
  assert.equal(subs.length, 5, 'make_config replaces five values');
  const env: Record<string, string> = { PUBLIC_ORIGIN: 'https://gw.test', SERVER_IP: '192.0.2.10' };
  let config = repoFile('deploy/ecosystem.config.cjs.example');
  for (const [, pattern, replacement] of subs) {
    const value = replacement.replace(/\$(\w+)/g, (_, name: string) => env[name]);
    // sed 는 줄마다 첫 일치 하나: '.*' 는 그 줄 안에서만 늘어난다 (JS 의 . 도 줄바꿈을 넘지 않는다)
    config = config.replace(new RegExp(pattern, 'g'), () => value);
  }
  assert.ok(config.includes("PUBLIC_ORIGIN: 'https://gw.test'"), 'the substitutions applied');
  // check_config 는 설정 파일에 '<' 가 하나라도 있으면 설치를 멈춘다
  const left = config.split('\n').filter((line) => line.includes('<'));
  assert.deepEqual(left, [], 'no "<" left for check_config to stop on');
});

test('the docs carry placeholders only: no real address, domain or IP', () => {
  for (const f of ['README.md', 'docs/deploy.md', 'deploy/ecosystem.config.cjs.example']) {
    const body = repoFile(f);
    assert.doesNotMatch(body, /[\w.+-]+@(?!<)[\w-]+\.[A-Za-z]{2,}/, `${f} has no real email address`);
    assert.doesNotMatch(body, /\b(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, `${f} has no IP address`);
  }
  assert.match(repoFile('docs/deploy.md'), /support@<도메인>/);
});

test('step 6 warns that swapping the app key and secret fields makes Kiwoom refuse, and the link stays usable', () => {
  const step6 = text.split('### 6단계.')[1].split('\n### ')[0];
  assert.ok(step6.includes('앱 키와 시크릿 키 칸을 서로 바꿔 넣으면'), 'names the swap');
  assert.ok(step6.includes('키움에서 이 키를 확인하지 못했습니다'), 'quotes what the page shows');
  assert.ok(step6.includes('링크는 그대로 남아'), 'the link can be used again');
});

test('step 1 is the application: the user applies at /apply, confirms the mail, waits for approval and prepares the Kiwoom key meanwhile', () => {
  const setup = text.split('## 1. 처음 준비')[1].split('\n## ')[0];
  const first = setup.indexOf('### 1단계.');
  assert.ok(first >= 0 && first < setup.indexOf('### 2단계.'), 'step 1 comes first');
  const step1 = setup.split('### 1단계.')[1].split('\n### ')[0];
  assert.ok(step1.startsWith(' 사용 신청'), 'step 1 is the application');
  assert.ok(step1.includes('https://gw.test/apply'), 'names /apply');
  assert.match(step1, /채우거나 제출하지/, 'the AI does not fill the form');
  assert.match(step1, /확인 메일/, 'the confirmation mail');
  assert.match(step1, /승인/, 'the operator approves');
  assert.match(step1, /기다리는 동안[^\n]*2~4단계/, 'prepare the Kiwoom key while waiting');
  assert.ok(step1.includes('지금은 신청을 받지 않습니다'), 'what a closed /apply looks like');
  assert.ok(setup.includes('### 2단계. 키움증권 계좌와 키움 ID'), 'the Kiwoom account is step 2');
  assert.ok(setup.includes('신청서에서 고른 모드'), 'the key matches the mode chosen on the form');
  assert.ok(!/5단계의 초대 화면|2단계의 키|3단계의 IP|5단계를 다시|5단계부터/.test(setup), 'no stale step references');
});

// ── 쓸 수 있는 AI 에이전트 (2026-12-13) ─────────────────────

test('the guide lists the agents to use: Muse and Grok Bot, any other agent that meets the same bar, and Pickle as not recommended', () => {
  const s = text.split('## 쓸 수 있는 AI 에이전트')[1].split('\n## ')[0];
  assert.match(s, /채팅이 아닌 가려진 입력 화면/, 'bar 1: a masked input outside the chat');
  assert.match(s, /AI 모델에게 보여 주지 않/, 'bar 2: the model never sees the value');
  assert.match(s, /환경 변수 KIWOOM_GW_CREDENTIAL 로 넘길 수/, 'bar 3: the value reaches kiwoom_gw.py as the env var');
  const item = (name: string) => s.split('\n- ').find((l) => l.startsWith(name)) ?? '';
  assert.match(item('Muse'), /kiwoom-gw/);
  assert.match(item('Muse'), /gw\.test 전용/);
  assert.match(item('Grok Bot'), /secure secret card/);
  assert.match(item('Grok Bot'), /KIWOOM_GW_CREDENTIAL/);
  assert.match(item('Grok Bot'), /모든 Bot/, 'warns that every Bot on the account shares the secret');
  assert.match(item('Grok Bot'), /제3자 문서[^\n]*xAI 문서에는[^\n]*나와 있지 않/, 'the env var export is marked as unconfirmed');
  assert.match(item('Grok Bot'), /새 대화/, 'a chat started before saving may not see the secret');
  assert.match(item('피클'), /도움말에 나와 있지 않습니다/, 'absence is stated as what the help pages show');
  assert.match(item('그 밖의'), /같은 방식으로 쓸 수 있습니다/);
  assert.match(item('피클'), /권장하지 않습니다/);
  assert.match(item('피클'), /2026-12-13 공개 도움말 기준/, 'dated, not a permanent fact');
  assert.match(item('피클'), /채팅에 키를 넣어야/);
  assert.ok(text.indexOf('## 쓸 수 있는 AI 에이전트') < text.indexOf('## AI 가 지킬 것'), 'before the rules');
});

test('an agent without a secure input stops instead of taking the key in chat, and never prints the credential', () => {
  const stop = rules.split('\n- ').find((r) => r.includes('보안 저장소 입력 화면이 없'));
  assert.ok(stop, 'a rule for agents without a secure input');
  assert.match(stop, /진행하지 마세요/);
  assert.match(stop, /채팅으로 받지 마세요/);
  assert.match(rules, /KIWOOM_GW_CREDENTIAL[^\n]*출력하지 마세요[^\n]*echo/, 'never print the env var');
  const s7 = text.split('### 7단계')[1].split('\n### ')[0];
  assert.match(s7, /저장한 직후[^\n]*종료 코드 2[^\n]*\n[^\n]*다시 띄우지 말고[^\n]*새 대화/, 'right after saving, exit 2 means a new chat, not the input again (the link is spent)');
});

test('the title, the human section and the setup steps speak of the AI agent, not only Muse', () => {
  assert.match(text.split('\n')[0], /AI 에이전트/);
  const human = text.split('## 사람이 보고 있다면')[1].split('\n## ')[0];
  assert.match(human, /Muse, Grok Bot/);
  assert.doesNotMatch(text.split('## 1. 처음 준비')[1].split('\n## ')[0], /Muse 에게|Muse 채팅|Muse 로 쓸|Muse 에 열려/);
});

test('README: Muse and Grok Bot both work, any agent with a secure store may be used, Pickle is not recommended', () => {
  const readme = repoFile('README.md');
  assert.match(readme.split('\n')[0], /Muse[^\n]*Grok Bot/);
  const s = readme.split('### 쓸 수 있는 AI 에이전트')[1].split('\n### ')[0];
  assert.match(s, /Muse/);
  assert.match(s, /Grok Bot/);
  assert.match(s, /KIWOOM_GW_CREDENTIAL/);
  assert.match(s, /피클[^\n]*권장하지 않습니다/);
  assert.match(readme, /키움증권[^\n]*Meta[^\n]*xAI[^\n]*관계가 없는/);
});

test('README says the app key fingerprint (SHA-256) is stored, not that nothing is stored', () => {
  const readme = repoFile('README.md');
  assert.match(readme, /앱 키의 지문\(SHA-256 해시\)/);
  assert.ok(!readme.includes('중계 서버는 키를 저장하지 않습니다.'));
  assert.ok(!readme.includes('중계 서버는 키움 키를 저장하지 않습니다.'));
});
