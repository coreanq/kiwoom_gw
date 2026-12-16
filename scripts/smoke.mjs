#!/usr/bin/env node
/**
 * VM 에서 돌리는 확인 스크립트 (키움증권 사용자 전용. 토스증권 사용자는 docs/deploy.md 의 "토스를 켜는 빌드" 대로 확인).
 * 키·토큰은 환경 변수로만 받고 화면에 찍지 않는다.
 *
 *   (
 *   read -rsp 'GW_TOKEN: ' GW_TOKEN; echo; export GW_TOKEN
 *   read -rsp 'KIWOOM_APP_KEY: ' KIWOOM_APP_KEY; echo; export KIWOOM_APP_KEY
 *   read -rsp 'KIWOOM_SECRET_KEY: ' KIWOOM_SECRET_KEY; echo; export KIWOOM_SECRET_KEY
 *   node scripts/smoke.mjs                # 조회 + 주문 미리보기만 (주문은 안 나감)
 *   node scripts/smoke.mjs --mock-order   # 모의투자 계정일 때만 1주 시장가 매수까지
 *   )
 *
 * 괄호까지 함께 실행한다: 키가 셸에 남으면 나중에 실행하는 pm2 가 제 목록 파일에 적을 수 있다.
 */

const BASE = (process.env.GW_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
const CODE = process.env.CODE ?? '005930';
// 비밀 값은 한 값으로만 보낸다: Bearer <접속 토큰>.<키움 앱 키>.<키움 시크릿 키>
const headers = {
  authorization: `Bearer ${process.env.GW_TOKEN ?? ''}.${process.env.KIWOOM_APP_KEY ?? ''}.${process.env.KIWOOM_SECRET_KEY ?? ''}`,
  'content-type': 'application/json',
};

let failed = false;

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  const mark = res.ok ? 'OK  ' : 'FAIL';
  if (!res.ok) failed = true;
  console.log(`${mark} ${method} ${path} → ${res.status}${json.error ? `  ${json.error}` : ''}`);
  return { ok: res.ok, json };
}

for (const name of ['GW_TOKEN', 'KIWOOM_APP_KEY', 'KIWOOM_SECRET_KEY']) {
  if (!process.env[name]) {
    console.error(`환경 변수 ${name} 가 없습니다.`);
    process.exit(2);
  }
}

const me = await call('GET', '/api/me');
if (!me.ok) process.exit(1);
const { mode, permissions } = me.json;
console.log(`     사용자 ${me.json.name} · ${mode === 'mock' ? '모의투자' : '실전투자'} · 권한 ${permissions.join(', ')}`);

if (permissions.includes('info')) {
  const r = await call('GET', `/api/stocks/${CODE}`);
  if (r.ok) console.log(`     ${r.json.name} 현재가 ${r.json.price}`);
}
if (permissions.includes('balance')) {
  const r = await call('GET', '/api/balance');
  if (r.ok) console.log(`     추정예탁자산 ${r.json.totals.estimatedAssets} · 보유 ${r.json.holdings.length}종목`);
}
if (permissions.includes('buy')) {
  const r = await call('POST', '/api/orders/buy', { code: CODE, qty: 1, type: 'market' });
  if (r.ok && r.json.preview !== true) {
    console.log('FAIL 미리보기인데 주문이 나간 것 같습니다');
    failed = true;
  }
  if (process.argv.includes('--mock-order')) {
    if (mode !== 'mock') {
      console.log('SKIP 실전 계정이라 --mock-order 를 무시합니다');
    } else {
      const o = await call('POST', '/api/orders/buy', { code: CODE, qty: 1, type: 'market', confirm: true });
      console.log(`     결과 ${o.json.outcome ?? '-'} 주문번호 ${o.json.orderNo ?? '-'}`);
    }
  }
}
if (permissions.includes('condition')) {
  const r = await call('GET', '/api/conditions');
  const first = r.ok ? r.json.conditions[0] : undefined;
  if (first) {
    const s = await call('POST', `/api/conditions/${first.seq}/search`);
    if (s.ok) console.log(`     조건식 "${first.name}" → ${s.json.items.length}종목`);
  } else if (r.ok) {
    console.log('     조건식이 없습니다 (영웅문4에서 만들어야 합니다)');
  }
}

process.exit(failed ? 1 : 0);
