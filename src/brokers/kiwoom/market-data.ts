/**
 * 시세 쪽 조회 기능: 투자자 수급, 체결강도, 시간외단일가, 공매도·신용, 순위, 테마, 업종, ETF, 뉴스.
 * 모두 읽기만 한다. 같은 이름의 키움 칸이라도 TR 마다 코드 뜻이 달라서 TR 별로 따로 적는다.
 */

import { call, hundredths, num, pagedRows, price, stripPrefix, type Ctx, type Row } from './operations.ts';
import { choice, dateParam, InputError, intParam, kstDate, parseCode, periodParams, str, type Query } from '../../input.ts';
import type { TrGate } from '../../tr-gate.ts';

const MRKCOND = '/api/dostk/mrkcond';
const RKINFO = '/api/dostk/rkinfo';
const STKINFO = '/api/dostk/stkinfo';
const SECT = '/api/dostk/sect';
const ETF = '/api/dostk/etf';
const THME = '/api/dostk/thme';
const NEWS = '/api/dostk/news';

// ── 질의 값 ─────────────────────────────────────────────

const MAX_COUNT = 100;

function countParam(raw: string | undefined): number {
  const msg = `count 는 1~${MAX_COUNT} 사이 정수입니다.`;
  const n = intParam(raw, msg) ?? 20;
  if (n < 1 || n > MAX_COUNT) throw new InputError(msg);
  return n;
}

type By = 'amount' | 'qty';
const byParam = (raw: string | undefined) => choice<By>(raw, ['amount', 'qty'], 'amount', 'by');

type Market = 'all' | 'kospi' | 'kosdaq';
/** 순위·장중투자자 TR 의 시장구분 */
const MARKET_CODES: Record<Market, string> = { all: '000', kospi: '001', kosdaq: '101' };

/** "001_AL" → "001" (통합 시세 표시를 뗀다) */
const stripSuffix = (v: unknown) => String(v ?? '').trim().replace(/_[A-Z]{2}$/, '');

// ── 종목 투자자 수급 ─────────────────────────────────────

/** ka10059·ka10061 의 투자자별 칸 */
const INVESTOR_FIELDS: Record<string, string> = {
  individual: 'ind_invsr', foreign: 'frgnr_invsr', institution: 'orgn', financialInvestment: 'fnnc_invt', insurance: 'insrnc',
  investmentTrust: 'invtrt', otherFinance: 'etc_fnnc', bank: 'bank', pensionFund: 'penfnd_etc', privateFund: 'samo_fund',
  government: 'natn', otherCorp: 'etc_corp', domesticForeign: 'natfor',
};

const investorGroups = (r: Row, fields: Record<string, string>) =>
  Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, num(r[f])]));

/** amt_qty_tp 1 = 금액(백만원), 2 = 수량. unit_tp 1 = 단주(1주) */
const flowBody = (by: By) => ({ amt_qty_tp: by === 'amount' ? '1' : '2', trde_tp: '0', unit_tp: '1' });
const FLOW_UNIT: Record<By, string> = { amount: '백만원', qty: '주' };

/** 종목별 투자자 일별 순매수 (ka10059). 등락률은 100배 정수로 온다 */
export async function stockInvestors(ctx: Ctx, code: string, q: Query, today: string) {
  const date = dateParam(q.date, 'date') ?? today;
  const by = byParam(q.by);
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, 'ka10059', STKINFO, { dt: date, stk_cd: code, ...flowBody(by) }, 'stk_invsr_orgn', { limit: count });
  return {
    code, by, unit: FLOW_UNIT[by],
    rows: rows.map((r) => ({
      date: str(r.dt), price: price(r.cur_prc), change: num(r.pred_pre), changeRate: hundredths(r.flu_rt),
      volume: num(r.acc_trde_qty), amount: num(r.acc_trde_prica), ...investorGroups(r, INVESTOR_FIELDS),
    })),
    truncated,
  };
}

/** 기간 합계 순매수 (ka10061) */
export async function stockInvestorsTotal(ctx: Ctx, code: string, q: Query, today: string) {
  const { from, to } = periodParams(q, today, null);
  const by = byParam(q.by);
  const { data } = await call(ctx, 'ka10061', STKINFO, { stk_cd: code, strt_dt: from, end_dt: to, ...flowBody(by) });
  const list = data.stk_invsr_orgn_tot;
  const r = (Array.isArray(list) && list[0] ? list[0] : {}) as Row;
  return { code, from, to, by, unit: FLOW_UNIT[by], ...investorGroups(r, INVESTOR_FIELDS) };
}

/** ka10063 투자자 구분 */
const INTRADAY_INVESTORS: Record<string, string> = {
  foreign: '6', institution: '7', trust: '1', insurance: '0', bank: '2', pension: '3', government: '4', corp: '5',
};

/** 장중 투자자별 매매: 한 투자자 구분의 종목별 매수·매도 (ka10063). 금액 백만원, 수량 주 */
export async function marketInvestors(ctx: Ctx, q: Query) {
  const investor = choice(q.investor, Object.keys(INTRADAY_INVESTORS), 'foreign', 'investor');
  const market = choice<Market>(q.market, ['all', 'kospi', 'kosdaq'], 'all', 'market');
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, 'ka10063', MRKCOND, {
    mrkt_tp: MARKET_CODES[market], amt_qty_tp: '1', invsr: INTRADAY_INVESTORS[investor], frgn_all: '0', smtm_netprps_tp: '0', stex_tp: '1',
  }, 'opmr_invsr_trde', { limit: count });
  return {
    investor, market,
    rows: rows.map((r) => ({
      code: stripPrefix(r.stk_cd), name: str(r.stk_nm), price: price(r.cur_prc), change: num(r.pred_pre), changeRate: num(r.flu_rt),
      volume: num(r.acc_trde_qty), netAmount: num(r.netprps_amt), buyAmount: num(r.buy_amt), sellAmount: price(r.sell_amt),
      netQty: num(r.netprps_qty), buyQty: num(r.buy_qty), sellQty: price(r.sell_qty),
    })),
    truncated,
  };
}

// ── 체결강도·시간외단일가·공매도·신용 ─────────────────────────

/** 체결강도 추이: 시간별(ka10046) 또는 일별(ka10047) */
export async function strength(ctx: Ctx, code: string, q: Query) {
  const period = choice(q.period, ['time', 'day'], 'time', 'period');
  const count = countParam(q.count);
  const day = period === 'day';
  const { rows, truncated } = await pagedRows(ctx, day ? 'ka10047' : 'ka10046', MRKCOND, { stk_cd: code }, day ? 'cntr_str_daly' : 'cntr_str_tm', { limit: count });
  return {
    code, period,
    rows: rows.map((r) => ({
      ...(day ? { date: str(r.dt) } : { time: str(r.cntr_tm) }),
      price: price(r.cur_prc), change: num(r.pred_pre), changeRate: num(r.flu_rt), volume: num(r.trde_qty),
      accVolume: num(r.acc_trde_qty), accAmount: num(r.acc_trde_prica),
      strength: num(r.cntr_str), strength5: num(r.cntr_str_5min), strength20: num(r.cntr_str_20min), strength60: num(r.cntr_str_60min),
    })),
    truncated,
  };
}

/** 시간외단일가 현재가·호가 5단계 (ka10087) */
export async function afterHours(ctx: Ctx, code: string) {
  const { data: d } = await call(ctx, 'ka10087', MRKCOND, { stk_cd: code });
  const levels = (side: 'sel' | 'buy') =>
    [1, 2, 3, 4, 5]
      .map((n) => ({ price: price(d[`ovt_sigpric_${side}_bid_${n}`]), qty: num(d[`ovt_sigpric_${side}_bid_qty_${n}`]) }))
      .filter((l) => l.price !== null && l.price > 0);
  return {
    code,
    time: str(d.bid_req_base_tm),
    price: price(d.ovt_sigpric_cur_prc),
    change: num(d.ovt_sigpric_pred_pre),
    changeRate: num(d.ovt_sigpric_flu_rt),
    volume: num(d.ovt_sigpric_acc_trde_qty),
    asks: levels('sel'),
    bids: levels('buy'),
    totalAskQty: num(d.ovt_sigpric_sel_bid_tot_req),
    totalBidQty: num(d.ovt_sigpric_buy_bid_tot_req),
  };
}

const DAY_MS = 86_400_000;

/** 공매도 추이 (ka10014, 기간). 기본 최근 30일. 공매도거래대금은 천원 */
export async function shortSelling(ctx: Ctx, code: string, q: Query, now: number) {
  const { from, to } = periodParams(q, kstDate(now), kstDate(now - 30 * DAY_MS));
  const { rows, truncated } = await pagedRows(ctx, 'ka10014', '/api/dostk/shsa', { stk_cd: code, tm_tp: '1', strt_dt: from, end_dt: to }, 'shrts_trnsn');
  return {
    code, from, to,
    rows: rows.map((r) => ({
      date: str(r.dt), close: price(r.close_pric), change: num(r.pred_pre), changeRate: num(r.flu_rt), volume: num(r.trde_qty),
      shortQty: num(r.shrts_qty), shortQtyTotal: num(r.ovr_shrts_qty), shortWeight: num(r.trde_wght),
      shortAmount: num(r.shrts_trde_prica), shortAvgPrice: num(r.shrts_avg_pric),
    })),
    truncated,
  };
}

/** 신용(융자) 매매 동향 (ka10013, qry_tp 1 = 융자). 신규·상환·잔고·금액·대비는 키움 명세상 백만원 */
export async function credit(ctx: Ctx, code: string, q: Query, today: string) {
  const date = dateParam(q.date, 'date') ?? today;
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, 'ka10013', STKINFO, { stk_cd: code, dt: date, qry_tp: '1' }, 'crd_trde_trend', { limit: count });
  return {
    code, date,
    rows: rows.map((r) => ({
      date: str(r.dt), price: price(r.cur_prc), change: num(r.pred_pre), volume: num(r.trde_qty),
      loanNew: num(r.new), loanRepaid: num(r.rpya), loanBalance: num(r.remn), loanAmount: num(r.amt),
      loanBalanceChange: num(r.pre), supplyRate: num(r.shr_rt), balanceRate: num(r.remn_rt),
    })),
    truncated,
  };
}

// ── 순위 ─────────────────────────────────────────────

type Direction = 'up' | 'down';

/** ka10065 기관 구분 */
const RANK_INVESTORS: Record<string, string> = {
  foreign: '9000', 'foreign-firms': '9100', financial: '1000', trust: '3000', 'other-finance': '5000', bank: '4000',
  insurance: '2000', pension: '6000', government: '7000', corp: '7100', institution: '9999',
};

interface RankKind {
  apiId: string;
  path: string;
  listKey: string;
  markets: readonly Market[];
  defaultMarket: Market;
  /** 방향을 고를 수 있는 순위만 */
  directional: boolean;
  body: (market: string, dir: Direction, investor: string) => Record<string, string>;
  row: (r: Row, dir: Direction) => Record<string, unknown>;
  unit?: string;
}

const ALL_MARKETS = ['all', 'kospi', 'kosdaq'] as const;

const base = (r: Row) => ({ code: stripPrefix(r.stk_cd), name: str(r.stk_nm), price: price(r.cur_prc), change: num(r.pred_pre), changeRate: num(r.flu_rt) });

/**
 * ka90009 는 외국인·기관 × 순매수·순매도 네 순위가 한 줄에 나란히 온다. 그중 한 칸을 고른다.
 * 단위 금액 천만원, 수량 천주
 */
const foreignInstitution = (who: 'for' | 'orgn'): RankKind => ({
  apiId: 'ka90009', path: RKINFO, listKey: 'frgnr_orgn_trde_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
  body: (m) => ({ mrkt_tp: m, amt_qty_tp: '1', qry_dt_tp: '0', stex_tp: '1' }),
  row: (r, d) => {
    const p = `${who}_${d === 'up' ? 'netprps' : 'netslmt'}`;
    return { code: stripPrefix(r[`${p}_stk_cd`]), name: str(r[`${p}_stk_nm`]), netAmount: num(r[`${p}_amt`]), netQty: num(r[`${p}_qty`]) };
  },
  unit: '금액 천만원, 수량 천주',
});

const RANKINGS: Record<string, RankKind> = {
  change: {
    apiId: 'ka10027', path: RKINFO, listKey: 'pred_pre_flu_rt_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
    // sort_tp 1 상승률, 3 하락률
    body: (m, d) => ({ mrkt_tp: m, sort_tp: d === 'up' ? '1' : '3', trde_qty_cnd: '0000', stk_cnd: '0', crd_cnd: '0', updown_incls: '1', pric_cnd: '0', trde_prica_cnd: '0', stex_tp: '1' }),
    row: (r) => ({ ...base(r), volume: num(r.now_trde_qty), strength: num(r.cntr_str) }),
  },
  volume: {
    apiId: 'ka10030', path: RKINFO, listKey: 'tdy_trde_qty_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: false,
    // sort_tp 1 거래량, mang_stk_incls 0 = 관리종목 포함 (ka10032 와 반대)
    body: (m) => ({ mrkt_tp: m, sort_tp: '1', mang_stk_incls: '0', crd_tp: '0', trde_qty_tp: '0', pric_tp: '0', trde_prica_tp: '0', mrkt_open_tp: '0', stex_tp: '1' }),
    row: (r) => ({ ...base(r), volume: num(r.trde_qty), amount: num(r.trde_amt) }),
    unit: '거래금액 백만원',
  },
  amount: {
    apiId: 'ka10032', path: RKINFO, listKey: 'trde_prica_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: false,
    // mang_stk_incls 1 = 관리종목 포함
    body: (m) => ({ mrkt_tp: m, mang_stk_incls: '1', stex_tp: '1' }),
    row: (r) => ({ ...base(r), volume: num(r.now_trde_qty), amount: num(r.trde_prica) }),
    unit: '거래대금 백만원',
  },
  surge: {
    apiId: 'ka10023', path: RKINFO, listKey: 'trde_qty_sdnin', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
    // sort_tp 2 급증률, 4 급감률. tm_tp 2 = 전일 대비. trde_qty_tp 에 "전체"가 없어 가장 낮은 5(5천주 이상)
    body: (m, d) => ({ mrkt_tp: m, sort_tp: d === 'up' ? '2' : '4', tm_tp: '2', trde_qty_tp: '5', stk_cnd: '0', pric_tp: '0', stex_tp: '1' }),
    row: (r) => ({ ...base(r), prevVolume: num(r.prev_trde_qty), volume: num(r.now_trde_qty), surgeQty: num(r.sdnin_qty), surgeRate: num(r.sdnin_rt) }),
  },
  expected: {
    apiId: 'ka10029', path: RKINFO, listKey: 'exp_cntr_flu_rt_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
    // sort_tp 1 상승률, 4 하락률 (이 TR 에서 3 은 보합)
    body: (m, d) => ({ mrkt_tp: m, sort_tp: d === 'up' ? '1' : '4', trde_qty_cnd: '0', stk_cnd: '0', crd_cnd: '0', pric_cnd: '0', stex_tp: '1' }),
    row: (r) => ({
      code: stripPrefix(r.stk_cd), name: str(r.stk_nm), price: price(r.exp_cntr_pric), basePrice: price(r.base_pric),
      change: num(r.pred_pre), changeRate: num(r.flu_rt), volume: num(r.exp_cntr_qty),
    }),
  },
  credit: {
    apiId: 'ka10033', path: RKINFO, listKey: 'crd_rt_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: false,
    body: (m) => ({ mrkt_tp: m, trde_qty_tp: '0', stk_cnd: '0', updown_incls: '1', crd_cnd: '0', stex_tp: '1' }),
    row: (r) => ({ ...base(r), creditRate: num(r.crd_rt), volume: num(r.now_trde_qty) }),
  },
  'after-hours': {
    apiId: 'ka10098', path: RKINFO, listKey: 'ovt_sigpric_flu_rt_rank', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
    // sort_base 1 상승률, 3 하락률. 이 TR 에는 거래소구분이 없다
    body: (m, d) => ({ mrkt_tp: m, sort_base: d === 'up' ? '1' : '3', stk_cnd: '0', trde_qty_cnd: '0', crd_cnd: '0', trde_prica: '0' }),
    row: (r) => ({
      ...base(r), volume: num(r.acc_trde_qty), amount: num(r.acc_trde_prica), dayClose: price(r.tdy_close_pric), dayCloseChangeRate: num(r.tdy_close_pric_flu_rt),
    }),
    unit: '거래대금 백만원',
  },
  'after-market': {
    apiId: 'ka11310', path: RKINFO, listKey: 'result_list', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
    // qry_tp 1 상승률, 3 하락률. 통합(3) 기준으로만 제공
    body: (m, d) => ({
      mrkt_tp: m, qry_tp: d === 'up' ? '1' : '3', updown_incls: '1', stk_tp: '0', trde_qty_tp: '0', crd_tp: '0', pric_tp: '0', pric_cnd_usr: '0',
      mac_tp: '0', mac_cnd_usr: '0', trde_prica_tp: '0', trde_prica_cnd_usr: '0', stex_tp: '3',
    }),
    row: (r) => ({
      ...base(r), code: stripSuffix(r.stk_cd), volume: num(r.trde_qty), strength: num(r.cntr_str), volumeVsPrevDay: num(r.pred_rt), amount: num(r.trde_prica),
    }),
    unit: '거래대금 백만원',
  },
  foreign: foreignInstitution('for'),
  institution: foreignInstitution('orgn'),
  investor: {
    apiId: 'ka10065', path: RKINFO, listKey: 'opmr_invsr_trde_upper', markets: ALL_MARKETS, defaultMarket: 'all', directional: true,
    // trde_tp 1 순매수, 2 순매도. amt_qty_tp 1 = 금액(백만원)
    body: (m, d, investor) => ({ trde_tp: d === 'up' ? '1' : '2', mrkt_tp: m, orgn_tp: RANK_INVESTORS[investor], amt_qty_tp: '1' }),
    row: (r) => ({ code: stripPrefix(r.stk_cd), name: str(r.stk_nm), sellAmount: price(r.sel_qty), buyAmount: num(r.buy_qty), netAmount: num(r.netslmt) }),
    unit: '백만원',
  },
  streak: {
    apiId: 'ka10131', path: '/api/dostk/frgnistt', listKey: 'orgn_frgnr_cont_trde_prst', markets: ['kospi', 'kosdaq'], defaultMarket: 'kospi', directional: false,
    // dt 1 = 최근일, netslmt_tp 2 = 순매수(고정), stk_inds_tp 0 = 종목, amt_qty_tp 0 = 금액 (이 TR 은 0 이 금액)
    body: (m) => ({ dt: '1', mrkt_tp: m, netslmt_tp: '2', stk_inds_tp: '0', amt_qty_tp: '0', stex_tp: '1' }),
    row: (r) => ({
      code: stripPrefix(r.stk_cd), name: str(r.stk_nm), periodChangeRate: num(r.prid_stkpc_flu_rt),
      institutionStreakDays: num(r.orgn_cont_netprps_dys), institutionStreakAmount: num(r.orgn_cont_netprps_amt),
      foreignStreakDays: num(r.frgnr_cont_netprps_dys), foreignStreakAmount: num(r.frgnr_cont_netprps_amt),
      totalStreakDays: num(r.tot_cont_netprps_dys), totalStreakAmount: num(r.tot_cont_netprps_amt),
    }),
    unit: '금액 백만원',
  },
};
export const RANK_KINDS = Object.keys(RANKINGS);

export async function rankings(ctx: Ctx, kindRaw: string, q: Query) {
  if (!Object.hasOwn(RANKINGS, kindRaw)) throw new InputError(`순위 종류는 ${RANK_KINDS.join(', ')} 중 하나입니다.`);
  const kind = RANKINGS[kindRaw];
  const market = choice(q.market, kind.markets, kind.defaultMarket, 'market');
  if (!kind.directional && q.direction !== undefined) throw new InputError(`${kindRaw} 순위는 direction 을 받지 않습니다.`);
  const direction = choice<Direction>(q.direction, ['up', 'down'], 'up', 'direction');
  if (kindRaw !== 'investor' && q.investor !== undefined) throw new InputError('investor 는 investor 순위에만 씁니다.');
  const investor = choice(q.investor, Object.keys(RANK_INVESTORS), 'foreign', 'investor');
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, kind.apiId, kind.path, kind.body(MARKET_CODES[market], direction, investor), kind.listKey, { limit: count });
  return {
    kind: kindRaw, market, direction: kind.directional ? direction : null,
    ...(kindRaw === 'investor' ? { investor } : {}),
    ...(kind.unit ? { unit: kind.unit } : {}),
    // ka90009 처럼 칸마다 길이가 달라 끝이 빈 줄은 뺀다
    rows: rows.map((r) => kind.row(r, direction)).filter((r) => r.code !== '').map((r, i) => ({ rank: i + 1, ...r })),
    truncated,
  };
}

// ── 테마 ─────────────────────────────────────────────

function daysParam(raw: string | undefined): number | null {
  const msg = 'days 는 1~99 사이 정수입니다 (며칠 동안의 수익률).';
  const n = intParam(raw, msg);
  if (n !== null && (n < 1 || n > 99)) throw new InputError(msg);
  return n;
}

/** 테마 목록 (ka90001). 이름(q)이나 종목(code)으로 찾을 수 있다. days 를 주면 그 기간 수익률 순, 아니면 오늘 등락률 순 */
export async function themes(ctx: Ctx, q: Query) {
  const name = (q.q ?? '').trim();
  if (name.length > 40) throw new InputError('테마 이름은 40자까지입니다.');
  const code = q.code ? parseCode(q.code) : null;
  if (name && code) throw new InputError('q(테마 이름)와 code(종목) 중 하나만 넣으세요.');
  const days = daysParam(q.days);
  const direction = choice<Direction>(q.direction, ['up', 'down'], 'up', 'direction');
  const count = countParam(q.count);
  const body: Record<string, string> = { qry_tp: name ? '1' : code ? '2' : '0' };
  if (name) body.thema_nm = name;
  if (code) body.stk_cd = code;
  body.date_tp = String(days ?? 1);
  // 1 상위기간수익률, 2 하위기간수익률, 3 상위등락률, 4 하위등락률
  body.flu_pl_amt_tp = days === null ? (direction === 'up' ? '3' : '4') : direction === 'up' ? '1' : '2';
  body.stex_tp = '1';
  const { rows, truncated } = await pagedRows(ctx, 'ka90001', THME, body, 'thema_grp', { limit: count });
  return {
    days: days ?? 1, sort: days === null ? 'changeRate' : 'periodReturn', direction,
    rows: rows.map((r) => ({
      code: str(r.thema_grp_cd), name: str(r.thema_nm), stockCount: num(r.stk_num), changeRate: num(r.flu_rt),
      rising: num(r.rising_stk_num), falling: num(r.fall_stk_num), periodReturn: num(r.dt_prft_rt), mainStocks: str(r.main_stk),
    })),
    truncated,
  };
}

export function parseThemeCode(raw: string): string {
  const code = raw.trim();
  if (!/^\d{1,6}$/.test(code)) throw new InputError('테마 코드는 숫자입니다. themes 결과의 code 를 쓰세요.');
  return code;
}

/** 테마 구성 종목 (ka90002) */
export async function theme(ctx: Ctx, code: string, q: Query) {
  const days = daysParam(q.days) ?? 1;
  const { data: d } = await call(ctx, 'ka90002', THME, { date_tp: String(days), thema_grp_cd: code, stex_tp: '1' });
  const list = Array.isArray(d.thema_comp_stk) ? (d.thema_comp_stk as Row[]) : [];
  return {
    code, days, changeRate: num(d.flu_rt), periodReturn: num(d.dt_prft_rt),
    stocks: list.map((r) => ({ ...base(r), volume: num(r.acc_trde_qty), periodReturn: num(r.dt_prft_rt_n) })),
  };
}

// ── 업종 ─────────────────────────────────────────────

type Board = 'kospi' | 'kosdaq';
const boardParam = (raw: string | undefined) => choice<Board>(raw, ['kospi', 'kosdaq'], 'kospi', 'market');

/** 지수 값. 소수점 없이 100배로 오는 경우가 있어 hundredths 로 읽는다 */
const indexLevel = (v: unknown) => {
  const n = hundredths(v);
  return n === null ? null : Math.abs(n);
};

/** 코스피 또는 코스닥의 전 업종 지수 (ka20003). 거래량 천주, 거래대금 백만원 */
export async function sectors(ctx: Ctx, q: Query) {
  const market = boardParam(q.market);
  const { data } = await call(ctx, 'ka20003', SECT, { inds_cd: market === 'kospi' ? '001' : '101' });
  const list = Array.isArray(data.all_inds_idex) ? (data.all_inds_idex as Row[]) : [];
  return {
    market,
    rows: list.map((r) => ({
      code: str(r.stk_cd), name: str(r.stk_nm), price: indexLevel(r.cur_prc), change: hundredths(r.pred_pre), changeRate: num(r.flu_rt),
      volume: num(r.trde_qty), amount: num(r.trde_prica),
      rising: num(r.rising), unchanged: num(r.stdns), falling: num(r.fall), upperLimit: num(r.upl), lowerLimit: num(r.lst), listed: num(r.flo_stk_num),
    })),
  };
}

/** 업종코드 첫 자리 → ka20002 시장구분 (0 코스피, 1 코스닥, 2 코스피200) */
export function parseSectorCode(raw: string): { code: string; mrkt: string } {
  const code = raw.trim();
  const mrkt = /^\d{3}$/.test(code) ? ({ '0': '0', '1': '1', '2': '2' } as Record<string, string>)[code[0]] : undefined;
  if (!mrkt) throw new InputError('업종코드는 0·1·2 로 시작하는 3자리입니다 (예: 001 코스피 종합, 101 코스닥 종합, 201 코스피200). sectors 결과의 code 를 쓰세요.');
  return { code, mrkt };
}

/** 업종에 속한 종목 시세 (ka20002) */
export async function sectorStocks(ctx: Ctx, sector: { code: string; mrkt: string }, q: Query) {
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, 'ka20002', SECT, { mrkt_tp: sector.mrkt, inds_cd: sector.code, stex_tp: '1' }, 'inds_stkpc', { limit: count });
  return {
    code: sector.code,
    rows: rows.map((r) => ({
      ...base(r), volume: num(r.now_trde_qty), open: price(r.open_pric), high: price(r.high_pric), low: price(r.low_pric),
    })),
    truncated,
  };
}

/** 업종별 투자자 순매수 (ka10051). 금액 억원, 수량 천주 */
export async function sectorInvestors(ctx: Ctx, q: Query) {
  const market = boardParam(q.market);
  const by = byParam(q.by);
  const date = dateParam(q.date, 'date');
  const body: Record<string, string> = { mrkt_tp: market === 'kospi' ? '0' : '1', amt_qty_tp: by === 'amount' ? '0' : '1' };
  if (date) body.base_dt = date;
  body.stex_tp = '1';
  const { rows, truncated } = await pagedRows(ctx, 'ka10051', SECT, body, 'inds_netprps');
  return {
    market, by, unit: by === 'amount' ? '억원' : '천주', date,
    rows: rows.map((r) => ({
      code: stripSuffix(r.inds_cd), name: str(r.inds_nm), price: indexLevel(r.cur_prc), change: hundredths(r.pred_pre), changeRate: hundredths(r.flu_rt),
      volume: num(r.trde_qty),
      individual: num(r.ind_netprps), foreign: num(r.frgnr_netprps), institution: num(r.orgn_netprps), financialInvestment: num(r.sc_netprps),
      insurance: num(r.insrnc_netprps), investmentTrust: num(r.invtrt_netprps), bank: num(r.bank_netprps), otherFinance: num(r.jnsinkm_netprps),
      pensionFund: num(r.endw_netprps), otherCorp: num(r.etc_corp_netprps), domesticForeign: num(r.native_trmt_frgnr_netprps),
      government: num(r.natn_netprps), privateFund: num(r.samo_fund_netprps),
    })),
    truncated,
  };
}

// ── ETF ─────────────────────────────────────────────

/** 목록으로 오는 ETF 보기: api-id, 목록 키, 줄 변환 */
const ETF_ROW_VIEWS: Record<string, { apiId: string; listKey: string; row: (r: Row) => Record<string, unknown> }> = {
  daily: {
    apiId: 'ka40003', listKey: 'etfdaly_trnsn',
    // 추적오차율·추적지수 값은 100배 정수로 온다
    row: (r) => ({
      date: str(r.cntr_dt), price: price(r.cur_prc), change: num(r.pred_pre), changeRate: num(r.pre_rt), volume: num(r.trde_qty), nav: price(r.nav),
      gapRate: num(r.navetfdispty_rt), indexGapRate: num(r.navidex_dispty_rt), trackingErrorRate: hundredths(r.trace_eor_rt),
      indexPrice: indexLevel(r.trace_cur_prc), indexChange: hundredths(r.trace_pred_pre),
    }),
  },
  intraday: {
    apiId: 'ka40006', listKey: 'etftisl_trnsn',
    row: (r) => ({
      time: str(r.tm), price: price(r.close_pric), change: num(r.pred_pre), changeRate: num(r.flu_rt), volume: num(r.trde_qty), nav: price(r.nav),
      amount: num(r.trde_prica), gapRate: num(r.navetf), trackingErrorRate: num(r.trace), index: indexLevel(r.trace_idex), indexChange: hundredths(r.trace_idex_pred_pre),
    }),
  },
  trades: {
    apiId: 'ka40007', listKey: 'etftisl_cntr_array',
    row: (r) => ({ time: str(r.cntr_tm), price: price(r.cur_prc), change: num(r.pred_pre), volume: num(r.trde_qty), exchange: str(r.stex_tp) }),
  },
  investors: {
    apiId: 'ka40008', listKey: 'etfnetprps_qty_array',
    row: (r) => ({
      date: str(r.dt), price: price(r.cur_prc_n), change: num(r.pred_pre_n), volume: num(r.acc_trde_qty),
      foreignNetQty: num(r.for_netprps_qty), institutionNetQty: num(r.orgn_netprps_qty),
    }),
  },
  'intraday-investors': {
    apiId: 'ka40010', listKey: 'etftisl_trnsn',
    row: (r) => ({ price: price(r.cur_prc), change: num(r.pred_pre), volume: num(r.trde_qty), foreignNetQty: num(r.for_netprps) }),
  },
  nav: {
    apiId: 'ka40009', listKey: 'etfnavarray',
    row: (r) => ({
      nav: price(r.nav), navChange: num(r.navpred_pre), navChangeRate: num(r.navflu_rt), trackingErrorRate: num(r.trace_eor_rt), gapRate: num(r.dispty_rt),
      shares: num(r.stkcnt), basePrice: price(r.base_pric), foreignQty: num(r.for_rmnd_qty),
    }),
  },
};
export const ETF_VIEWS = ['info', 'returns', ...Object.keys(ETF_ROW_VIEWS)];

/** ka40001 기간: 0 1주, 1 1달, 2 6개월, 3 1년 */
const ETF_RETURN_PERIODS = [['0', '1w'], ['1', '1m'], ['2', '6m'], ['3', '1y']] as const;

export async function etf(ctx: Ctx, code: string, q: Query) {
  const view = choice(q.view, ETF_VIEWS, 'info', 'view');
  if (view === 'info') {
    const { data: d } = await call(ctx, 'ka40002', ETF, { stk_cd: code });
    return { code, view, name: str(d.stk_nm), indexName: str(d.etfobjt_idex_nm), etfTaxType: str(d.etftxon_type), etnTaxType: str(d.etntxon_type) };
  }
  if (view === 'returns') {
    // 수익률 TR 은 대상지수 코드가 필요해, 그 코드를 주는 시간대별체결(ka40007)을 먼저 부른다
    const { data: d } = await call(ctx, 'ka40007', ETF, { stk_cd: code });
    const indexCode = str(d.etfobjt_idex_cd);
    if (!indexCode) throw new InputError('키움이 이 종목의 ETF 대상지수 코드를 주지 않았습니다. ETF 종목코드가 맞는지 확인하세요.');
    const rows = [];
    for (const [dt, period] of ETF_RETURN_PERIODS) {
      const { data: r } = await call(ctx, 'ka40001', ETF, { stk_cd: code, etfobjt_idex_cd: indexCode, dt });
      const first = (Array.isArray(r.etfprft_rt_lst) && r.etfprft_rt_lst[0] ? r.etfprft_rt_lst[0] : {}) as Row;
      rows.push({ period, etfReturn: num(first.etfprft_rt), tradeReturn: num(first.cntr_prft_rt) });
    }
    return { code, view, indexCode, indexName: str(d.etfobjt_idex_nm), rows };
  }
  const v = ETF_ROW_VIEWS[view];
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, v.apiId, ETF, { stk_cd: code }, v.listKey, { limit: count });
  return { code, view, rows: rows.map(v.row), truncated };
}

/** 전체 ETF 시세 (ka40004) */
export async function etfList(ctx: Ctx, q: Query) {
  const count = countParam(q.count);
  const { rows, truncated } = await pagedRows(ctx, 'ka40004', ETF, {
    txon_type: '0', navpre: '0', mngmcomp: '0000', txon_yn: '0', trace_idex: '0', stex_tp: '1',
  }, 'etfall_mrpr', { limit: count });
  return {
    rows: rows.map((r) => ({
      code: stripPrefix(r.stk_cd), name: str(r.stk_nm), close: price(r.close_pric), change: num(r.pred_pre), changeRate: num(r.pre_rt),
      volume: num(r.trde_qty), nav: price(r.nav), trackingErrorRate: num(r.trace_eor_rt), indexName: str(r.trace_idex_nm), indexChangeRate: num(r.trace_flu_rt),
    })),
    truncated,
  };
}

// ── 뉴스 (키움 호출 한도 초당 1회) ─────────────────────────────

/** 검색어 길이 한도 40byte. 한글은 2byte 로 센다 (키움 쪽 한글 인코딩 기준으로 봄) */
function keywordBytes(s: string): number {
  let n = 0;
  for (const ch of s) n += ch.charCodeAt(0) < 0x80 ? 1 : 2;
  return n;
}

export async function news(ctx: Ctx, gate: TrGate, q: Query) {
  const keyword = (q.q ?? '').trim();
  if (keywordBytes(keyword) > 40) throw new InputError('뉴스 검색어는 영문 40자, 한글 20자까지입니다.');
  const code = q.code ? parseCode(q.code) : null;
  const date = dateParam(q.date, 'date');
  const press = q.press ?? '';
  if (press && !/^\d{1,2}$/.test(press)) throw new InputError('press(언론사 코드)는 숫자입니다 (예: 6 연합뉴스, 24 키움뉴스).');
  const count = countParam(q.count);
  const body: Record<string, string> = {};
  if (date) body.ssil = date;
  if (press) body.nwgbcd = press;
  if (keyword) {
    body.schkwd = keyword;
    body.jbbsgb = '3'; // 제목+내용
  }
  if (code) body.stk_cd = code;
  const { rows, truncated } = await gate.run(`${ctx.user.id}|ka07020`, () => pagedRows(ctx, 'ka07020', NEWS, body, 'result_list', { limit: count, maxPages: 1 }));
  return {
    rows: rows.map((r) => ({
      id: [r.ssil, r.nwck, r.nwgbcd, r.ngbcd].map(str).join('-'),
      date: str(r.ssil), time: str(r.ctim), title: str(r.nwobj), press: str(r.nwissr), category: str(r.nwissgb),
      code: str(r.stk_cd), stockName: str(r.hnam), ad: str(r.nwadgb) === '1',
    })),
    truncated,
  };
}

const NEWS_ID_RE = /^(\d{8})-(\d{1,12})-(\d{1,3})-(\d{1,3})$/;

export function parseNewsId(raw: string): string {
  const id = raw.trim();
  if (!NEWS_ID_RE.test(id)) throw new InputError('뉴스 id 는 news 결과의 id 를 그대로 쓰세요 (예: 20261117-00083000-24-02).');
  return id;
}

/** 뉴스 본문 (ka07021). 본문은 키움이 준 그대로 (HTML 일 수 있음) */
export async function newsDetail(ctx: Ctx, gate: TrGate, id: string) {
  const [, ssil, nwck, nwgbcd, ngbcd] = NEWS_ID_RE.exec(id)!;
  const { data: d } = await gate.run(`${ctx.user.id}|ka07021`, () => call(ctx, 'ka07021', NEWS, { dsgb: 'Y', ssil, nwck, nwgbcd, ngbcd }));
  return { id, title: str(d.nwobj), press: str(d.nwissr), code: str(d.stk_cd), stockName: str(d.hnam), body: str(d.nwbdy) };
}
