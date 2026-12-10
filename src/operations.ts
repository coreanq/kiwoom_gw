/**
 * 중계 서버가 제공하는 기능 전부. 호출자가 api-id 나 경로를 고를 수 없다 (정해진 것만).
 */

import type { KiwoomCreds } from './auth.ts';
import type { OrderEntry, OrderLog, OrderType } from './audit.ts';
import { KiwoomError, type KiwoomClient } from './kiwoom/client.ts';
import { listConditions, searchCondition } from './kiwoom/condition.ts';
import type { User } from './store.ts';

export interface Ctx {
  client: KiwoomClient;
  user: User;
  creds: KiwoomCreds;
}

export class InputError extends Error {}

const CODE_RE = /^[0-9A-Z]{6}$/;
const MAX_PAGES = 5;

export function parseCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (!CODE_RE.test(code)) throw new InputError('종목코드는 6자리여야 합니다 (예: 005930).');
  return code;
}

/** "+75000", "-00000100", "000021850" → 숫자. 빈 값은 null */
function num(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 가격 필드의 부호는 전일 대비 방향이라 크기만 쓴다 */
function price(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : Math.abs(n);
}

/** "A005930" → "005930" */
function stripPrefix(code: unknown): string {
  return String(code ?? '').trim().replace(/^[AJQ](?=[0-9A-Z]{6}$)/, '');
}

function call(ctx: Ctx, apiId: string, path: string, body: Record<string, unknown>, nextKey?: string) {
  return ctx.client.call(ctx.user.id, ctx.user.mode, ctx.creds, { apiId, path, body, nextKey });
}

type Row = Record<string, unknown>;

const ACNT = '/api/dostk/acnt';
const CHART = '/api/dostk/chart';
const STKINFO = '/api/dostk/stkinfo';

/**
 * 연속조회로 목록(listKey)을 모은다. limit 개를 모으거나 maxPages 쪽에 닿으면 멈춘다.
 * truncated = 키움에 더 있는데 쪽수 한도로 멈춤 (limit 개를 다 모은 것은 잘린 것이 아님)
 */
async function pagedRows(
  ctx: Ctx, apiId: string, path: string, body: Record<string, unknown>, listKey: string,
  opts: { limit?: number; maxPages?: number } = {},
): Promise<{ rows: Row[]; truncated: boolean }> {
  const maxPages = opts.maxPages ?? MAX_PAGES;
  const rows: Row[] = [];
  let nextKey: string | undefined;
  for (let page = 0; ; page += 1) {
    const r = await call(ctx, apiId, path, body, nextKey);
    const list = r.data[listKey];
    if (Array.isArray(list)) rows.push(...(list as Row[]));
    if (opts.limit !== undefined && rows.length >= opts.limit) return { rows: rows.slice(0, opts.limit), truncated: false };
    if (r.contYn !== 'Y' || !r.nextKey) return { rows, truncated: false };
    if (page + 1 >= maxPages) return { rows, truncated: true };
    nextKey = r.nextKey;
  }
}

/** 한국 날짜 YYYYMMDD */
export function kstDate(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
}

/** 숫자 문자열만 정수로. 없으면 null, 형식이 틀리면 InputError */
function intParam(raw: string | undefined, message: string): number | null {
  if (raw === undefined || raw === '') return null;
  if (!/^\d{1,9}$/.test(raw)) throw new InputError(message);
  return Number(raw);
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

export function parseSearchQuery(raw: string | undefined): string {
  const q = (raw ?? '').trim();
  if (!q) throw new InputError('검색어 q 를 넣으세요 (종목 이름 일부나 6자리 종목코드, 예: 삼성전자).');
  if (q.length > 40) throw new InputError('검색어는 40자까지입니다.');
  return q;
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

export type ChartPeriod = 'tick' | 'minute' | 'day' | 'week' | 'month' | 'year';

const STOCK_CHARTS: Record<ChartPeriod, { apiId: string; listKey: string }> = {
  tick: { apiId: 'ka10079', listKey: 'stk_tic_chart_qry' },
  minute: { apiId: 'ka10080', listKey: 'stk_min_pole_chart_qry' },
  day: { apiId: 'ka10081', listKey: 'stk_dt_pole_chart_qry' },
  week: { apiId: 'ka10082', listKey: 'stk_stk_pole_chart_qry' },
  month: { apiId: 'ka10083', listKey: 'stk_mth_pole_chart_qry' },
  year: { apiId: 'ka10094', listKey: 'stk_yr_pole_chart_qry' },
};
export const STOCK_CHART_PERIODS = Object.keys(STOCK_CHARTS) as ChartPeriod[];

/** 틱·분 차트에서 고를 수 있는 단위 (키움 tic_scope) */
const CHART_UNITS: Partial<Record<ChartPeriod, number[]>> = {
  tick: [1, 3, 5, 10, 30],
  minute: [1, 3, 5, 10, 15, 30, 45, 60],
};
const CHART_MAX_COUNT = 500;

export interface ChartQuery {
  period: ChartPeriod;
  /** 틱·분 차트의 단위. 일·주·월·년은 null */
  unit: number | null;
  count: number;
  /** 기준일 YYYYMMDD. 일·주·월·년은 없으면 오늘(KST), 분은 없으면 키움 기본(오늘), 틱은 받지 않음 */
  date: string | null;
}

export function parseChartQuery(q: Record<string, string | undefined>, periods: readonly ChartPeriod[], today: string): ChartQuery {
  const period = q.period as ChartPeriod;
  if (!periods.includes(period)) throw new InputError(`period 는 ${periods.join(', ')} 중 하나입니다.`);
  const units = CHART_UNITS[period];
  const rawUnit = intParam(q.unit, 'unit 은 숫자입니다.');
  if (!units && rawUnit !== null) throw new InputError('unit 은 tick(틱), minute(분) 차트에만 씁니다.');
  const unit = units ? (rawUnit ?? 1) : null;
  if (units && !units.includes(unit!)) {
    throw new InputError(`${period === 'tick' ? '틱' : '분'} 차트의 unit 은 ${units.join(', ')} 중 하나입니다.`);
  }
  const count = intParam(q.count, `count 는 1~${CHART_MAX_COUNT} 사이 정수입니다.`) ?? 60;
  if (count < 1 || count > CHART_MAX_COUNT) throw new InputError(`count 는 1~${CHART_MAX_COUNT} 사이 정수입니다.`);
  const date = q.date === undefined || q.date === '' ? null : q.date;
  if (date !== null && !/^\d{8}$/.test(date)) throw new InputError('date 는 YYYYMMDD 8자리입니다 (예: 20260105).');
  if (date !== null && period === 'tick') throw new InputError('틱 차트는 date 를 받지 않습니다 (당일 것만 나옴).');
  return { period, unit, count, date: date ?? (units ? null : today) };
}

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
export const INDEX_CHART_PERIODS: ChartPeriod[] = ['day', 'minute'];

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

export interface AvailableQuery {
  code: string;
  side: 'buy' | 'sell';
  price: number;
}

export function parseAvailable(q: Record<string, string | undefined>): AvailableQuery {
  const code = parseCode(q.code ?? '');
  if (q.side !== 'buy' && q.side !== 'sell') throw new InputError("side 는 'buy'(매수) 또는 'sell'(매도) 입니다.");
  const p = intParam(q.price, 'price 는 1 이상의 정수(원)입니다.');
  if (p === null || p < 1) throw new InputError('price 는 1 이상의 정수(원)입니다.');
  return { code, side: q.side, price: p };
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

/** 주문 유형 → 키움 매매구분(trde_tp), 한글 이름, 가격이 필요한가 */
export const ORDER_TYPES: Record<OrderType, { trdeTp: string; name: string; priced: boolean }> = {
  market: { trdeTp: '3', name: '시장가', priced: false },
  limit: { trdeTp: '0', name: '지정가', priced: true },
  'limit-ioc': { trdeTp: '10', name: '지정가(IOC)', priced: true },
  best: { trdeTp: '6', name: '최유리지정가', priced: false },
  'best-ioc': { trdeTp: '16', name: '최유리지정가(IOC)', priced: false },
};

/** 주문 기능이 앱 하나에서 함께 쓰는 것 */
export interface OrderTools {
  log: OrderLog;
  now: () => number;
  /** 접수 뒤 체결을 확인하기 전 기다리는 시간(ms) 목록. 길이 = 확인 횟수 */
  fillWaitsMs: readonly number[];
  /** 최근 보낸 매수·매도 → 보낸 시각 (같은 주문을 10초 안에 다시 보내지 않게) */
  recentOrders: Map<string, number>;
}

export interface OrderInput {
  code: string;
  qty: number;
  type: OrderType;
  price: number | null;
  confirm: boolean;
}

function parseConfirm(v: unknown): boolean {
  if (v !== undefined && typeof v !== 'boolean') throw new InputError('confirm 은 true 또는 false 입니다.');
  return v === true;
}

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1;

export function parseOrder(body: unknown): OrderInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const code = parseCode(String(b.code ?? ''));
  const qty = b.qty;
  if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1) {
    throw new InputError('qty 는 1 이상의 정수여야 합니다.');
  }
  const type = b.type as OrderType;
  if (typeof type !== 'string' || !Object.hasOwn(ORDER_TYPES, type)) {
    throw new InputError("type 은 'market'(시장가), 'limit'(지정가), 'limit-ioc'(지정가 IOC), 'best'(최유리지정가), 'best-ioc'(최유리지정가 IOC) 중 하나입니다.");
  }
  const { name, priced } = ORDER_TYPES[type];
  const p = b.price;
  if (priced && !isPrice(p)) throw new InputError(`${name}(${type}) 주문에는 price(원, 정수)가 필요합니다.`);
  if (!priced && p !== undefined && p !== null) throw new InputError(`${name}(${type}) 주문에는 price 를 넣지 않습니다.`);
  return { code, qty, type, price: priced ? (p as number) : null, confirm: parseConfirm(b.confirm) };
}

const UNKNOWN_MSG = '키움 응답을 받지 못해 주문 접수 여부를 알 수 없습니다. 잔고나 주문 내역을 먼저 확인하고, 다시 주문할지 사용자에게 물어보세요.';

const DUPLICATE_WINDOW_MS = 10_000;
const DUPLICATE_MSG = '같은 주문(종목·수량·유형·가격)을 10초 안에 다시 보내서 막았습니다. 키움에는 보내지 않았습니다. '
  + '앞 주문이 들어갔는지 order-status, orders, fills 로 먼저 확인하고, 정말 한 번 더 주문하려면 사용자에게 확인받은 뒤 잠시 후 다시 보내세요.';

/** 같은 주문을 10초 안에 또 보내려 하면 true. 아니면 지금 보내는 것으로 적어 둔다 (결과와 상관없이) */
function isDuplicate(tools: OrderTools, key: string): boolean {
  const now = tools.now();
  for (const [k, at] of tools.recentOrders) if (now - at >= DUPLICATE_WINDOW_MS) tools.recentOrders.delete(k);
  if (tools.recentOrders.has(key)) return true;
  tools.recentOrders.set(key, now);
  return false;
}

type LogBase = Omit<OrderEntry, 'outcome' | 'orderNo' | 'message'>;

/** 주문 요청을 한 번만 보내고 결과를 기록한다. 실패해도 다시 보내지 않는다 */
async function sendOrder<S>(ctx: Ctx, apiId: string, body: Record<string, unknown>, base: LogBase, summary: S, log: OrderLog, unknownMsg: string) {
  try {
    const { data } = await call(ctx, apiId, '/api/dostk/ordr', body);
    const orderNo = String(data.ord_no ?? '') || null;
    const message = String(data.return_msg ?? '');
    log.append({ ...base, outcome: 'accepted', orderNo, message });
    return { status: 200 as const, body: { ok: true as const, outcome: 'accepted' as const, orderNo, message, order: summary } };
  } catch (e) {
    // 키움이 코드로 거절한 경우만 "거절". 그 밖(시간 초과·네트워크·5xx)은 접수 여부를 모른다
    if (e instanceof KiwoomError && e.returnCode !== null) {
      log.append({ ...base, outcome: 'rejected', orderNo: null, message: e.message });
      return { status: 502 as const, body: { ok: false as const, outcome: 'rejected' as const, error: e.message, order: summary } };
    }
    log.append({ ...base, outcome: 'unknown', orderNo: null, message: e instanceof Error ? e.message : String(e) });
    return { status: 504 as const, body: { ok: false as const, outcome: 'unknown' as const, error: unknownMsg, order: summary } };
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 접수 직후 체결 확인. 조회만 하고 주문은 절대 다시 보내지 않는다.
 * filled 가 보이면 멈추고, 조회가 한 번이라도 실패하면 그만둔다 (주문 응답은 그대로 성공).
 */
async function checkFill(ctx: Ctx, orderNo: string | null, code: string, waits: readonly number[]) {
  if (!orderNo) return { status: 'unknown' as const, error: '키움이 주문번호를 주지 않아 체결을 확인하지 못했습니다.' };
  let last: Awaited<ReturnType<typeof orderStatus>> | null = null;
  try {
    for (const ms of waits) {
      await sleep(ms);
      last = await orderStatus(ctx, orderNo, code);
      if (last.status === 'filled') break;
    }
  } catch (e) {
    return { status: 'unknown' as const, error: e instanceof Error ? e.message : String(e) };
  }
  if (!last) return { status: 'unknown' as const, error: '체결을 확인하지 않았습니다.' };
  return { status: last.status, filledQty: last.filledQty, remainingQty: last.remainingQty, filledPrice: last.filledPrice };
}

export async function placeOrder(ctx: Ctx, side: 'buy' | 'sell', order: OrderInput, tools: OrderTools) {
  const summary = { side, code: order.code, qty: order.qty, type: order.type, price: order.price, mode: ctx.user.mode };
  if (!order.confirm) {
    return {
      status: 200 as const,
      body: {
        preview: true,
        order: summary,
        typeName: ORDER_TYPES[order.type].name,
        message: '아직 주문하지 않았습니다. 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.',
      },
    };
  }

  if (isDuplicate(tools, [ctx.user.id, side, order.code, order.qty, order.type, order.price ?? ''].join('|'))) {
    return { status: 409 as const, body: { ok: false, error: DUPLICATE_MSG, order: summary } };
  }

  const base: LogBase = {
    at: new Date().toISOString(),
    userId: ctx.user.id,
    userName: ctx.user.name,
    mode: ctx.user.mode,
    side,
    code: order.code,
    qty: order.qty,
    type: order.type,
    price: order.price,
  };
  const sent = await sendOrder(ctx, side === 'buy' ? 'kt10000' : 'kt10001', {
    dmst_stex_tp: 'KRX',
    stk_cd: order.code,
    ord_qty: String(order.qty),
    ord_uv: order.price === null ? '' : String(order.price),
    trde_tp: ORDER_TYPES[order.type].trdeTp,
  }, base, summary, tools.log, UNKNOWN_MSG);
  if (sent.status !== 200) return sent;
  // 접수 기록을 남긴 뒤에 확인한다
  return { status: sent.status, body: { ...sent.body, fill: await checkFill(ctx, sent.body.orderNo, order.code, tools.fillWaitsMs) } };
}

// ── 취소·정정 ─────────────────────────────────────────

export type AmendAction = 'cancel' | 'modify';

export interface AmendInput {
  orderNo: string;
  code: string;
  /** 0 = 남은 수량 전부 */
  qty: number;
  /** 정정의 새 가격. 취소는 null */
  price: number | null;
  confirm: boolean;
}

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
    mode: ctx.user.mode,
    side: action,
    code: input.code,
    qty: input.qty,
    type: null,
    price: input.price,
    originalOrderNo: input.orderNo,
  };
  const target = { dmst_stex_tp: 'KRX', orig_ord_no: input.orderNo, stk_cd: input.code };
  return action === 'cancel'
    ? sendOrder(ctx, 'kt10003', { ...target, cncl_qty: String(input.qty) }, base, summary, tools.log, AMEND_UNKNOWN_MSG)
    : sendOrder(ctx, 'kt10002', { ...target, mdfy_qty: String(input.qty), mdfy_uv: String(input.price) }, base, summary, tools.log, AMEND_UNKNOWN_MSG);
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

export async function conditionSearch(ctx: Ctx, seq: string) {
  const result = await ctx.client.wsSession(ctx.user.id, ctx.user.mode, ctx.creds, (s, deadline) => searchCondition(s, seq, deadline));
  return { seq, ...result };
}
