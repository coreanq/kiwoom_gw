/**
 * 계좌 내역 조회: 지난 날짜 체결(kt00009), 위탁종합거래내역(kt00015), 실현손익(ka10073·74·77), 매매일지(ka10170).
 * 모두 읽기만 한다. 금액 단위는 원.
 */

import { num, pagedRows, price, stripPrefix, type Ctx, type Row } from './operations.ts';
import { choice, dateParam, periodParams, str, type Query } from '../../input.ts';

const ACNT = '/api/dostk/acnt';

/** "13:07:47" → "130747" */
const compactTime = (v: unknown) => str(v).replace(/:/g, '');

/** 지난 날짜의 체결 하나하나 (kt00009, 체결만). 같은 주문이 여러 번에 나눠 체결되면 줄이 여러 개 */
export async function fillsOn(ctx: Ctx, date: string) {
  const { rows, truncated, first } = await pagedRows(ctx, 'kt00009', ACNT, {
    ord_dt: date, stk_bond_tp: '0', mrkt_tp: '0', sell_tp: '0', qry_tp: '1', dmst_stex_tp: '%',
  }, 'acnt_ord_cntr_prst_array');
  return {
    date,
    totals: { buyAmount: num(first.buy_engg_amt), sellAmount: num(first.sell_grntl_engg_amt), amount: num(first.engg_amt) },
    orders: rows.map((r) => {
      const io = str(r.io_tp_nm); // "현금매수", "현금매도" …
      const orig = str(r.orig_ord_no);
      return {
        orderNo: str(r.ord_no), fillNo: str(r.cntr_no), code: stripPrefix(r.stk_cd), name: str(r.stk_nm),
        side: io.includes('매수') ? 'buy' : io.includes('매도') ? 'sell' : null, orderType: str(r.trde_tp),
        orderQty: num(r.ord_qty), orderPrice: price(r.ord_uv), filledQty: num(r.cntr_qty), filledPrice: price(r.cntr_uv),
        time: compactTime(r.cntr_tm), originalOrderNo: /^0*$/.test(orig) ? null : orig, exchange: str(r.dmst_stex_tp),
      };
    }),
    truncated,
  };
}

/** kt00015 구분(tp): 0 전체, 3 매매, 4 매수, 5 매도, 1 입출금, 6 입금, 7 출금 */
const HISTORY_TYPES: Record<string, string> = { all: '0', trade: '3', buy: '4', sell: '5', cash: '1', deposit: '6', withdraw: '7' };

/** 위탁종합거래내역 (kt00015). 최근 거래부터 */
export async function history(ctx: Ctx, q: Query, today: string) {
  const { from, to } = periodParams(q, today, null);
  const type = choice(q.type, Object.keys(HISTORY_TYPES), 'all', 'type');
  const { rows, truncated } = await pagedRows(ctx, 'kt00015', ACNT, {
    strt_dt: from, end_dt: to, tp: HISTORY_TYPES[type], gds_tp: '0', dmst_stex_tp: '%', qry_sort_tp: '1',
  }, 'trst_ovrl_trde_prps_array');
  return {
    from, to, type,
    rows: rows.map((r) => ({
      date: str(r.trde_dt), tradeNo: str(r.trde_no), description: str(r.rmrk_nm), kind: str(r.trde_kind_nm),
      code: stripPrefix(r.stk_cd), name: str(r.stk_nm), qty: num(str(r.trde_qty_jwa_cnt).replace(/,/g, '')), unitPrice: num(str(r.trde_unit).replace(/,/g, '')),
      amount: num(r.trde_amt), fee: num(r.cmsn), tax: num(r.trde_agri_tax), settlement: num(r.exct_amt), cashBalance: num(r.entra_remn),
      fillDate: str(r.cntr_dt), time: compactTime(r.proc_tm),
    })),
    truncated,
  };
}

/** 종목별 실현손익 한 줄 (ka10073·ka10077 같은 칸) */
const stockPnlRow = (r: Row) => ({
  code: stripPrefix(r.stk_cd), name: str(r.stk_nm), qty: num(r.cntr_qty), buyPrice: num(r.buy_uv), sellPrice: num(r.cntr_pric),
  realizedPnl: num(r.tdy_sel_pl), pnlRate: num(r.pl_rt), fees: num(r.tdy_trde_cmsn), taxes: num(r.tdy_trde_tax),
});

/**
 * 기간 실현손익: 합계와 일별(ka10074), 종목별(ka10073, 하루면 시작일 = 종료일).
 * code 를 주면 그 종목의 종목별만 돌려준다 (계좌 전체 합계 totals·days 는 빼고 null)
 */
export async function realizedPnl(ctx: Ctx, q: Query, today: string, code: string | null) {
  const { from, to } = periodParams(q, today, null);
  const days = code ? null : await pagedRows(ctx, 'ka10074', ACNT, { strt_dt: from, end_dt: to }, 'dt_rlzt_pl');
  const body: Record<string, string> = code ? { stk_cd: code, strt_dt: from, end_dt: to } : { strt_dt: from, end_dt: to };
  const stocks = await pagedRows(ctx, 'ka10073', ACNT, body, 'dt_stk_rlzt_pl');
  const t = days?.first ?? {};
  return {
    from, to,
    totals: days && { buyAmount: num(t.tot_buy_amt), sellAmount: num(t.tot_sell_amt), realizedPnl: num(t.rlzt_pl), fees: num(t.trde_cmsn), taxes: num(t.trde_tax) },
    days: days && days.rows.map((r) => ({
      date: str(r.dt), buyAmount: num(r.buy_amt), sellAmount: num(r.sell_amt), realizedPnl: num(r.tdy_sel_pl), fees: num(r.tdy_trde_cmsn), taxes: num(r.tdy_trde_tax),
    })),
    ...(code ? { note: '종목을 정하면 계좌 전체 합계(totals, days)는 빼고 그 종목(stocks)만 돌려줍니다.' } : {}),
    stocks: stocks.rows.map((r) => ({ date: str(r.dt), ...stockPnlRow(r) })),
    truncated: (days?.truncated ?? false) || stocks.truncated,
  };
}

/** 오늘 한 종목의 실현손익 상세 (ka10077) */
export async function todayPnl(ctx: Ctx, code: string) {
  const { rows, first } = await pagedRows(ctx, 'ka10077', ACNT, { stk_cd: code }, 'tdy_rlzt_pl_dtl');
  return { code, realizedPnl: num(first.tdy_rlzt_pl), rows: rows.map(stockPnlRow) };
}

/** 매매일지 (ka10170). 날짜가 없으면 오늘. 키움은 최근 2개월까지 준다. ottks_tp 2 = 당일매도 전체, ch_crd_tp 0 = 현금·신용 전체 */
export async function journal(ctx: Ctx, q: Query, today: string) {
  const date = dateParam(q.date, 'date');
  const body: Record<string, string> = date ? { base_dt: date } : {};
  body.ottks_tp = '2';
  body.ch_crd_tp = '0';
  const { rows, truncated, first: t } = await pagedRows(ctx, 'ka10170', ACNT, body, 'tdy_trde_diary');
  return {
    date: date ?? today,
    totals: {
      sellAmount: num(t.tot_sell_amt), buyAmount: num(t.tot_buy_amt), feesAndTaxes: num(t.tot_cmsn_tax), settlement: num(t.tot_exct_amt),
      pnl: num(t.tot_pl_amt), pnlRate: num(t.tot_prft_rt),
    },
    rows: rows.map((r) => ({
      code: stripPrefix(r.stk_cd), name: str(r.stk_nm), buyAvgPrice: num(r.buy_avg_pric), buyQty: num(r.buy_qty), sellAvgPrice: num(r.sel_avg_pric),
      sellQty: num(r.sell_qty), feesAndTaxes: num(r.cmsn_alm_tax), pnl: num(r.pl_amt), sellAmount: num(r.sell_amt), buyAmount: num(r.buy_amt), pnlRate: num(r.prft_rt),
    })),
    truncated,
  };
}
