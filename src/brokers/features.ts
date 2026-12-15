/**
 * 증권사별 기능 표: 어떤 증권사가 어떤 기능을 하는가. 이 표 하나가 501(없는 기능), 400(일부 값만 되는 기능),
 * GET /api/me 의 features 를 모두 정한다.
 */

import type { Ops } from './ops.ts';

/** 에이전트에게 보이는 기능 이름 (stock_openapi_gw.py 명령 이름에 맞춤). 공개 계약이라 바꾸지 않는다 */
export const FEATURES = {
  search: '종목 검색', stock: '종목 시세', chart: '차트', orderbook: '호가', profile: '종목 상장 정보',
  index: '지수', 'index-chart': '지수 차트',
  investors: '종목별 투자자 수급', 'investors-total': '기간 합계 투자자 수급', 'market-investors': '장중 투자자별 매매',
  strength: '체결강도', 'after-hours': '시간외단일가', short: '공매도', credit: '신용융자',
  rank: '순위', themes: '테마', sectors: '업종', 'sector-investors': '업종별 투자자 수급', etf: 'ETF', news: '뉴스',
  balance: '잔고', cash: '예수금', history: '거래내역', pnl: '실현손익', journal: '매매일지',
  orders: '주문 조회', available: '주문가능금액', order: '매수·매도', amend: '정정·취소',
  reservations: '예약주문', conditions: '조건검색', probe: '실시간 접속 확인',
} as const;

export type Feature = keyof typeof FEATURES;

/** true = 됨, false = 안 됨, 배열 = 이 값들만 됨 */
export type FeatureSupport = boolean | readonly string[];

export type FeatureTable = Record<Feature, FeatureSupport>;

/** 기능 → 그 기능을 처리하는 Ops 이름들 (accountNumbers 는 GET /api/me 가 쓰므로 어느 기능에도 없다) */
export const FEATURE_OPS: Record<Feature, readonly (keyof Ops)[]> = {
  search: ['searchStocks'],
  stock: ['stockInfo'],
  chart: ['stockChart'],
  orderbook: ['orderbook'],
  profile: ['stockProfile'],
  index: ['indexInfo'],
  'index-chart': ['indexChart'],
  investors: ['stockInvestors'],
  'investors-total': ['stockInvestorsTotal'],
  'market-investors': ['marketInvestors'],
  strength: ['strength'],
  'after-hours': ['afterHours'],
  short: ['shortSelling'],
  credit: ['credit'],
  rank: ['rankings'],
  themes: ['themes', 'theme'],
  sectors: ['sectors', 'sectorStocks'],
  'sector-investors': ['sectorInvestors'],
  etf: ['etf', 'etfList'],
  news: ['news', 'newsDetail'],
  balance: ['balance'],
  cash: ['cash'],
  history: ['history'],
  pnl: ['realizedPnl', 'todayPnl'],
  journal: ['journal'],
  orders: ['openOrders', 'filledOrders', 'fillsOn', 'orderStatus'],
  available: ['available'],
  order: ['beginOrder'],
  amend: ['amendOrder'],
  reservations: ['reservations', 'placeReservation', 'cancelReservation'],
  conditions: ['conditionList', 'conditionSearch'],
  probe: ['realtimeProbe'],
};
