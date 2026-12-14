/**
 * 증권사 기능 표: /api 핸들러 하나에 기능 하나. 첫 인자는 OpCtx, 나머지는 증권사와 상관없이 읽은 값이다.
 * 증권사마다 형식이 다른 값(지수 코드, 주문번호, 조건식 번호, 테마·업종 코드, 뉴스 id, 취소·정정·예약 본문)은
 * 받은 그대로 넘기고 증권사가 읽는다. 결과 모양은 지금 키움 함수가 돌려주는 모양이 계약이다.
 */

import type { AmendAction, AvailableQuery, ChartQuery, OrderInput, Query } from '../input.ts';
import type * as history from './kiwoom/account-history.ts';
import type * as market from './kiwoom/market-data.ts';
import type * as ops from './kiwoom/operations.ts';
import type { OpCtx } from './types.ts';

type Out<F extends (...args: any[]) => unknown> = Promise<Awaited<ReturnType<F>>>;

type Side = 'buy' | 'sell';

/** 주문 하나를 보내는 동안의 증권사 쪽 상태 (키움: 실시간 체결 대기). begin 은 보내기 전에 부른다 */
export interface OrderSession {
  /** 한 번 보낸다. 거절·실패는 던진다 (다시 보내지 않는다) */
  send(): Promise<{ orderNo: string | null; message: string }>;
  /** 접수 기록 뒤 체결 확인 (조회만) */
  fill(orderNo: string | null, arrivedAt: number): Promise<unknown>;
  close(): void;
}

export interface Ops<C = unknown> {
  accountNumbers: (ctx: OpCtx<C>) => Out<typeof ops.accountNumbers>;
  stockInfo: (ctx: OpCtx<C>, code: string) => Out<typeof ops.stockInfo>;
  /** q: 라우트가 공개 API 의 차트 어휘로 읽은 질의 (그 증권사 표에 있는 값인지도 라우트가 확인했다) */
  stockChart: (ctx: OpCtx<C>, code: string, q: ChartQuery) => Out<typeof ops.stockChart>;
  orderbook: (ctx: OpCtx<C>, code: string) => Out<typeof ops.orderbook>;
  stockProfile: (ctx: OpCtx<C>, code: string) => Out<typeof ops.stockProfile>;
  searchStocks: (ctx: OpCtx<C>, q: string) => Out<typeof ops.searchStocks>;
  stockInvestors: (ctx: OpCtx<C>, code: string, q: Query, today: string) => Out<typeof market.stockInvestors>;
  stockInvestorsTotal: (ctx: OpCtx<C>, code: string, q: Query, today: string) => Out<typeof market.stockInvestorsTotal>;
  marketInvestors: (ctx: OpCtx<C>, q: Query) => Out<typeof market.marketInvestors>;
  strength: (ctx: OpCtx<C>, code: string, q: Query) => Out<typeof market.strength>;
  afterHours: (ctx: OpCtx<C>, code: string) => Out<typeof market.afterHours>;
  shortSelling: (ctx: OpCtx<C>, code: string, q: Query, now: number) => Out<typeof market.shortSelling>;
  credit: (ctx: OpCtx<C>, code: string, q: Query, today: string) => Out<typeof market.credit>;
  rankings: (ctx: OpCtx<C>, kind: string, q: Query) => Out<typeof market.rankings>;
  themes: (ctx: OpCtx<C>, q: Query) => Out<typeof market.themes>;
  /** code: 테마 코드 그대로 */
  theme: (ctx: OpCtx<C>, code: string, q: Query) => Out<typeof market.theme>;
  sectors: (ctx: OpCtx<C>, q: Query) => Out<typeof market.sectors>;
  /** code: 업종코드 그대로 */
  sectorStocks: (ctx: OpCtx<C>, code: string, q: Query) => Out<typeof market.sectorStocks>;
  sectorInvestors: (ctx: OpCtx<C>, q: Query) => Out<typeof market.sectorInvestors>;
  etf: (ctx: OpCtx<C>, code: string, q: Query) => Out<typeof market.etf>;
  etfList: (ctx: OpCtx<C>, q: Query) => Out<typeof market.etfList>;
  news: (ctx: OpCtx<C>, q: Query) => Out<typeof market.news>;
  /** id: 뉴스 id 그대로 */
  newsDetail: (ctx: OpCtx<C>, id: string) => Out<typeof market.newsDetail>;
  /** code: 지수 코드 그대로 */
  indexInfo: (ctx: OpCtx<C>, code: string) => Out<typeof ops.indexInfo>;
  /** code: 지수 코드 그대로, q: 라우트가 읽은 차트 질의 (stockChart 와 같다) */
  indexChart: (ctx: OpCtx<C>, code: string, q: ChartQuery) => Out<typeof ops.indexChart>;
  balance: (ctx: OpCtx<C>) => Out<typeof ops.balance>;
  cash: (ctx: OpCtx<C>) => Out<typeof ops.cash>;
  history: (ctx: OpCtx<C>, q: Query, today: string) => Out<typeof history.history>;
  realizedPnl: (ctx: OpCtx<C>, q: Query, today: string, code: string | null) => Out<typeof history.realizedPnl>;
  todayPnl: (ctx: OpCtx<C>, code: string) => Out<typeof history.todayPnl>;
  journal: (ctx: OpCtx<C>, q: Query, today: string) => Out<typeof history.journal>;
  openOrders: (ctx: OpCtx<C>) => Out<typeof ops.openOrders>;
  filledOrders: (ctx: OpCtx<C>) => Out<typeof ops.filledOrders>;
  fillsOn: (ctx: OpCtx<C>, date: string) => Out<typeof history.fillsOn>;
  /** orderNo: 주문번호 그대로, code: 종목코드 그대로 (주문번호를 먼저 읽는다) */
  orderStatus: (ctx: OpCtx<C>, orderNo: string, code: string) => Out<typeof ops.orderStatus>;
  available: (ctx: OpCtx<C>, q: AvailableQuery) => Out<typeof ops.available>;
  /** 매수·매도 하나의 증권사 쪽 세션. 미리보기·이중 주문 막기·기록·한 번만 보내기는 src/orders.ts 의 placeOrder 가 한다 */
  beginOrder: (ctx: OpCtx<C>, side: Side, order: OrderInput) => Promise<OrderSession>;
  /** body: 요청 본문 그대로 */
  amendOrder: (ctx: OpCtx<C>, action: AmendAction, body: unknown) => Out<typeof ops.amendOrder>;
  reservations: (ctx: OpCtx<C>, date: string | null, today: string, registered: string | null) => Out<typeof ops.reservations>;
  /** body: 요청 본문 그대로 */
  placeReservation: (ctx: OpCtx<C>, side: Side, body: unknown) => Out<typeof ops.placeReservation>;
  /** body: 요청 본문 그대로 */
  cancelReservation: (ctx: OpCtx<C>, body: unknown) => Out<typeof ops.cancelReservation>;
  conditionList: (ctx: OpCtx<C>) => Out<typeof ops.conditionList>;
  /** seq: 조건식 번호 그대로 */
  conditionSearch: (ctx: OpCtx<C>, seq: string) => Out<typeof ops.conditionSearch>;
  realtimeProbe: (ctx: OpCtx<C>) => Out<typeof ops.realtimeProbe>;
}
