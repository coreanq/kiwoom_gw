/**
 * 중계 서버가 제공하는 기능 전부. 호출자가 api-id 나 경로를 고를 수 없다 (정해진 것만).
 */

import type { OrderEntry, OrderType } from '../../audit.ts';
import type { KiwoomClient } from './client.ts';
import { listConditions, searchCondition } from './condition.ts';
import type { FillEvent, FillWatch } from './fill-watch.ts';
import type { KiwoomCreds } from './index.ts';
import { probeRealtime } from './probe.ts';
import {
  InputError, isPrice, ORDER_TYPE_INFO, parseCode, parseConfirm, parseOrder, str,
  type AmendAction, type AmendInput, type AvailableQuery, type ChartPeriod, type ChartQuery, type OrderInput,
} from '../../input.ts';
import { isDuplicate, sendOnce, type LogBase, type OrderTools, type Sent } from '../../orders.ts';
import type { User } from '../../store.ts';
import type { TrGate } from '../../tr-gate.ts';
import type { OrderSession } from '../ops.ts';

export interface Ctx {
  client: KiwoomClient;
  user: User;
  creds: KiwoomCreds;
}

const MAX_PAGES = 5;

/** "+75000", "-00000100", "000021850" → 숫자. 키움 예시의 "--28837" 은 음수로 읽는다. 빈 값은 null */
export function num(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().replace(/^--/, '-');
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return n === 0 ? 0 : n; // "-0" → 0
}

/** 가격 필드의 부호는 전일 대비 방향이라 크기만 쓴다 */
export function price(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : Math.abs(n);
}

/** 소수점을 빼고 100배로 주는 값("+698" = 6.98). 소수점이 이미 있으면 그대로 읽는다 */
export function hundredths(v: unknown): number | null {
  const n = num(v);
  if (n === null) return null;
  return String(v).includes('.') ? n : n / 100;
}

/** "A005930" → "005930" */
export function stripPrefix(code: unknown): string {
  return String(code ?? '').trim().replace(/^[AJQ](?=[0-9A-Z]{6}$)/, '');
}

export function call(ctx: Ctx, apiId: string, path: string, body: Record<string, unknown>, nextKey?: string) {
  return ctx.client.call(ctx.user.id, ctx.user.mode, ctx.creds, { apiId, path, body, nextKey });
}

export type Row = Record<string, unknown>;

const ACNT = '/api/dostk/acnt';
const CHART = '/api/dostk/chart';
const STKINFO = '/api/dostk/stkinfo';

/**
 * 연속조회로 목록(listKey)을 모은다. limit 개를 모으거나 maxPages 쪽에 닿으면 멈춘다.
 * truncated = 키움에 더 있는데 쪽수 한도로 멈춤 (limit 개를 다 모은 것은 잘린 것이 아님).
 * first = 첫 쪽 응답 전체 (목록 밖의 합계 칸을 읽을 때)
 */
export async function pagedRows(
  ctx: Ctx, apiId: string, path: string, body: Record<string, unknown>, listKey: string,
  opts: { limit?: number; maxPages?: number } = {},
): Promise<{ rows: Row[]; truncated: boolean; first: Row }> {
  const maxPages = opts.maxPages ?? MAX_PAGES;
  const rows: Row[] = [];
  let first: Row | null = null;
  let nextKey: string | undefined;
  for (let page = 0; ; page += 1) {
    const r = await call(ctx, apiId, path, body, nextKey);
    first ??= r.data;
    const list = r.data[listKey];
    if (Array.isArray(list)) rows.push(...(list as Row[]));
    if (opts.limit !== undefined && rows.length >= opts.limit) return { rows: rows.slice(0, opts.limit), truncated: false, first };
    if (r.contYn !== 'Y' || !r.nextKey) return { rows, truncated: false, first };
    if (page + 1 >= maxPages) return { rows, truncated: true, first };
    nextKey = r.nextKey;
  }
}

/** 이 키움 키(토큰)에 연결된 계좌번호 (ka00001). 키움 주문 요청에는 계좌 칸이 없어 이 계좌로 나간다 */
export async function accountNumbers(ctx: Ctx): Promise<string[]> {
  const { data } = await call(ctx, 'ka00001', '/api/dostk/acnt', {});
  const raw = data.acctNo;
  return (Array.isArray(raw) ? raw : [raw]).map((v) => String(v ?? '').trim()).filter((v) => v !== '');
}

export async function stockInfo(ctx: Ctx, code: string) {
  const { data: d } = await call(ctx, 'ka10001', '/api/dostk/stkinfo', { stk_cd: code });
  return {
    code: stripPrefix(d.stk_cd) || code,
    name: String(d.stk_nm ?? ''),
    price: price(d.cur_prc),
    change: num(d.pred_pre),
    changeRate: num(d.flu_rt),
    volume: num(d.trde_qty),
    open: price(d.open_pric),
    high: price(d.high_pric),
    low: price(d.low_pric),
    upperLimit: price(d.upl_pric),
    lowerLimit: price(d.lst_pric),
    high250: price(d['250hgst']),
    low250: price(d['250lwst']),
    marketCap: num(d.mac), // 억원
    per: num(d.per),
    pbr: num(d.pbr),
    eps: num(d.eps),
    roe: num(d.roe),
    sales: num(d.sale_amt), // 매출액, 억원
    operatingProfit: num(d.bus_pro), // 영업이익, 억원
    netIncome: num(d.cup_nga), // 당기순이익, 억원
  };
}

/** 호가 (ka10004). 1호가는 *_fpr_*, 2~10호가는 *_{n}th_pre_* 칸. 가격이 없는 호가(0)는 뺀다 */
export async function orderbook(ctx: Ctx, code: string) {
  const { data: d } = await call(ctx, 'ka10004', '/api/dostk/mrkcond', { stk_cd: code });
  const levels = (side: 'sel' | 'buy') =>
    Array.from({ length: 10 }, (_, i) => {
      const key = i === 0 ? `${side}_fpr` : `${side}_${i + 1}th_pre`;
      return { price: price(d[`${key}_bid`]), qty: num(d[`${key}_req`]) };
    }).filter((l) => l.price !== null && l.price > 0);
  return {
    code,
    time: String(d.bid_req_base_tm ?? ''),
    asks: levels('sel'), // 매도호가, 싼 것부터
    bids: levels('buy'), // 매수호가, 비싼 것부터
    totalAskQty: num(d.tot_sel_req),
    totalBidQty: num(d.tot_buy_req),
  };
}

/** 종목 상장 정보 (ka10100) */
export async function stockProfile(ctx: Ctx, code: string) {
  const { data: d } = await call(ctx, 'ka10100', STKINFO, { stk_cd: code });
  return {
    code: stripPrefix(d.code) || code,
    name: String(d.name ?? ''),
    market: String(d.marketName ?? ''),
    state: String(d.state ?? ''),
    auditInfo: String(d.auditInfo ?? ''),
    listedShares: num(d.listCount),
    listedDate: String(d.regDay ?? ''),
    lastPrice: price(d.lastPrice),
    orderWarning: String(d.orderWarning ?? ''),
  };
}

// ── 종목 검색 ─────────────────────────────────────────

/** ka10099 시장구분. 뒤의 것이 앞을 덮는다 (코스피 목록에 ETF 가 섞여 와도 ETF 로 표시) */
const LIST_MARKETS = [
  { mrkt: '0', name: '코스피' },
  { mrkt: '10', name: '코스닥' },
  { mrkt: '8', name: 'ETF' },
];
const LIST_TTL_MS = 12 * 3600_000;
/** 쪽수 한도로 잘린 목록은 짧게만 둔다 (검색마다 수십 쪽을 다시 받지 않게) */
const PARTIAL_LIST_TTL_MS = 10 * 60_000;
/** 시장 하나의 목록이 여러 쪽으로 올 수 있어 잔고보다 넉넉히 */
const LIST_MAX_PAGES = 20;
const SEARCH_LIMIT = 20;

export interface ListedStock {
  code: string;
  name: string;
  market: string;
}

/**
 * 종목 검색용 전체 종목 목록. 공개 시세 정보라 모든 사용자가 같이 쓰고 12시간 메모리에 둔다.
 * 처음 받을 때는 그때 요청한 사용자의 키로 받는다. 실패한 목록은 담지 않고, 잘린 목록은 10분만 둔다.
 */
export class StockList {
  private cached: { at: number; ttl: number; items: ListedStock[] } | null = null;
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async items(ctx: Ctx): Promise<ListedStock[]> {
    if (this.cached && this.now() - this.cached.at < this.cached.ttl) return this.cached.items;
    const byCode = new Map<string, ListedStock>();
    let complete = true;
    // 차례로 받는다 (한꺼번에 부르면 키움 토큰 발급이 겹친다)
    for (const m of LIST_MARKETS) {
      const { rows, truncated } = await pagedRows(ctx, 'ka10099', STKINFO, { mrkt_tp: m.mrkt }, 'list', { maxPages: LIST_MAX_PAGES });
      if (truncated) complete = false;
      for (const r of rows) {
        const code = stripPrefix(r.code);
        if (code) byCode.set(code, { code, name: String(r.name ?? '').trim(), market: m.name });
      }
    }
    const items = [...byCode.values()];
    if (items.length > 0) this.cached = { at: this.now(), ttl: complete ? LIST_TTL_MS : PARTIAL_LIST_TTL_MS, items };
    return items;
  }
}

/** 이름 일부(대소문자 무시) 또는 종목코드가 같은 것. 코드나 이름이 똑같은 것을 앞에 */
export async function searchStocks(ctx: Ctx, list: StockList, q: string) {
  const lower = q.toLowerCase();
  const exact = (s: ListedStock) => s.code === q.toUpperCase() || s.name.toLowerCase() === lower;
  const hits = (await list.items(ctx)).filter((s) => exact(s) || s.name.toLowerCase().includes(lower));
  hits.sort((a, b) => Number(exact(b)) - Number(exact(a)));
  return { query: q, items: hits.slice(0, SEARCH_LIMIT), truncated: hits.length > SEARCH_LIMIT };
}

// ── 차트 ─────────────────────────────────────────────

const STOCK_CHARTS: Record<ChartPeriod, { apiId: string; listKey: string }> = {
  tick: { apiId: 'ka10079', listKey: 'stk_tic_chart_qry' },
  minute: { apiId: 'ka10080', listKey: 'stk_min_pole_chart_qry' },
  day: { apiId: 'ka10081', listKey: 'stk_dt_pole_chart_qry' },
  week: { apiId: 'ka10082', listKey: 'stk_stk_pole_chart_qry' },
  month: { apiId: 'ka10083', listKey: 'stk_mth_pole_chart_qry' },
  year: { apiId: 'ka10094', listKey: 'stk_yr_pole_chart_qry' },
};

/** 차트 한 줄. scale 은 키움이 100배로 주는 지수 값을 되돌릴 때 쓴다 */
function chartRow(r: Row, intraday: boolean, scale = 1) {
  const p = (v: unknown) => {
    const n = price(v);
    return n === null ? null : n / scale;
  };
  const candle = { open: p(r.open_pric), high: p(r.high_pric), low: p(r.low_pric), close: p(r.cur_prc), volume: num(r.trde_qty) };
  return intraday
    ? { time: String(r.cntr_tm ?? ''), ...candle }
    : { date: String(r.dt ?? ''), ...candle, amount: num(r.trde_prica) }; // 거래대금 (백만원)
}

/** 키움 차트는 최신 것부터 온다. 그 순서 그대로 count 개 */
async function chartRows(ctx: Ctx, apiId: string, body: Record<string, unknown>, listKey: string, q: ChartQuery, scale = 1) {
  const { rows, truncated } = await pagedRows(ctx, apiId, CHART, body, listKey, { limit: q.count });
  const intraday = q.period === 'tick' || q.period === 'minute';
  return { period: q.period, unit: q.unit, rows: rows.map((r) => chartRow(r, intraday, scale)), truncated };
}

export async function stockChart(ctx: Ctx, code: string, q: ChartQuery) {
  const { apiId, listKey } = STOCK_CHARTS[q.period];
  const body: Record<string, unknown> = { stk_cd: code, upd_stkpc_tp: '1' }; // 1 = 수정주가
  if (q.unit !== null) body.tic_scope = String(q.unit);
  if (q.date !== null) body.base_dt = q.date;
  return { code, ...(await chartRows(ctx, apiId, body, listKey, q)) };
}

// ── 업종 지수 ─────────────────────────────────────────

/** 업종코드 → ka20001 시장구분 */
const INDEXES: Record<string, { mrkt: string; name: string }> = {
  '001': { mrkt: '0', name: '코스피' },
  '101': { mrkt: '1', name: '코스닥' },
};

export function parseIndexCode(raw: string): string {
  const code = raw.trim();
  if (!Object.hasOwn(INDEXES, code)) throw new InputError('업종 지수 코드는 001(코스피) 또는 101(코스닥) 입니다.');
  return code;
}

/** 업종 현재가 (ka20001). 지수 값은 소수로 온다 */
export async function indexInfo(ctx: Ctx, code: string) {
  const { data: d } = await call(ctx, 'ka20001', '/api/dostk/sect', { mrkt_tp: INDEXES[code].mrkt, inds_cd: code });
  return {
    code,
    name: INDEXES[code].name,
    price: price(d.cur_prc),
    change: num(d.pred_pre),
    changeRate: num(d.flu_rt),
    open: price(d.open_pric),
    high: price(d.high_pric),
    low: price(d.low_pric),
    volume: num(d.trde_qty), // 천주
    amount: num(d.trde_prica), // 백만원
    rising: num(d.rising),
    unchanged: num(d.stdns),
    falling: num(d.fall),
    upperLimit: num(d.upl),
    lowerLimit: num(d.lst),
  };
}

/** 업종 일봉(ka20006)·분봉(ka20005). 키움이 지수를 100배 정수로 주므로 100 으로 나눈다 */
export async function indexChart(ctx: Ctx, code: string, q: ChartQuery) {
  const minute = q.period === 'minute';
  const body: Record<string, unknown> = { inds_cd: code };
  if (q.unit !== null) body.tic_scope = String(q.unit);
  if (q.date !== null) body.base_dt = q.date;
  const rows = await chartRows(ctx, minute ? 'ka20005' : 'ka20006', body, minute ? 'inds_min_pole_qry' : 'inds_dt_pole_qry', q, 100);
  return { code, name: INDEXES[code].name, ...rows };
}

export async function balance(ctx: Ctx) {
  const holdings: Array<Record<string, unknown>> = [];
  let first: Record<string, unknown> | null = null;
  let nextKey: string | undefined;
  let truncated = false;

  for (let page = 0; ; page += 1) {
    const r = await call(ctx, 'kt00018', '/api/dostk/acnt', { qry_tp: '1', dmst_stex_tp: 'KRX' }, nextKey);
    first ??= r.data;
    const rows = Array.isArray(r.data.acnt_evlt_remn_indv_tot) ? (r.data.acnt_evlt_remn_indv_tot as Array<Record<string, unknown>>) : [];
    holdings.push(...rows);
    if (r.contYn !== 'Y' || !r.nextKey) break;
    if (page + 1 >= MAX_PAGES) {
      truncated = true; // 키움에 더 있지만 여기서 멈춤
      break;
    }
    nextKey = r.nextKey;
  }

  const t = first ?? {};
  return {
    totals: {
      purchase: num(t.tot_pur_amt),
      evaluation: num(t.tot_evlt_amt),
      profit: num(t.tot_evlt_pl),
      profitRate: num(t.tot_prft_rt),
      estimatedAssets: num(t.prsm_dpst_aset_amt),
    },
    holdings: holdings.map((h) => ({
      code: stripPrefix(h.stk_cd),
      name: String(h.stk_nm ?? ''),
      qty: num(h.rmnd_qty),
      sellableQty: num(h.trde_able_qty),
      avgPrice: price(h.pur_pric),
      price: price(h.cur_prc),
      evalAmount: num(h.evlt_amt),
      profit: num(h.evltv_prft),
      profitRate: num(h.prft_rt),
    })),
    truncated,
  };
}

/** 예수금 상세 (kt00001, 3 = 추정조회) */
export async function cash(ctx: Ctx) {
  const { data: d } = await call(ctx, 'kt00001', ACNT, { qry_tp: '3' });
  return {
    deposit: num(d.entr),
    d1Deposit: num(d.d1_entra),
    d2Deposit: num(d.d2_entra),
    orderableCash: num(d.ord_alow_amt),
    withdrawable: num(d.pymn_alow_amt),
  };
}

// ── 주문 내역 ─────────────────────────────────────────

/** 미체결(ka10075)·체결(ka10076) 한 줄 */
function orderRow(r: Row) {
  const io = String(r.io_tp_nm ?? ''); // "+매수", "-매도", "+매수정정" …
  const orig = String(r.orig_ord_no ?? '');
  return {
    orderNo: String(r.ord_no ?? ''),
    code: stripPrefix(r.stk_cd),
    name: String(r.stk_nm ?? ''),
    side: io.includes('매수') ? 'buy' : io.includes('매도') ? 'sell' : null,
    status: String(r.ord_stt ?? ''),
    orderQty: num(r.ord_qty),
    orderPrice: price(r.ord_pric),
    filledQty: num(r.cntr_qty),
    filledPrice: price(r.cntr_pric),
    remainingQty: num(r.oso_qty),
    time: String(r.tm ?? r.ord_tm ?? ''), // HHMMSS
    originalOrderNo: /^0*$/.test(orig) ? null : orig, // 원주문이 없으면 키움은 0000000
  };
}

/** 미체결 전체 (ka10075) */
export async function openOrders(ctx: Ctx) {
  const { rows, truncated } = await pagedRows(ctx, 'ka10075', ACNT, { all_stk_tp: '0', trde_tp: '0', stex_tp: '0' }, 'oso');
  return { orders: rows.map(orderRow), truncated };
}

/** 오늘 체결 전체 (ka10076) */
export async function filledOrders(ctx: Ctx) {
  const { rows, truncated } = await pagedRows(ctx, 'ka10076', ACNT, { qry_tp: '0', sell_tp: '0', stex_tp: '0' }, 'cntr');
  return { orders: rows.map(orderRow), truncated };
}

export function parseOrderNo(raw: string): string {
  const orderNo = raw.trim();
  if (!/^\d{1,10}$/.test(orderNo)) throw new InputError('주문번호(orderNo)는 숫자입니다 (예: 0000123).');
  return orderNo;
}

const sameOrderNo = (a: unknown, b: string) => String(a ?? '').replace(/^0+/, '') === b.replace(/^0+/, '');

export type FillStatus = 'open' | 'partial' | 'filled' | 'notFound';

/**
 * 주문 하나가 지금 어떤지: 그 종목 미체결(ka10075)에 있으면 open/partial,
 * 없으면 오늘 체결(ka10076)에서 찾아 filled, 둘 다 없으면 notFound.
 * ka10076 의 ord_no 는 "그 번호보다 과거" 조건이라 보내지 않고 여기서 찾는다.
 */
export async function orderStatus(ctx: Ctx, orderNo: string, code: string) {
  const status = (s: FillStatus, r: ReturnType<typeof orderRow> | null) => ({
    orderNo, code, status: s,
    orderQty: r?.orderQty ?? null,
    filledQty: r?.filledQty ?? null,
    remainingQty: r?.remainingQty ?? null,
    filledPrice: r && (r.filledQty ?? 0) > 0 ? r.filledPrice : null,
  });
  const open = await pagedRows(ctx, 'ka10075', ACNT, { all_stk_tp: '1', trde_tp: '0', stk_cd: code, stex_tp: '0' }, 'oso');
  const waiting = open.rows.find((r) => sameOrderNo(r.ord_no, orderNo));
  if (waiting) {
    const r = orderRow(waiting);
    return status((r.filledQty ?? 0) > 0 ? 'partial' : 'open', r);
  }
  const fills = await pagedRows(ctx, 'ka10076', ACNT, { qry_tp: '1', sell_tp: '0', stk_cd: code, stex_tp: '0' }, 'cntr');
  const done = fills.rows.map(orderRow).find((r) => sameOrderNo(r.orderNo, orderNo) && (r.filledQty ?? 0) > 0);
  return done ? status('filled', done) : status('notFound', null);
}

/** 주문가능금액 (kt00010). orderableQty 는 증거금 100% 기준 */
export async function available(ctx: Ctx, q: AvailableQuery) {
  const { data: d } = await call(ctx, 'kt00010', ACNT, { stk_cd: q.code, trde_tp: q.side === 'buy' ? '2' : '1', uv: String(q.price) });
  return {
    ...q,
    orderableCash: num(d.ord_alowa),
    deposit: num(d.entr),
    d2Deposit: num(d.d2entra),
    orderableQty: num(d.profa_100ord_alowq),
    withdrawable: num(d.wthd_alowa),
  };
}

// ── 주문 ─────────────────────────────────────────────

/** 주문 유형 → 키움 매매구분(trde_tp) */
const TRDE_TP: Record<OrderType, string> = { market: '3', limit: '0', 'limit-ioc': '10', best: '6', 'best-ioc': '16' };

/** 주문 유형 → 키움 매매구분(trde_tp), 한글 이름, 가격이 필요한가 (이름·가격은 ORDER_TYPE_INFO) */
export const ORDER_TYPES = Object.fromEntries(
  (Object.keys(ORDER_TYPE_INFO) as OrderType[]).map((t) => [t, { trdeTp: TRDE_TP[t], ...ORDER_TYPE_INFO[t] }]),
) as Record<OrderType, { trdeTp: string; name: string; priced: boolean }>;

/** 매수·매도 접수 뒤 체결 확인 시간 (키움 것. 주문 기록·이중 주문 표는 src/orders.ts 의 OrderTools) */
export interface FillTiming {
  /** 접수 뒤 체결을 확인하기 전 기다리는 시간(ms) 목록. 길이 = 확인 횟수 */
  fillWaitsMs: readonly number[];
  /** waitSec 를 준 매수·매도의 실시간 체결 대기 시간 */
  fillWait: FillWaitTiming;
}

/** 실시간 체결 대기 시간 (테스트에서 줄인다) */
export interface FillWaitTiming {
  /** 토큰·접속·LOGIN·REG 한도(ms). 넘으면 실시간 없이 주문하고 fillWaitsMs 로 조회 */
  setupMs: number;
  /** waitSec 1 이 몇 ms 인가 */
  secondMs: number;
  /** 주문 뒤 실시간 접속이 끊겼을 때 남은 시간 동안 조회하는 간격(ms). 마지막 조회는 한도 + 이 간격 안에서만 */
  pollMs: number;
  /** 요청을 받은 때부터 기다림이 끝나야 하는 한도(ms). 그 뒤 조회 한 번까지 클라이언트 시간 제한(60초) 안에 */
  budgetMs: number;
}

/** 접수 응답에서 기록할 번호(log)와 돌려줄 번호(reply). 보통 주문은 주문번호, 예약주문은 예약번호·등록일 */
type Receipt<R> = (data: Row) => { log: Pick<OrderEntry, 'orderNo' | 'registeredDate'>; reply: R };

const orderReceipt: Receipt<{ orderNo: string | null }> = (d) => {
  const orderNo = String(d.ord_no ?? '') || null;
  return { log: { orderNo }, reply: { orderNo } };
};

/** sendOnce 에 넘기는 키움 주문 TR 한 번. 키움이 코드로 거절하면 KiwoomError(refused)를 던진다 */
function sendTr<R>(ctx: Ctx, apiId: string, body: Record<string, unknown>, receipt: Receipt<R>) {
  return async (): Promise<Sent<R>> => {
    const { data } = await call(ctx, apiId, ORDR, body);
    const r = receipt(data);
    const message = String(data.return_msg ?? '');
    return { ...r, message };
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** p 가 end(ms 시각)까지 끝나지 않으면 null. p 는 계속 돌지만 결과는 버린다 (조회에만 쓴다: 다시 보내는 일이 없다) */
function capped<T>(p: Promise<T>, end: number): Promise<T | null> {
  if (end === Infinity) return p;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, end - Date.now()));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const FILL_LATE_MSG = '요청 시간 안에 체결을 확인하지 못했습니다. 주문은 접수됐으니 order-status 로 다시 확인하세요.';

/**
 * 접수 직후 체결 확인. 조회만 하고 주문은 절대 다시 보내지 않는다.
 * filled 가 보이면 멈추고, 조회가 한 번이라도 실패하면 그만둔다 (주문 응답은 그대로 성공).
 * until(ms 시각)을 주면 첫 조회 뒤로는 그 시각을 넘겨 새로 조회하지 않는다.
 * end(ms 시각)를 주면 첫 조회도 그 시각을 넘겨 시작하지 않고, 하던 조회도 그때 기다리기를 그만둔다 (요청 한도).
 */
async function checkFill(ctx: Ctx, orderNo: string | null, code: string, waits: readonly number[], until = Infinity, end = Infinity) {
  if (!orderNo) return { status: 'unknown' as const, error: '키움이 주문번호를 주지 않아 체결을 확인하지 못했습니다.' };
  let last: Awaited<ReturnType<typeof orderStatus>> | null = null;
  let cut = false;
  try {
    for (const ms of waits) {
      if (last && Date.now() + ms >= until) break;
      if (Date.now() + ms >= end) {
        cut = true;
        break;
      }
      await sleep(ms);
      const look = await capped(orderStatus(ctx, orderNo, code), end);
      if (!look) {
        cut = true;
        break;
      }
      last = look;
      if (last.status === 'filled') break;
    }
  } catch (e) {
    return { status: 'unknown' as const, error: e instanceof Error ? e.message : String(e) };
  }
  if (!last) return { status: 'unknown' as const, error: cut ? FILL_LATE_MSG : '체결을 확인하지 않았습니다.' };
  return { status: last.status, filledQty: last.filledQty, remainingQty: last.remainingQty, filledPrice: last.filledPrice };
}

/** 실시간 00 의 이 상태들만 수량을 그대로 믿는다. 취소·확인 등은 902 가 무엇을 뜻하는지 명세에 없어 조회로 확인 */
const TRUSTED_STATES = new Set(['접수', '체결']);

/** 실시간 이벤트 → fill */
function fillFromEvent(e: FillEvent) {
  if (e.state === '거부') {
    // 거부는 체결 전에 일어난다. 거부 이벤트의 902 가 무엇을 뜻하는지 명세에 없어 수량은 0 으로
    return { status: 'rejected' as const, filledQty: 0, remainingQty: 0, filledPrice: null, reason: e.reason, source: 'realtime' as const };
  }
  const status = e.filledQty === 0 ? 'open' as const : e.remainingQty === 0 ? 'filled' as const : 'partial' as const;
  return { status, filledQty: e.filledQty, remainingQty: e.remainingQty, filledPrice: e.filledQty > 0 ? e.filledPrice : null, source: 'realtime' as const };
}

/**
 * 접수 뒤 실시간 00 으로 체결을 기다린다 (주문은 절대 다시 보내지 않는다). 그 주문의 이벤트 중 마지막 것을 쓰고,
 * 다 체결되거나(미체결 0) 취소·거부되거나 마감 시각이 되면 멈춘 뒤 실시간 접속을 닫는다.
 * 마감까지 맞는 이벤트가 없었으면 조회 한 번, 취소·확인처럼 수량을 믿기 어려우면 평소 체결 확인(checkWaits, 목록이 늦게
 * 나타날 수 있어서), 접속이 끊겼으면 남은 시간 동안 조회. 어느 조회도 마감 시각을 넘겨 새로 시작하지 않는다 (첫 조회는 함).
 * end 는 요청 한도: 첫 조회도 그 시각을 넘기면 하지 않고, 하던 조회도 거기서 끊는다 (그때는 status "unknown").
 */
async function waitForFill(
  ctx: Ctx, watch: FillWatch, orderNo: string | null, code: string, deadline: number, end: number, timing: FillWaitTiming,
  checkWaits: readonly number[],
) {
  const poll = async (waits: readonly number[]) => ({ ...(await checkFill(ctx, orderNo, code, waits, deadline, end)), source: 'poll' as const });
  if (!orderNo) {
    watch.close();
    return poll([0]);
  }
  const wanted = orderNo.replace(/^0+/, '');
  let last: FillEvent | null = null;
  let lost = false;
  try {
    for (;;) {
      const e = await watch.next(deadline);
      if (!e) break;
      if (e.orderNo !== wanted) continue;
      last = e;
      if (e.remainingQty === 0 || e.state === '취소' || e.state === '거부') break;
    }
  } catch {
    lost = true;
  } finally {
    watch.close();
  }
  if (last && (last.state === '거부' || (!lost && TRUSTED_STATES.has(last.state)))) return fillFromEvent(last);
  if (!lost) return poll(last ? checkWaits : [0]);
  // 접속이 끊김: 마감 시각까지 pollMs 마다 조회 (첫 조회는 바로, 마감을 넘겨 새로 조회하지 않음)
  const step = Math.max(1, timing.pollMs);
  const more = Math.ceil(Math.max(0, deadline - Date.now()) / step);
  return poll([0, ...Array<number>(more).fill(step)]);
}

/**
 * 매수(kt10000)·매도(kt10001) 하나의 키움 쪽 세션: 실시간 체결 대기, 한 번 보내기, 체결 확인.
 * 미리보기·이중 주문 막기·기록·한 번만 보내기는 src/orders.ts 의 placeOrder 가 하고, 이 세션은 그 안에서만 쓴다
 */
export async function beginOrder(ctx: Ctx, side: 'buy' | 'sell', order: OrderInput, timing: FillTiming): Promise<OrderSession> {
  // waitSec 가 있으면 주문을 보내기 전에 실시간 00 을 등록해 둔다 (체결 통보가 주문 응답보다 먼저 올 수 있음).
  // 준비는 setupMs 안에서만 하고, 안 되면 null 이라 주문은 그대로 한 번 나간다
  const watch = order.waitSec > 0
    ? await ctx.client.fillWatch(ctx.user.id, ctx.user.mode, ctx.creds, timing.fillWait.setupMs).catch(() => null)
    : null;
  return {
    send: async () => {
      const { data } = await call(ctx, side === 'buy' ? 'kt10000' : 'kt10001', ORDR, {
        dmst_stex_tp: 'KRX',
        stk_cd: order.code,
        ord_qty: String(order.qty),
        ord_uv: order.price === null ? '' : String(order.price),
        trde_tp: ORDER_TYPES[order.type].trdeTp,
      });
      const { orderNo } = orderReceipt(data).reply;
      return { orderNo, message: String(data.return_msg ?? '') };
    },
    fill: async (orderNo, arrivedAt) => {
      if (order.waitSec === 0) return checkFill(ctx, orderNo, order.code, timing.fillWaitsMs);
      if (!watch) return { ...(await checkFill(ctx, orderNo, order.code, timing.fillWaitsMs)), source: 'poll' as const };
      // 기다림은 요청이 도착한 때부터 budgetMs 안에 끝나고, 마지막 조회도 거기에 조회 간격 한 번을 더한 때까지만.
      // 이미 지났으면 기다리지 않고 바로 답한다 (주문은 위에서 한 번 나갔고, 결과는 오류가 아니다)
      const deadline = Math.min(Date.now() + order.waitSec * timing.fillWait.secondMs, arrivedAt + timing.fillWait.budgetMs);
      const end = arrivedAt + timing.fillWait.budgetMs + timing.fillWait.pollMs;
      return waitForFill(ctx, watch, orderNo, order.code, deadline, end, timing.fillWait, timing.fillWaitsMs);
    },
    close: () => watch?.close(),
  };
}

// ── 취소·정정 ─────────────────────────────────────────

export function parseAmend(action: AmendAction, body: unknown): AmendInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const orderNo = parseOrderNo(String(b.orderNo ?? ''));
  const code = parseCode(String(b.code ?? ''));
  const qty = b.qty ?? 0;
  if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0) {
    throw new InputError('qty 는 0 이상의 정수입니다 (0 이나 생략 = 남은 수량 전부).');
  }
  const p = b.price;
  if (action === 'modify' && !isPrice(p)) throw new InputError('정정(modify)에는 새 가격 price(원, 정수)가 필요합니다.');
  if (action === 'cancel' && p !== undefined && p !== null) throw new InputError('취소(cancel)에는 price 를 넣지 않습니다.');
  return { orderNo, code, qty, price: action === 'modify' ? (p as number) : null, confirm: parseConfirm(b.confirm) };
}

const AMEND_UNKNOWN_MSG = '키움 응답을 받지 못해 취소·정정이 접수됐는지 알 수 없습니다. 다시 보내지 말고, '
  + 'order-status 나 orders 로 원래 주문 상태를 먼저 확인한 뒤 사용자에게 물어보세요.';

/** 취소(kt10003)·정정(kt10002). 매수·매도와 같이 미리보기 → 승인 → confirm 으로만 보내고 기록한다 */
export async function amendOrder(ctx: Ctx, action: AmendAction, input: AmendInput, tools: OrderTools) {
  const summary = { action, orderNo: input.orderNo, code: input.code, qty: input.qty, price: input.price, mode: ctx.user.mode };
  if (!input.confirm) {
    return {
      status: 200 as const,
      body: {
        preview: true,
        order: summary,
        message: `아직 ${action === 'cancel' ? '취소' : '정정'}하지 않았습니다 (qty 0 = 남은 수량 전부). `
          + '사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.',
      },
    };
  }
  const base: LogBase = {
    at: new Date().toISOString(),
    userId: ctx.user.id,
    userName: ctx.user.name,
    email: ctx.user.email,
    mode: ctx.user.mode,
    broker: 'kiwoom',
    side: action,
    code: input.code,
    qty: input.qty,
    type: null,
    price: input.price,
    originalOrderNo: input.orderNo,
  };
  const target = { dmst_stex_tp: 'KRX', orig_ord_no: input.orderNo, stk_cd: input.code };
  return action === 'cancel'
    ? sendOnce(sendTr(ctx, 'kt10003', { ...target, cncl_qty: String(input.qty) }, orderReceipt), base, summary, tools.log, AMEND_UNKNOWN_MSG)
    : sendOnce(sendTr(ctx, 'kt10002', { ...target, mdfy_qty: String(input.qty), mdfy_uv: String(input.price) }, orderReceipt), base, summary, tools.log, AMEND_UNKNOWN_MSG);
}

// ── 예약주문 ─────────────────────────────────────────

const ORDR = '/api/dostk/ordr';

/** 비었거나 "0000000" 처럼 0 뿐이면 true (취소된 예약의 주문번호) */
const isAllZero = (v: unknown) => /^0*$/.test(str(v));

/** 시장가 예약은 가격 칸이 0 으로 온다. 가격이 없다는 뜻이라 null */
const zeroToNull = (n: number | null) => (n === 0 ? null : n);

/** 예약 내역 한 줄. 미처리 내역(kt03318)과 날짜별 내역(kt03317, daily)은 칸이 조금 다르다 */
function reservationRow(r: Row, daily: boolean) {
  const sideName = str(r.slby_tp_nm);
  return {
    seq: str(r.rgst_seq),
    registeredDate: daily ? null : str(r.rgst_dt) || null,
    orderDate: str(r.ord_dt),
    requestedDate: str(r.rsrv_rgst_dt),
    kind: str(r.rsrv_ord_tp),
    kindName: str(r.rsrv_ord_tp_nm),
    side: sideName.includes('매수') ? 'buy' : sideName.includes('매도') ? 'sell' : null,
    code: stripPrefix(r.stk_cd),
    name: str(r.stk_nm),
    qty: num(r.orig_ord_qty),
    price: zeroToNull(price(daily ? r.ord_uv : r.orig_ord_uv)),
    typeName: str(r.trde_tp_nm),
    filledQty: num(r.accm_cntr_qty),
    status: str(r.proc_cntn),
    orderNo: daily && !isAllZero(r.ord_no) ? str(r.ord_no) : null,
  };
}

/**
 * 예약 내역. 날짜가 없으면 오늘(today) 등록한 예약 중 아직 주문으로 안 나간 것(kt03318 미처리),
 * registered 를 주면 그 등록일의 같은 내역(예전에 등록한 예약을 취소하려고 볼 때),
 * date 를 주면 그날을 주문일로 한 예약 전체(kt03317). 키움 호출 한도가 초당 1회라 gate 로 줄을 세운다
 */
export async function reservations(ctx: Ctx, gate: TrGate, date: string | null, today: string, registered: string | null = null) {
  if (date !== null && registered !== null) throw new InputError('date(주문일)와 registered(등록일)는 같이 쓸 수 없습니다. 하나만 넣으세요.');
  const apiId = date ? 'kt03317' : 'kt03318';
  // base_dt_tp 1 = 예약등록일 기준, qry_tp 1 = 미처리, rsrv_ord_tp 0 = 전체
  const body = date ? { ord_dt: date, rsrv_ord_tp: '0', dmst_stex_tp: 'KRX' } : { base_dt_tp: '1', base_dt: registered ?? today, qry_tp: '1', rsrv_ord_tp: '0', dmst_stex_tp: 'KRX' };
  const { rows, truncated } = await gate.run(`${ctx.user.id}|${apiId}`, () => pagedRows(ctx, apiId, ORDR, body, 'result_list', { maxPages: 1 }));
  return { date, reservations: rows.map((r) => reservationRow(r, date !== null)), truncated };
}

/** 예약주문 매매구분: 00 지정가, 03 시장가 (보통 주문의 trde_tp 와 코드가 다르다) */
const RESERVE_TRDE_TP: Partial<Record<OrderType, string>> = { limit: '00', market: '03' };

export function parseReservation(body: unknown): OrderInput {
  const order = parseOrder(body);
  if (!Object.hasOwn(RESERVE_TRDE_TP, order.type)) throw new InputError("예약주문 type 은 'limit'(지정가) 또는 'market'(시장가)만 됩니다.");
  return order;
}

const RESERVE_PREVIEW_MSG = '아직 예약하지 않았습니다. 키움은 예약을 16:00~다음 거래일 07:30 에 받고, 받은 뒤 처음 열리는 장 시작 전(08:20 무렵)에 주문으로 보냅니다. '
  + '거래일 07:30 전에 넣으면 그날 아침에 나갑니다. 주문으로 나갈 때 잔고·주문가능금액을 확인해 거부될 수 있습니다. '
  + '사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 예약됩니다.';
const RESERVE_UNKNOWN_MSG = '키움 응답을 받지 못해 예약이 접수됐는지 알 수 없습니다. 다시 보내지 말고, reserved 로 예약 내역을 먼저 확인한 뒤 사용자에게 물어보세요.';
const RESERVE_DUPLICATE_MSG = '같은 예약(종목·수량·유형·가격)을 10초 안에 다시 보내서 막았습니다. 키움에는 보내지 않았습니다. '
  + '앞 예약이 들어갔는지 reserved 로 먼저 확인하고, 정말 한 번 더 예약하려면 사용자에게 확인받은 뒤 잠시 후 다시 보내세요.';

const reserveReceipt: Receipt<{ seq: string | null; registeredDate: string | null }> = (d) => {
  const seq = str(d.rgst_seq) || null;
  const registeredDate = str(d.rgst_dt) || null;
  return { log: { orderNo: seq, ...(registeredDate ? { registeredDate } : {}) }, reply: { seq, registeredDate } };
};

/**
 * 예약 매수(kt03311)·매도(kt03312), 일반 예약만 (기간 예약은 받지 않음).
 * 매수·매도와 같이 미리보기 → 승인 → confirm 으로 한 번만 보내고 기록한다. 접수 = 예약 등록일 뿐이라 체결 확인은 하지 않는다
 */
export async function placeReservation(ctx: Ctx, side: 'buy' | 'sell', order: OrderInput, tools: OrderTools) {
  const summary = { side, code: order.code, qty: order.qty, type: order.type, price: order.price, mode: ctx.user.mode };
  if (!order.confirm) {
    return { status: 200 as const, body: { preview: true, order: summary, typeName: ORDER_TYPES[order.type].name, message: RESERVE_PREVIEW_MSG } };
  }
  if (isDuplicate(tools, [ctx.user.id, `reserve-${side}`, order.code, order.qty, order.type, order.price ?? ''].join('|'))) {
    return { status: 409 as const, body: { ok: false, error: RESERVE_DUPLICATE_MSG, order: summary } };
  }
  const base: LogBase = {
    at: new Date().toISOString(),
    userId: ctx.user.id,
    userName: ctx.user.name,
    email: ctx.user.email,
    mode: ctx.user.mode,
    broker: 'kiwoom',
    side: side === 'buy' ? 'reserve-buy' : 'reserve-sell',
    code: order.code,
    qty: order.qty,
    type: order.type,
    price: order.price,
  };
  // rsrv_ord_tp 1 = 일반 예약. 시장가는 가격 칸을 보내지 않는다
  const body: Record<string, string> = { rsrv_ord_tp: '1', trde_tp: RESERVE_TRDE_TP[order.type]!, stk_cd: order.code, ord_qty: String(order.qty) };
  if (order.price !== null) body.ord_uv = String(order.price);
  body.dmst_stex_tp = 'KRX';
  return sendOnce(sendTr(ctx, side === 'buy' ? 'kt03311' : 'kt03312', body, reserveReceipt), base, summary, tools.log, RESERVE_UNKNOWN_MSG);
}

export interface ReserveCancelInput {
  seq: string;
  registeredDate: string;
  orderDate: string;
  /** 예약구분 1 일반, 2·3 기간예약 */
  kind: string;
  confirm: boolean;
}

export function parseReserveCancel(body: unknown): ReserveCancelInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const seq = String(b.seq ?? '').trim();
  if (!/^\d{1,7}$/.test(seq)) throw new InputError('seq(예약번호)는 숫자입니다. reserved 결과의 seq 를 그대로 쓰세요.');
  const date = (v: unknown, name: string) => {
    const s = String(v ?? '').trim();
    if (!/^\d{8}$/.test(s)) throw new InputError(`${name} 값은 YYYYMMDD 8자리입니다. reserved 결과의 값을 그대로 쓰세요.`);
    return s;
  };
  const kind = String(b.kind ?? '1').trim();
  if (!['1', '2', '3'].includes(kind)) throw new InputError('kind(예약구분)는 1(일반), 2·3(기간예약) 중 하나입니다. reserved 결과의 kind 를 그대로 쓰세요.');
  return { seq, registeredDate: date(b.registeredDate, 'registeredDate'), orderDate: date(b.orderDate, 'orderDate'), kind, confirm: parseConfirm(b.confirm) };
}

const RESERVE_CANCEL_UNKNOWN_MSG = '키움 응답을 받지 못해 예약 취소가 접수됐는지 알 수 없습니다. 다시 보내지 말고, reserved 로 예약 내역을 먼저 확인한 뒤 사용자에게 물어보세요.';

/**
 * 예약 취소 (kt03313). 취소와 같이 미리보기 → 승인 → confirm 으로 한 번만 보내고 기록한다.
 * 미리보기에서는 사용자가 무엇을 취소하는지 알 수 있게 그 등록일의 예약 목록(kt03318)에서 이 예약을 찾아 보여 준다 (읽기만).
 * 목록 조회가 실패해도 미리보기는 돌려준다 (reservation null, lookupError)
 */
export async function cancelReservation(ctx: Ctx, input: ReserveCancelInput, tools: OrderTools, gate: TrGate) {
  const summary = { action: 'cancel', seq: input.seq, registeredDate: input.registeredDate, orderDate: input.orderDate, kind: input.kind, mode: ctx.user.mode };
  if (!input.confirm) {
    const body = { base_dt_tp: '1', base_dt: input.registeredDate, qry_tp: '0', rsrv_ord_tp: '0', dmst_stex_tp: 'KRX' };
    let rows: Row[] = [];
    let lookupError: string | null = null;
    try {
      ({ rows } = await gate.run(`${ctx.user.id}|kt03318`, () => pagedRows(ctx, 'kt03318', ORDR, body, 'result_list', { maxPages: 1 })));
    } catch (e) {
      // 목록 조회는 보여 주기용이다. 실패해도 미리보기는 줘야 한다 (요청 자체의 중단은 삼키지 않는다)
      if (e instanceof Error && e.name === 'AbortError') throw e;
      lookupError = e instanceof Error ? e.message : String(e);
    }
    const found = rows.find((r) => Number(str(r.rgst_seq)) === Number(input.seq));
    const row = found ? reservationRow(found, false) : null;
    return {
      status: 200 as const,
      body: {
        preview: true,
        order: summary,
        reservation: row && { code: row.code, name: row.name, side: row.side, qty: row.qty, price: row.price, status: row.status },
        ...(lookupError === null ? {} : { lookupError }),
        message: (lookupError !== null
          ? '예약 목록을 조회하지 못해 취소할 예약을 확인하지 못했습니다. 사용자에게 번호와 등록일을 직접 확인받으세요. '
          : row ? '' : `등록일 ${input.registeredDate} 목록에서 이 예약을 찾지 못했습니다. 번호와 등록일을 다시 확인하세요. `)
          + '아직 예약을 취소하지 않았습니다. 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 취소됩니다.',
      },
    };
  }
  const base: LogBase = {
    at: new Date().toISOString(),
    userId: ctx.user.id,
    userName: ctx.user.name,
    email: ctx.user.email,
    mode: ctx.user.mode,
    broker: 'kiwoom',
    side: 'reserve-cancel',
    code: '',
    qty: 0,
    type: null,
    price: null,
    originalOrderNo: input.seq,
    registeredDate: input.registeredDate,
  };
  const body = { ord_dt: input.orderDate, rgst_dt: input.registeredDate, rgst_seq: input.seq, rsrv_ord_tp: input.kind };
  return sendOnce(sendTr(ctx, 'kt03313', body, () => ({ log: { orderNo: null }, reply: {} })), base, summary, tools.log, RESERVE_CANCEL_UNKNOWN_MSG);
}

export function parseSeq(raw: string): string {
  const seq = raw.trim();
  if (!/^\d{1,3}$/.test(seq)) throw new InputError('조건식 번호(seq)는 숫자입니다. /api/conditions 에서 확인하세요.');
  return seq;
}

export async function conditionList(ctx: Ctx) {
  const conditions = await ctx.client.wsSession(ctx.user.id, ctx.user.mode, ctx.creds, (s, deadline) => listConditions(s, deadline));
  return { conditions };
}

export interface Listed { code: string; name: string }

/** 같은 사용자의 같은 조건식을 마지막으로 검색한 결과 (메모리에만 둔다. 서버를 다시 시작하면 사라짐) */
export class ConditionMemory {
  private last = new Map<string, { at: number; items: Listed[]; truncated: boolean }>();

  private now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  /**
   * 지난 검색과 비교한다. 첫 검색이면 null. 이번이나 지난번 결과가 잘려 있으면(truncated) 비교하지 않고 'truncated'.
   * 비교한 뒤 이번 결과(잘림 여부 포함)를 기억한다
   */
  diff(userId: string, seq: string, items: Listed[], truncated = false): { since: string; entered: Listed[]; exited: Listed[] } | null | 'truncated' {
    const key = `${userId}|${seq}`;
    const prev = this.last.get(key);
    const current = items.map(({ code, name }) => ({ code, name }));
    this.last.set(key, { at: this.now(), items: current, truncated });
    if (!prev) return null;
    if (truncated || prev.truncated) return 'truncated';
    const before = new Set(prev.items.map((x) => x.code));
    const after = new Set(current.map((x) => x.code));
    return {
      since: kstText(prev.at),
      entered: current.filter((x) => !before.has(x.code)),
      exited: prev.items.filter((x) => !after.has(x.code)),
    };
  }
}

const CHANGES_TRUNCATED_NOTE = '검색 결과가 잘려 있어 지난번과 비교하지 않았습니다.';

export async function conditionSearch(ctx: Ctx, seq: string, memory: ConditionMemory) {
  const result = await ctx.client.wsSession(ctx.user.id, ctx.user.mode, ctx.creds, (s, deadline) => searchCondition(s, seq, deadline));
  const diff = memory.diff(ctx.user.id, seq, result.items, result.truncated);
  // changesNote 가 undefined 이면 JSON 에서 빠진다
  return {
    seq, ...result,
    changes: diff === 'truncated' ? null : diff,
    changesNote: diff === 'truncated' ? CHANGES_TRUNCATED_NOTE : undefined,
  };
}

/** "2026-12-11 09:30:00 KST" */
const kstText = (ms: number) => `${new Date(ms + 9 * 3600_000).toISOString().replace('T', ' ').slice(0, 19)} KST`;

/**
 * 실시간 접속 확인 (주문·조건검색 없음): 토큰 시각, 실시간 항목 00 등록 가능 여부, 같은 토큰으로 두 접속.
 * 토큰 값 자체는 돌려주지 않는다
 */
export async function realtimeProbe(ctx: Ctx, waitMs: number) {
  return ctx.client.probeSession(ctx.user.id, ctx.user.mode, ctx.creds, async (p) => {
    const result = await probeRealtime({ open: p.open, token: p.token, deadline: p.deadline, waitMs });
    return {
      token: {
        issuedAt: kstText(p.issuedAt),
        expiresAt: kstText(p.expiresAt),
        expiresDt: p.expiresDt,
        explanation: 'issuedAt 은 이 중계 서버가 키움에서 토큰을 받은 시각, expiresDt 는 키움이 알려 준 만료 시각(KST) 그대로입니다.',
      },
      register: {
        ...result.register,
        explanation: result.register.ok
          ? '실시간 항목 00(주문체결) 등록을 키움이 받아들였습니다 (return_code 0). 확인만 하고 바로 해지했습니다.'
          : '실시간 항목 00(주문체결) 등록이 되지 않았습니다. message 에 이유가 있습니다.',
      },
      twoSessions: result.twoSessions,
      explanation: '확인만 했습니다. 주문이나 조건검색은 하지 않았고, 연 접속은 모두 닫았습니다.',
    };
  });
}
