/**
 * 증권사 기능 표: /api 핸들러 하나에 기능 하나. 첫 인자는 OpCtx, 나머지는 증권사와 상관없이 읽은 값이다.
 * 증권사마다 형식이 다른 값(지수 코드, 주문번호, 조건식 번호, 테마·업종 코드, 뉴스 id, 취소·정정·예약 본문)은
 * 받은 그대로 넘기고 증권사가 읽는다. 결과 모양은 지금 키움 함수가 돌려주는 모양이 계약이다
 * (시세 일곱 기능과 계좌·주문 조회 여섯 기능은 src/brokers/results.ts: 같은 모양에, 증권사가 주지 않는 값은 null).
 */

import type { AmendAction, AvailableQuery, ChartQuery, OrderInput, Query } from '../input.ts';
import type { PreparedOrder } from '../orders.ts';
import type * as history from './kiwoom/account-history.ts';
import type * as market from './kiwoom/market-data.ts';
import type * as ops from './kiwoom/operations.ts';
import type {
  AvailableResult, BalanceResult, FillsOnResult, IndexChartResult, IndexInfoResult, OrderbookResult, OrderListResult, OrderStatusResult,
  SearchStocksResult, StockChartResult, StockInfoResult, StockProfileResult,
} from './results.ts';
import type { OpCtx } from './types.ts';

type Out<F extends (...args: any[]) => unknown> = Promise<Awaited<ReturnType<F>>>;

type Side = 'buy' | 'sell';

/**
 * 주문 하나를 보내는 동안의 증권사 쪽 상태 (키움: 실시간 체결 대기). begin 은 보내기 전에 부른다.
 * beginOrder 와 fill 은 아무것도 보내지 않는다 (보내기는 send 한 번뿐). fill 과 close 는 던져도 된다:
 * 공통 코드(src/orders.ts)가 접수된 답을 그대로 두고 넘어간다
 */
export interface OrderSession {
  /** 한 번 보낸다. 거절·실패는 던진다 (다시 보내지 않는다) */
  send(): Promise<{ orderNo: string | null; message: string }>;
  /** 접수 기록 뒤 체결 확인 (조회만). 던지면 fill 은 { status: 'unknown', error } */
  fill(orderNo: string | null, arrivedAt: number): Promise<unknown>;
  /** 던져도, 거절되는 promise 를 돌려줘도 답은 바뀌지 않는다 */
  close(): void;
}

/**
 * beginOrder, 세션의 fill, PreparedOrder 만들기(amendOrder, placeReservation, cancelReservation)는 아무것도 보내지 않는다.
 * 미리보기·이중 주문 막기·기록·한 번만 보내기는 src/orders.ts (placeOrder, runPrepared)가 하고, 보낼지(confirm)는
 * 증권사가 아니라 라우트가 요청 본문에서 직접 읽는다.
 * fill 과 close 는 던져도 되고 공통 코드가 견딘다
 */
export interface Ops<C = unknown> {
  accountNumbers: (ctx: OpCtx<C>) => Out<typeof ops.accountNumbers>;
  stockInfo: (ctx: OpCtx<C>, code: string) => Promise<StockInfoResult>;
  /** q: 라우트가 공개 API 의 차트 어휘로 읽은 질의 (그 증권사 표에 있는 값인지도 라우트가 확인했다) */
  stockChart: (ctx: OpCtx<C>, code: string, q: ChartQuery) => Promise<StockChartResult>;
  orderbook: (ctx: OpCtx<C>, code: string) => Promise<OrderbookResult>;
  stockProfile: (ctx: OpCtx<C>, code: string) => Promise<StockProfileResult>;
  searchStocks: (ctx: OpCtx<C>, q: string) => Promise<SearchStocksResult>;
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
  indexInfo: (ctx: OpCtx<C>, code: string) => Promise<IndexInfoResult>;
  /** code: 지수 코드 그대로, q: 라우트가 읽은 차트 질의 (stockChart 와 같다) */
  indexChart: (ctx: OpCtx<C>, code: string, q: ChartQuery) => Promise<IndexChartResult>;
  balance: (ctx: OpCtx<C>) => Promise<BalanceResult>;
  cash: (ctx: OpCtx<C>) => Out<typeof ops.cash>;
  history: (ctx: OpCtx<C>, q: Query, today: string) => Out<typeof history.history>;
  realizedPnl: (ctx: OpCtx<C>, q: Query, today: string, code: string | null) => Out<typeof history.realizedPnl>;
  todayPnl: (ctx: OpCtx<C>, code: string) => Out<typeof history.todayPnl>;
  journal: (ctx: OpCtx<C>, q: Query, today: string) => Out<typeof history.journal>;
  openOrders: (ctx: OpCtx<C>) => Promise<OrderListResult>;
  filledOrders: (ctx: OpCtx<C>) => Promise<OrderListResult>;
  fillsOn: (ctx: OpCtx<C>, date: string) => Promise<FillsOnResult>;
  /** orderNo: 주문번호 그대로, code: 종목코드 그대로 (주문번호를 먼저 읽는다) */
  orderStatus: (ctx: OpCtx<C>, orderNo: string, code: string) => Promise<OrderStatusResult>;
  available: (ctx: OpCtx<C>, q: AvailableQuery) => Promise<AvailableResult>;
  /** 매수·매도 하나의 증권사 쪽 세션. 미리보기·이중 주문 막기·기록·한 번만 보내기는 src/orders.ts 의 placeOrder 가 한다 */
  beginOrder: (ctx: OpCtx<C>, side: Side, order: OrderInput) => Promise<OrderSession>;
  /** body: 요청 본문 그대로. 읽어서 설명만 돌려준다 (보내기는 src/orders.ts 의 runPrepared) */
  amendOrder: (ctx: OpCtx<C>, action: AmendAction, body: unknown) => PreparedOrder | Promise<PreparedOrder>;
  reservations: (ctx: OpCtx<C>, date: string | null, today: string, registered: string | null) => Out<typeof ops.reservations>;
  /** body: 요청 본문 그대로. 읽어서 설명만 돌려준다 (보내기는 src/orders.ts 의 runPrepared) */
  placeReservation: (ctx: OpCtx<C>, side: Side, body: unknown) => PreparedOrder | Promise<PreparedOrder>;
  /** body: 요청 본문 그대로. 읽어서 설명만 돌려준다 (보내기는 src/orders.ts 의 runPrepared) */
  cancelReservation: (ctx: OpCtx<C>, body: unknown) => PreparedOrder | Promise<PreparedOrder>;
  conditionList: (ctx: OpCtx<C>) => Out<typeof ops.conditionList>;
  /** seq: 조건식 번호 그대로 */
  conditionSearch: (ctx: OpCtx<C>, seq: string) => Out<typeof ops.conditionSearch>;
  realtimeProbe: (ctx: OpCtx<C>) => Out<typeof ops.realtimeProbe>;
}
