/**
 * HTTP 라우팅
 *  /api/*    Muse 가 부르는 곳 (Bearer 접속토큰.앱키.시크릿 한 값)
 *  /kiwoom_gw.py  Muse 가 그대로 내려받아 쓰는 파이썬 클라이언트
 *  /admin/*  운영자 관리 페이지 (Cloudflare Access 로그인 필수, 없으면 닫힘)
 *  /invite/* 일회용 초대 링크
 */

import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { authenticate, AuthError, keyFingerprint, requireAnyPermission, requirePermission, type KiwoomCreds } from './auth.ts';
import { fillsOn, history, journal, realizedPnl, todayPnl } from './account-history.ts';
import type { OrderLog } from './audit.ts';
import { clientScript } from './client-script.ts';
import { guideText } from './guide.ts';
import { KiwoomError, type KiwoomClient } from './kiwoom/client.ts';
import {
  accountNumbers, amendOrder, available, balance, cash, ConditionMemory, conditionList, conditionSearch, dateParam, filledOrders, INDEX_CHART_PERIODS, indexChart, indexInfo,
  InputError, kstDate, openOrders, orderbook, orderStatus, parseAmend, parseAvailable, parseChartQuery, parseCode, parseIndexCode, parseOrder, parseOrderNo,
  parseSearchQuery, parseSeq, placeOrder, searchStocks, STOCK_CHART_PERIODS, stockChart, stockInfo, StockList, stockProfile, type Ctx,
  type FillWaitTiming, type OrderTools, cancelReservation, parseReservation, parseReserveCancel, placeReservation, realtimeProbe, reservations,
} from './operations.ts';
import {
  afterHours, credit, etf, etfList, marketInvestors, news, newsDetail, parseNewsId, parseSectorCode, parseThemeCode, rankings, sectorInvestors,
  sectors, sectorStocks, shortSelling, stockInvestors, stockInvestorsTotal, strength, theme, themes,
} from './market-data.ts';
import { adminPage, inviteCreatedPage, invitePromptPage, inviteRevealPage, messagePage } from './pages.ts';
import { PERMISSIONS, type Mode, type Permission, type Store, type User } from './store.ts';
import { TrGate } from './tr-gate.ts';

export interface AdminOptions {
  /** Access JWT 를 검증해 관리자 이메일을 돌려준다. 실패·미설정이면 null */
  verify: (jwt: string | undefined) => Promise<string | null>;
}

export interface SiteOptions {
  /** 외부 주소 (예: https://kiwoom-gw.example.com). 관리 POST 의 Origin 검사와 안내문에 쓴다 */
  publicOrigin: string;
  /** 사용자가 키움에 등록할 서버 IP */
  serverIp: string;
}

export interface Deps {
  store: Store;
  client: KiwoomClient;
  orderLog: OrderLog;
  admin: AdminOptions;
  site: SiteOptions;
  /** 지금 시각(ms). 테스트에서 바꿔 끼운다 (기본 Date.now) */
  now?: () => number;
  /** 매수·매도 접수 뒤 체결을 확인하기 전 기다리는 시간(ms) 목록. 길이 = 확인 횟수. 테스트에서는 0 */
  fillCheckWaitsMs?: number[];
  /** waitSec 를 준 매수·매도의 실시간 체결 대기 시간. 테스트에서 줄인다 (기본 FILL_WAIT_TIMING) */
  fillWaitTiming?: Partial<FillWaitTiming>;
  /** 초당 1회 한도 TR(뉴스·예약주문 조회)을 같은 사용자가 연달아 부를 때 띄우는 간격(ms). 테스트에서는 0 */
  slowTrGapMs?: number;
  /** 실시간 확인에서 두 번째 접속 뒤 첫 접속을 지켜보는 시간(ms). 기본 3초 */
  probeWaitMs?: number;
}

type Env = { Variables: { user: User; creds: KiwoomCreds; adminEmail: string } };

/** 관리·초대 HTML 응답 공통 헤더 */
const PAGE_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  // same-origin: 다른 사이트로는 주소(초대 링크 등)를 보내지 않는다. no-referrer 로 하면 브라우저가
  // POST 의 Origin 을 "null" 로 보내서, 관리 화면 자기 폼까지 아래 Origin 검사에 막힌다.
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function page(c: Context, html: string, status: 200 | 400 | 403 | 404 | 410 = 200) {
  return c.html(html, status, PAGE_HEADERS);
}

function formValues(v: unknown): string[] {
  return (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String);
}

function parseUserForm(form: Record<string, unknown>): { name: string; mode: Mode; permissions: Permission[] } {
  const name = String(form.name ?? '').trim().slice(0, 40);
  if (!name) throw new InputError('이름을 입력하세요.');
  const mode: Mode = form.mode === 'real' ? 'real' : 'mock';
  const picked = new Set(formValues(form.perm));
  return { name, mode, permissions: PERMISSIONS.filter((p) => picked.has(p)) };
}

/** 초대 화면에서 받은 키움 키 두 개를 검사한다. 통합 키(토큰.앱키.시크릿)를 만드는 데만 쓰고 저장하지 않는다 */
function parseKiwoomKeys(form: Record<string, unknown>): { appKey: string; secretKey: string } | { error: string } {
  const appKey = String(form.appKey ?? '').trim();
  const secretKey = String(form.secretKey ?? '').trim();
  if (!appKey || !secretKey) return { error: '키움 앱 키와 시크릿 키를 모두 넣으세요.' };
  // 통합 키는 점(.)으로 나누므로 키 안에 점이나 공백이 있으면 안 된다
  if (![appKey, secretKey].every((k) => /^[!-~]{1,200}$/.test(k) && !k.includes('.'))) {
    return { error: '키에 공백이나 점(.)이 들어 있습니다. 키움 포털에서 복사한 값을 그대로 넣었는지 확인하세요.' };
  }
  return { appKey, secretKey };
}

const LAST_USED_WRITE_MS = 60_000;

/** 매수·매도 접수 뒤 체결 확인: 보낸 뒤 약 0.3초, 1초, 2.5초에 한 번씩 */
const FILL_CHECK_WAITS_MS = [300, 700, 1500];

/**
 * 매수·매도 waitSec: 실시간 접속 준비 3초까지, waitSec 1 = 1초, 접속이 끊기면 2초마다 조회.
 * 준비·주문·기다림 전체를 요청을 받은 때부터 40초 안에 끝낸다 (그 뒤 조회 한 번까지 클라이언트 시간 제한 60초보다 짧게)
 */
const FILL_WAIT_TIMING: FillWaitTiming = { setupMs: 3000, secondMs: 1000, pollMs: 2000, budgetMs: 40_000 };

/** 초당 1회 한도 TR 사이 간격. 키움 한도보다 조금 넉넉히 */
const SLOW_TR_GAP_MS = 1100;

/** 공개 이미지 (assets/ 폴더, 이름이 목록에 있는 것만) */
const IMAGES = new Map([
  ['kiwoom-simple-auth-qr.png', 'image/png'],
  ['kiwoom-simple-auth-qr-normal.jpg', 'image/jpeg'],
]);
const ASSET_DIR = new URL('../assets/', import.meta.url);

export function createApp(deps: Deps) {
  const { store, client, orderLog } = deps;
  const now = deps.now ?? Date.now;
  const stockList = new StockList(now);
  const orderTools: OrderTools = {
    log: orderLog, now, fillWaitsMs: deps.fillCheckWaitsMs ?? FILL_CHECK_WAITS_MS,
    fillWait: { ...FILL_WAIT_TIMING, ...deps.fillWaitTiming }, recentOrders: new Map(),
  };
  const conditionMemory = new ConditionMemory(now);
  const slowTrs = new TrGate(deps.slowTrGapMs ?? SLOW_TR_GAP_MS);
  const app = new Hono<Env>();

  app.get('/health', (c) => c.json({ ok: true }));

  // 루트도 같은 사용법: Muse 는 도메인만 알면 여기서 읽는다
  app.get('/', (c) => c.text(guideText(deps.site.publicOrigin)));
  app.get('/guide', (c) => c.text(guideText(deps.site.publicOrigin)));
  // 에이전트가 호출 코드를 직접 짜지 않도록 미리 만든 클라이언트
  app.get('/kiwoom_gw.py', (c) => c.text(clientScript(deps.site.publicOrigin)));
  // 가이드·초대 화면의 화면 캡처 (Muse 가 사용자에게 보여 줄 수 있음)
  app.get('/img/:name', (c) => {
    const name = c.req.param('name');
    const type = IMAGES.get(name);
    if (!type) return c.json({ error: '없는 주소입니다.' }, 404);
    return c.body(readFileSync(new URL(name, ASSET_DIR)), 200, { 'content-type': type, 'cache-control': 'public, max-age=86400' });
  });

  // ── /admin (Cloudflare Access 로그인 + 같은 출처 POST 만) ──
  const adminGate = async (c: Context<Env>, next: () => Promise<void>) => {
    const email = await deps.admin.verify(c.req.header('cf-access-jwt-assertion'));
    if (!email) return page(c, messagePage('접근 거부', '관리자 로그인이 확인되지 않았습니다.'), 403);
    if (c.req.method === 'POST' && c.req.header('origin') !== new URL(deps.site.publicOrigin).origin) {
      return page(c, messagePage('접근 거부', '다른 사이트에서 보낸 요청은 받지 않습니다.'), 403);
    }
    c.set('adminEmail', email);
    await next();
  };
  app.use('/admin', adminGate);
  app.use('/admin/*', adminGate);

  const back = (c: Context) => c.redirect('/admin', 303);
  const userOr404 = (id: string) => {
    const u = store.getUser(id);
    if (!u) throw new InputError('없는 사용자입니다.');
    return u;
  };

  app.get('/admin', (c) => page(c, adminPage(c.get('adminEmail'), store.listUsers(), orderLog.recent(100))));

  app.post('/admin/users', async (c) => {
    store.createUser(parseUserForm(await c.req.parseBody({ all: true })));
    return back(c);
  });

  app.post('/admin/users/:id', async (c) => {
    const u = userOr404(c.req.param('id'));
    store.updateUser(u.id, parseUserForm(await c.req.parseBody({ all: true })));
    return back(c);
  });

  app.post('/admin/users/:id/invite', (c) => {
    const u = userOr404(c.req.param('id'));
    const code = store.createInvite(u.id);
    return page(c, inviteCreatedPage(u, `${deps.site.publicOrigin}/invite/${code}`));
  });

  app.post('/admin/users/:id/suspend', (c) => {
    const u = userOr404(c.req.param('id'));
    store.updateUser(u.id, { status: 'suspended' });
    client.dropUser(u.id);
    return back(c);
  });

  app.post('/admin/users/:id/resume', (c) => {
    store.updateUser(userOr404(c.req.param('id')).id, { status: 'active' });
    return back(c);
  });

  app.post('/admin/users/:id/unpin', (c) => {
    const u = userOr404(c.req.param('id'));
    store.updateUser(u.id, { keyPin: null });
    client.dropUser(u.id);
    return back(c);
  });

  app.post('/admin/users/:id/delete', (c) => {
    const u = userOr404(c.req.param('id'));
    store.deleteUser(u.id);
    client.dropUser(u.id);
    return back(c);
  });

  // ── /invite (GET 은 보기만, POST 에서 소비) ──────────────
  const inviteGone = '만료됐거나 이미 사용된 링크입니다. 운영자에게 새 링크를 요청하세요.';

  app.get('/invite/:code', (c) => {
    const found = store.peekInvite(c.req.param('code'));
    return found ? page(c, invitePromptPage(found.user, deps.site.serverIp)) : page(c, messagePage('초대 링크', inviteGone), 404);
  });

  app.post('/invite/:code', async (c) => {
    const code = c.req.param('code');
    const found = store.peekInvite(code);
    if (!found) return page(c, messagePage('초대 링크', inviteGone), 410);
    // 키가 틀리면 링크를 쓰지 않고 다시 입력받는다
    const keys = parseKiwoomKeys(await c.req.parseBody().catch(() => ({})));
    if ('error' in keys) return page(c, invitePromptPage(found.user, deps.site.serverIp, keys.error), 400);
    const redeemed = store.redeemInvite(code);
    if (!redeemed) return page(c, messagePage('초대 링크', inviteGone), 410);
    client.dropUser(redeemed.user.id);
    const combinedKey = `${redeemed.token}.${keys.appKey}.${keys.secretKey}`;
    return page(c, inviteRevealPage(redeemed.user, combinedKey, deps.site.publicOrigin, deps.site.serverIp));
  });

  // ── /api ─────────────────────────────────────────────
  const api = new Hono<Env>();

  api.use('*', async (c, next) => {
    const { user, creds } = authenticate(store, c.req.raw.headers);
    const last = user.lastUsedAt ? Date.parse(user.lastUsedAt) : 0;
    if (Date.now() - last > LAST_USED_WRITE_MS) store.updateUser(user.id, { lastUsedAt: new Date().toISOString() });
    c.set('user', user);
    c.set('creds', creds);
    try {
      await next();
    } finally {
      // 아직 안 묶였고, 이번 요청에서 키움이 이 키로 토큰을 내줬으면 묶는다
      if (store.getUser(user.id)?.keyPin === null && client.hasToken(user.id, user.mode, creds)) {
        store.updateUser(user.id, { keyPin: keyFingerprint(creds.appKey) });
      }
    }
  });

  const ctx = (c: { get: (k: 'user' | 'creds') => unknown }): Ctx => ({
    client,
    user: c.get('user') as User,
    creds: c.get('creds') as KiwoomCreds,
  });

  api.get('/me', async (c) => {
    const u = c.get('user');
    // 계좌번호는 키움에 묻는다. 키움이 거절해도 me 는 접속 토큰 확인용이라 200 으로 이유와 함께 답한다
    try {
      const accounts = await accountNumbers(ctx(c));
      return c.json({ name: u.name, mode: u.mode, permissions: u.permissions, accounts: accounts.length > 0 ? accounts : null });
    } catch (err) {
      if (!(err instanceof KiwoomError)) throw err;
      return c.json({ name: u.name, mode: u.mode, permissions: u.permissions, accounts: null, accountsError: err.message });
    }
  });

  // /stocks/:code 보다 먼저 둔다 ("search" 가 종목코드로 읽히지 않게)
  api.get('/stocks/search', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await searchStocks(ctx(c), stockList, parseSearchQuery(c.req.query('q'))));
  });

  api.get('/stocks/:code', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await stockInfo(ctx(c), parseCode(c.req.param('code'))));
  });

  api.get('/stocks/:code/chart', async (c) => {
    requirePermission(c.get('user'), 'info');
    const code = parseCode(c.req.param('code'));
    const q = parseChartQuery(c.req.query(), STOCK_CHART_PERIODS, kstDate(now()));
    return c.json(await stockChart(ctx(c), code, q));
  });

  api.get('/stocks/:code/orderbook', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await orderbook(ctx(c), parseCode(c.req.param('code'))));
  });

  api.get('/stocks/:code/profile', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await stockProfile(ctx(c), parseCode(c.req.param('code'))));
  });

  api.get('/stocks/:code/investors', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await stockInvestors(ctx(c), parseCode(c.req.param('code')), c.req.query(), kstDate(now())));
  });

  api.get('/stocks/:code/investors/total', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await stockInvestorsTotal(ctx(c), parseCode(c.req.param('code')), c.req.query(), kstDate(now())));
  });

  api.get('/stocks/:code/strength', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await strength(ctx(c), parseCode(c.req.param('code')), c.req.query()));
  });

  api.get('/stocks/:code/after-hours', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await afterHours(ctx(c), parseCode(c.req.param('code'))));
  });

  api.get('/stocks/:code/short', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await shortSelling(ctx(c), parseCode(c.req.param('code')), c.req.query(), now()));
  });

  api.get('/stocks/:code/credit', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await credit(ctx(c), parseCode(c.req.param('code')), c.req.query(), kstDate(now())));
  });

  api.get('/market/investors', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await marketInvestors(ctx(c), c.req.query()));
  });

  api.get('/rankings/:kind', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await rankings(ctx(c), c.req.param('kind'), c.req.query()));
  });

  api.get('/themes', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await themes(ctx(c), c.req.query()));
  });

  api.get('/themes/:code', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await theme(ctx(c), parseThemeCode(c.req.param('code')), c.req.query()));
  });

  api.get('/sectors', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await sectors(ctx(c), c.req.query()));
  });

  api.get('/sectors/investors', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await sectorInvestors(ctx(c), c.req.query()));
  });

  api.get('/sectors/:code/stocks', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await sectorStocks(ctx(c), parseSectorCode(c.req.param('code')), c.req.query()));
  });

  api.get('/etf/:code', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await etf(ctx(c), parseCode(c.req.param('code')), c.req.query()));
  });

  api.get('/etfs', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await etfList(ctx(c), c.req.query()));
  });

  api.get('/news', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await news(ctx(c), slowTrs, c.req.query()));
  });

  api.get('/news/:id', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await newsDetail(ctx(c), slowTrs, parseNewsId(c.req.param('id'))));
  });

  api.get('/index/:code', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await indexInfo(ctx(c), parseIndexCode(c.req.param('code'))));
  });

  api.get('/index/:code/chart', async (c) => {
    requirePermission(c.get('user'), 'info');
    const code = parseIndexCode(c.req.param('code'));
    const q = parseChartQuery(c.req.query(), INDEX_CHART_PERIODS, kstDate(now()));
    return c.json(await indexChart(ctx(c), code, q));
  });

  api.get('/balance', async (c) => {
    requirePermission(c.get('user'), 'balance');
    return c.json(await balance(ctx(c)));
  });

  api.get('/cash', async (c) => {
    requirePermission(c.get('user'), 'balance');
    return c.json(await cash(ctx(c)));
  });

  api.get('/history', async (c) => {
    requirePermission(c.get('user'), 'balance');
    return c.json(await history(ctx(c), c.req.query(), kstDate(now())));
  });

  api.get('/pnl', async (c) => {
    requirePermission(c.get('user'), 'balance');
    const code = c.req.query('code');
    return c.json(await realizedPnl(ctx(c), c.req.query(), kstDate(now()), code ? parseCode(code) : null));
  });

  api.get('/pnl/today', async (c) => {
    requirePermission(c.get('user'), 'balance');
    return c.json(await todayPnl(ctx(c), parseCode(c.req.query('code') ?? '')));
  });

  api.get('/journal', async (c) => {
    requirePermission(c.get('user'), 'balance');
    return c.json(await journal(ctx(c), c.req.query(), kstDate(now())));
  });

  // 주문 내역·상태는 잔고·매수·매도 중 하나만 있어도 본다. 고정 경로를 /orders/:orderNo 보다 먼저 둔다
  const ORDER_VIEW: Permission[] = ['balance', 'buy', 'sell'];

  api.get('/orders/open', async (c) => {
    requireAnyPermission(c.get('user'), ORDER_VIEW);
    return c.json(await openOrders(ctx(c)));
  });

  // 날짜가 없거나 오늘이면 오늘 체결(ka10076), 지난 날짜면 그날의 체결 하나하나(kt00009)
  api.get('/orders/filled', async (c) => {
    requireAnyPermission(c.get('user'), ORDER_VIEW);
    const date = dateParam(c.req.query('date'), 'date');
    return c.json(date === null || date === kstDate(now()) ? await filledOrders(ctx(c)) : await fillsOn(ctx(c), date));
  });

  api.get('/orders/available', async (c) => {
    const q = parseAvailable(c.req.query());
    requirePermission(c.get('user'), q.side);
    return c.json(await available(ctx(c), q));
  });

  for (const side of ['buy', 'sell'] as const) {
    api.post(`/orders/${side}`, async (c) => {
      requirePermission(c.get('user'), side);
      const order = parseOrder(await c.req.json().catch(() => null));
      const r = await placeOrder(ctx(c), side, order, orderTools);
      return c.json(r.body, r.status);
    });
  }

  for (const action of ['cancel', 'modify'] as const) {
    api.post(`/orders/${action}`, async (c) => {
      requireAnyPermission(c.get('user'), ['buy', 'sell']);
      const input = parseAmend(action, await c.req.json().catch(() => null));
      const r = await amendOrder(ctx(c), action, input, orderTools);
      return c.json(r.body, r.status);
    });
  }

  // 예약주문: 조회는 다른 주문 조회처럼 잔고·매수·매도 중 하나, 예약 매수·매도는 매수·매도 권한, 예약 취소는 둘 중 하나
  api.get('/reservations', async (c) => {
    requireAnyPermission(c.get('user'), ORDER_VIEW);
    return c.json(await reservations(ctx(c), slowTrs, dateParam(c.req.query('date'), 'date'), kstDate(now()), dateParam(c.req.query('registered'), 'registered')));
  });

  for (const side of ['buy', 'sell'] as const) {
    api.post(`/reservations/${side}`, async (c) => {
      requirePermission(c.get('user'), side);
      const order = parseReservation(await c.req.json().catch(() => null));
      const r = await placeReservation(ctx(c), side, order, orderTools);
      return c.json(r.body, r.status);
    });
  }

  api.post('/reservations/cancel', async (c) => {
    requireAnyPermission(c.get('user'), ['buy', 'sell']);
    const input = parseReserveCancel(await c.req.json().catch(() => null));
    const r = await cancelReservation(ctx(c), input, orderTools, slowTrs);
    return c.json(r.body, r.status);
  });

  api.get('/orders/:orderNo', async (c) => {
    requireAnyPermission(c.get('user'), ORDER_VIEW);
    const orderNo = parseOrderNo(c.req.param('orderNo'));
    return c.json(await orderStatus(ctx(c), orderNo, parseCode(c.req.query('code') ?? '')));
  });

  api.get('/conditions', async (c) => {
    requirePermission(c.get('user'), 'condition');
    return c.json(await conditionList(ctx(c)));
  });

  api.post('/conditions/:seq/search', async (c) => {
    requirePermission(c.get('user'), 'condition');
    return c.json(await conditionSearch(ctx(c), parseSeq(c.req.param('seq')), conditionMemory));
  });

  api.get('/probe/realtime', async (c) => {
    requirePermission(c.get('user'), 'info');
    return c.json(await realtimeProbe(ctx(c), deps.probeWaitMs ?? 3000));
  });

  app.route('/api', api);

  app.notFound((c) => c.json({ error: '없는 주소입니다.' }, 404));

  app.onError((err, c) => {
    if (err instanceof AuthError) return c.json({ error: err.message }, err.status);
    if (err instanceof InputError) return c.json({ error: err.message }, 400);
    if (err instanceof KiwoomError) return c.json({ error: err.message, kiwoomCode: err.returnCode }, 502);
    // 요청 헤더·본문은 찍지 않는다 (키가 들어 있음)
    console.error(`[app] ${c.req.method} ${c.req.path} ${err.name}: ${err.message}`);
    return c.json({ error: '서버 오류가 났습니다.' }, 500);
  });

  return app;
}
