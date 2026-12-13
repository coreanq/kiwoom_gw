/**
 * HTTP 라우팅
 *  /api/*    AI 에이전트(Muse, Grok Bot 등)가 부르는 곳 (Bearer 접속토큰.앱키.시크릿 한 값)
 *  /kiwoom_gw.py  에이전트가 그대로 내려받아 쓰는 파이썬 클라이언트
 *  /admin/*  운영자 관리 페이지 (Cloudflare Access 로그인 필수, 없으면 닫힘)
 *  /apply, /apply/sent, /recover, /privacy  공개 신청 (apply.ts)
 *  /l/*, /invite/*  메일·운영자가 준 일회용 링크 (links.ts)
 */

import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { publicRoutes } from './apply.ts';
import { authenticate, AuthError, requireAnyPermission, requirePermission, type KiwoomCreds } from './auth.ts';
import { fillsOn, history, journal, realizedPnl, todayPnl } from './account-history.ts';
import type { OrderLog } from './audit.ts';
import { ensureBound, type BindDeps } from './binding.ts';
import { clientScript } from './client-script.ts';
import { addNotice, requireConsent } from './consent.ts';
import { guideText } from './guide.ts';
import { KiwoomError, type KiwoomClient } from './kiwoom/client.ts';
import { linkTtlMs, validity } from './link-mail.ts';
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
import type { Mailer } from './mailer.ts';
import { linkRoutes } from './links.ts';
import { linkCreatedPage } from './admin-pages.ts';
import { adminRoutes, adminTop, type AdminDeps } from './admin-routes.ts';
import { adminPage, COPY_SCRIPT_SRC, messagePage } from './pages.ts';
import { hasMailDomain, type HasMailDomain, type VerifyTurnstile } from './public-guard.ts';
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
  /** 메일 발송 (Cloudflare Email Sending + 예산). 없으면 공개 신청·링크 다시 받기는 닫힌다 */
  mailer?: Mailer;
  /** 공개 신청서의 Turnstile 확인 */
  verifyTurnstile?: VerifyTurnstile;
  /** 메일 도메인(MX) 확인. 기본은 DNS 조회 */
  hasMailDomain?: HasMailDomain;
  turnstileSiteKey?: string;
  /** 운영자 문의처 (OPERATOR_CONTACT). 없으면 신청을 열지 않는다 */
  operatorContact?: string | null;
}

/** keyRefused: GET /me 에서 처음 쓰는 키를 키움이 거절한 이유 (묶기가 넘겨줌) */
type Env = { Variables: { user: User; creds: KiwoomCreds; adminEmail: string; keyRefused: KiwoomError | undefined; arrivedAt: number } };

/** 관리·초대 HTML 응답 공통 헤더 */
const PAGE_HEADERS: Record<string, string> = {
  // no-transform: Cloudflare 의 메일 주소 가리기가 HTML 을 고치지 않게 한다 (CSP 가 그 해독 스크립트를 막아 주소가 가려진 채로 보였다)
  'cache-control': 'no-store, no-transform',
  // same-origin: 다른 사이트로는 주소(초대 링크 등)를 보내지 않는다. no-referrer 로 하면 브라우저가
  // POST 의 Origin 을 "null" 로 보내서, 관리 화면 자기 폼까지 아래 Origin 검사에 막힌다.
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
/** /apply·/recover 신청서에만: Turnstile 위젯의 스크립트와 iframe 을 허용 */
const TURNSTILE_PAGE_HEADERS: Record<string, string> = {
  ...PAGE_HEADERS,
  'content-security-policy': `${PAGE_HEADERS['content-security-policy']}; script-src ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}`,
};

/** 통합 키 화면에만: 복사 스크립트 하나를 해시로 허용 */
const COPY_PAGE_HEADERS: Record<string, string> = {
  ...PAGE_HEADERS,
  'content-security-policy': `${PAGE_HEADERS['content-security-policy']}; script-src ${COPY_SCRIPT_SRC}`,
};

function page(c: Context, html: string, status: ContentfulStatusCode = 200, opts: { turnstile?: boolean; copyScript?: boolean } = {}) {
  return c.html(html, status, opts.turnstile ? TURNSTILE_PAGE_HEADERS : opts.copyScript ? COPY_PAGE_HEADERS : PAGE_HEADERS);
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
  const publicOrigin = deps.site.publicOrigin;
  const binding: BindDeps = { store, client };
  const app = new Hono<Env>();

  app.get('/health', (c) => c.json({ ok: true }));

  // 루트도 같은 사용법: 에이전트는 도메인만 알면 여기서 읽는다
  app.get('/', (c) => c.text(guideText(deps.site.publicOrigin)));
  app.get('/guide', (c) => c.text(guideText(deps.site.publicOrigin)));
  // 에이전트가 호출 코드를 직접 짜지 않도록 미리 만든 클라이언트
  app.get('/kiwoom_gw.py', (c) => c.text(clientScript(deps.site.publicOrigin)));
  // 가이드·초대 화면의 화면 캡처 (에이전트가 사용자에게 보여 줄 수 있음)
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

  const adminDeps: AdminDeps = {
    store, publicOrigin, mailer: deps.mailer, verifyTurnstile: deps.verifyTurnstile, operatorContact: deps.operatorContact,
  };

  app.get('/admin', (c) => page(c, adminPage(c.get('adminEmail'), store.listUsers(), orderLog.recent(100), adminTop(adminDeps))));

  app.post('/admin/users', async (c) => {
    store.createUser(parseUserForm(await c.req.parseBody({ all: true })));
    return back(c);
  });

  app.post('/admin/users/:id', async (c) => {
    const u = userOr404(c.req.param('id'));
    store.updateUser(u.id, parseUserForm(await c.req.parseBody({ all: true })));
    return back(c);
  });

  // 화면에 한 번 보여 주는 초대 링크. 메일의 초대 링크와 같은 7일, 같은 /l/ 주소 (예전 /invite/ 링크도 그대로 열린다)
  app.post('/admin/users/:id/invite', (c) => {
    const u = userOr404(c.req.param('id'));
    const ttl = linkTtlMs('invite');
    const raw = store.createLink('invite', { userId: u.id }, ttl);
    return page(c, linkCreatedPage(u, 'invite', `${publicOrigin}/l/${raw}`, validity(ttl)));
  });

  app.post('/admin/users/:id/suspend', (c) => {
    const u = userOr404(c.req.param('id'));
    store.updateUser(u.id, { status: 'suspended' });
    client.dropUser(u.id);
    return back(c);
  });

  // 정지된 사용자만 되돌린다: 접속 토큰이 있으면 사용 중, 없으면 승인됨(초대 링크로 키 입력)
  app.post('/admin/users/:id/resume', (c) => {
    const u = userOr404(c.req.param('id'));
    if (u.status !== 'suspended') throw new InputError('정지된 사용자만 재개할 수 있습니다.');
    store.updateUser(u.id, { status: u.tokenHash ? 'active' : 'approved' });
    return back(c);
  });

  app.post('/admin/users/:id/unpin', (c) => {
    const u = userOr404(c.req.param('id'));
    // 키 지문을 지운다. 그 사용자의 다음 요청이 그때 보낸 키를 다시 묶는다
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

  // 신청 받기, 신청 승인·거절, 운영자 메일 (위의 adminGate 뒤)
  app.route('/', adminRoutes(adminDeps, page));

  // ── 공개 신청 (누구나, 같은 출처 POST 만) ─────────────────
  app.route('/', publicRoutes({
    store, publicOrigin, now,
    mailer: deps.mailer,
    verifyTurnstile: deps.verifyTurnstile,
    hasMailDomain: deps.hasMailDomain ?? hasMailDomain,
    turnstileSiteKey: deps.turnstileSiteKey,
    operatorContact: deps.operatorContact,
  }, page));

  // ── 일회용 링크 /l/:token, 예전 초대 /invite/:token (GET 은 보기만, POST 에서 한 번 쓴다) ──
  app.route('/', linkRoutes({ store, client, publicOrigin, serverIp: deps.site.serverIp, now, operatorContact: deps.operatorContact }, page));

  // ── /api ─────────────────────────────────────────────
  const api = new Hono<Env>();

  // 바깥쪽: 응답이 만들어진 뒤 (오류 응답 포함) 옛 고지 동의 사용자에게 notice 를 더한다
  api.use('*', addNotice());

  api.use('*', async (c, next) => {
    c.set('arrivedAt', Date.now()); // 주문의 체결 기다림은 묶기 전, 요청이 도착한 때부터 잰다 (FillWatch 처럼 Date.now 기준)
    const { user, creds } = authenticate(store, c.req.raw.headers);
    c.set('user', user); // 묶기에서 막혀도 notice 를 붙일 수 있게 일찍 둔다
    const last = user.lastUsedAt ? Date.parse(user.lastUsedAt) : 0;
    if (Date.now() - last > LAST_USED_WRITE_MS) store.updateUser(user.id, { lastUsedAt: new Date().toISOString() });
    // 키 묶기는 처리 전에. 막히면 처리하지 않는다 (주문이 남의 키로 나가지 않게)
    try {
      await ensureBound(binding, user, creds);
    } catch (err) {
      // GET /me 만: 처음 쓰는 키를 키움이 거절했으면 me 가 그 이유를 알린다 (첫 사용 확인용). 아무것도 묶이지 않았다.
      // 키움이 답하지 않은 경우(연결 실패·시간 초과, httpStatus 없음)와 다른 사용자의 키 403 은 그대로 던진다
      const refusedOnMe = c.req.method === 'GET' && c.req.path === '/api/me' && err instanceof KiwoomError && err.httpStatus !== null;
      if (!refusedOnMe) throw err;
      c.set('keyRefused', err);
    }
    // 고지 동의는 묶기 다음, 핸들러 전에 (정지·다른 사용자의 키 답이 동의 답보다 먼저)
    requireConsent(c, user, now());
    c.set('creds', creds);
    await next();
  });

  const ctx = (c: { get: (k: 'user' | 'creds') => unknown }): Ctx => ({
    client,
    user: c.get('user') as User,
    creds: c.get('creds') as KiwoomCreds,
  });

  api.get('/me', async (c) => {
    const u = c.get('user');
    // 계좌번호는 키움에 묻는다. 키움이 거절해도 me 는 접속 토큰 확인용이라 200 으로 이유와 함께 답한다
    const refused = c.get('keyRefused');
    if (refused) return c.json({ name: u.name, mode: u.mode, permissions: u.permissions, accounts: null, accountsError: refused.message });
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
      const r = await placeOrder(ctx(c), side, order, orderTools, c.get('arrivedAt'));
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
    // 요청 헤더·본문은 찍지 않는다 (키가 들어 있음). 주소 대신 라우트 패턴, 메시지 대신 오류 이름만
    // (주소와 오류 메시지에 링크 토큰이 들어 있을 수 있다)
    console.error(`[app] ${c.req.method} ${routePath(c)} ${err.name}`);
    return c.json({ error: '서버 오류가 났습니다.' }, 500);
  });

  return app;
}
