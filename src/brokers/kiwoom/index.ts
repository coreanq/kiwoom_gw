/**
 * 키움증권 브로커: 키움 키 모양·지문·증명과, /api 기능을 키움 함수에 잇는 표.
 * 앱 하나에서 함께 쓰는 것(종목 목록, 초당 1회 TR 줄, 조건검색 기억, 체결 확인 시간)은 여기서 한 번 만든다.
 * 주문 기록·이중 주문 표(OrderTools)는 createApp 이 useOrderTools 로 준다.
 */

import { AuthError, KEY_FORMAT_MESSAGE } from '../../auth.ts';
import { CHART_UNITS, INDEX_CHART_PERIODS, parseCode, STOCK_CHART_PERIODS, type ChartPeriod } from '../../input.ts';
import type { OrderTools } from '../../orders.ts';
import { sha256 } from '../../store.ts';
import { TrGate } from '../../tr-gate.ts';
import { FEATURES, type Feature, type FeatureTable } from '../features.ts';
import type { Ops } from '../ops.ts';
import type { Broker, OpCtx } from '../types.ts';
import { fillsOn, history, journal, realizedPnl, todayPnl } from './account-history.ts';
import type { KiwoomClient } from './client.ts';
import {
  afterHours, credit, etf, etfList, marketInvestors, news, newsDetail, parseNewsId, parseSectorCode, parseThemeCode, rankings, sectorInvestors,
  sectors, sectorStocks, shortSelling, stockInvestors, stockInvestorsTotal, strength, theme, themes,
} from './market-data.ts';
import {
  accountNumbers, amendOrder, available, balance, beginOrder, cancelReservation, cash, ConditionMemory, conditionList, conditionSearch, filledOrders,
  indexChart, indexInfo, openOrders, orderbook, orderStatus, parseAmend, parseIndexCode, parseOrderNo, parseReservation,
  ORDER_TYPES, parseReserveCancel, parseSeq, placeReservation, realtimeProbe, reservations, searchStocks, stockChart, stockInfo,
  StockList, stockProfile, type Ctx, type FillTiming, type FillWaitTiming,
} from './operations.ts';

export interface KiwoomCreds {
  appKey: string;
  secretKey: string;
}

/** 키 원문 대신 저장하는 지문 */
export function keyFingerprint(appKey: string): string {
  return sha256(`kiwoom-app-key:${appKey}`);
}

export interface KiwoomBrokerDeps {
  client: KiwoomClient;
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

/** 매수·매도 접수 뒤 체결 확인: 보낸 뒤 약 0.3초, 1초, 2.5초에 한 번씩 */
const FILL_CHECK_WAITS_MS = [300, 700, 1500];

/**
 * 매수·매도 waitSec: 실시간 접속 준비 3초까지, waitSec 1 = 1초, 접속이 끊기면 2초마다 조회.
 * 준비·주문·기다림 전체를 요청을 받은 때부터 40초 안에 끝낸다 (그 뒤 조회 한 번까지 클라이언트 시간 제한 60초보다 짧게)
 */
const FILL_WAIT_TIMING: FillWaitTiming = { setupMs: 3000, secondMs: 1000, pollMs: 2000, budgetMs: 40_000 };

/** 초당 1회 한도 TR 사이 간격. 키움 한도보다 조금 넉넉히 */
const SLOW_TR_GAP_MS = 1100;

/** 실시간 확인에서 두 번째 접속 뒤 첫 접속을 지켜보는 시간 */
const PROBE_WAIT_MS = 3000;

/** 기간 → 고를 수 있는 값: 단위가 없는 기간은 `day`, 단위가 있는 기간은 `minute:5` 처럼 */
const chartValues = (periods: readonly ChartPeriod[]) =>
  periods.flatMap((p) => CHART_UNITS[p]?.map((u) => `${p}:${u}`) ?? [p]);

/**
 * 키움은 모든 기능이 된다. 값이 일부만 되는 것은 차트·주문 유형뿐이고, 표는 키움 표에서 만든다.
 * rank·index 는 true: 값(순위 종류·지수 코드)은 키움 함수가 지금 메시지로 읽는다.
 */
const KIWOOM_FEATURES: FeatureTable = {
  ...(Object.fromEntries((Object.keys(FEATURES) as Feature[]).map((f) => [f, true])) as Record<Feature, true>),
  chart: chartValues(STOCK_CHART_PERIODS),
  'index-chart': chartValues(INDEX_CHART_PERIODS),
  order: Object.keys(ORDER_TYPES),
};

export function kiwoomBroker(deps: KiwoomBrokerDeps): Broker<KiwoomCreds> {
  const { client } = deps;
  const now = deps.now ?? Date.now;
  const stockList = new StockList(now);
  const fillTiming: FillTiming = { fillWaitsMs: deps.fillCheckWaitsMs ?? FILL_CHECK_WAITS_MS, fillWait: { ...FILL_WAIT_TIMING, ...deps.fillWaitTiming } };
  /** createApp 이 useOrderTools 로 주는 주문 기록·시계·이중 주문 표 (매수·매도와 같은 것. 따로 만들지 않는다) */
  let orderTools: OrderTools | null = null;
  const tools = (): OrderTools => {
    if (!orderTools) throw new Error('kiwoomBroker: useOrderTools 를 받기 전에는 취소·정정·예약을 보낼 수 없습니다.');
    return orderTools;
  };
  const conditionMemory = new ConditionMemory(now);
  const slowTrs = new TrGate(deps.slowTrGapMs ?? SLOW_TR_GAP_MS);
  const probeWaitMs = deps.probeWaitMs ?? PROBE_WAIT_MS;
  /** 키움 함수가 받는 ctx */
  const k = (ctx: OpCtx<KiwoomCreds>): Ctx => ({ client, user: ctx.user, creds: ctx.creds });

  // 키움 형식의 값(지수 코드, 주문번호, 조건식 번호, 테마·업종 코드, 뉴스 id, 본문)은 여기서 읽는다.
  // 인자는 왼쪽부터 계산되므로, 값 둘을 읽는 기능도 예전 라우트와 같은 순서로 오류를 낸다
  const ops: Ops<KiwoomCreds> = {
    accountNumbers: (ctx) => accountNumbers(k(ctx)),
    stockInfo: (ctx, code) => stockInfo(k(ctx), code),
    stockChart: (ctx, code, q) => stockChart(k(ctx), code, q),
    orderbook: (ctx, code) => orderbook(k(ctx), code),
    stockProfile: (ctx, code) => stockProfile(k(ctx), code),
    searchStocks: (ctx, q) => searchStocks(k(ctx), stockList, q),
    stockInvestors: (ctx, code, q, today) => stockInvestors(k(ctx), code, q, today),
    stockInvestorsTotal: (ctx, code, q, today) => stockInvestorsTotal(k(ctx), code, q, today),
    marketInvestors: (ctx, q) => marketInvestors(k(ctx), q),
    strength: (ctx, code, q) => strength(k(ctx), code, q),
    afterHours: (ctx, code) => afterHours(k(ctx), code),
    shortSelling: (ctx, code, q, nowMs) => shortSelling(k(ctx), code, q, nowMs),
    credit: (ctx, code, q, today) => credit(k(ctx), code, q, today),
    rankings: (ctx, kind, q) => rankings(k(ctx), kind, q),
    themes: (ctx, q) => themes(k(ctx), q),
    theme: (ctx, code, q) => theme(k(ctx), parseThemeCode(code), q),
    sectors: (ctx, q) => sectors(k(ctx), q),
    sectorStocks: (ctx, code, q) => sectorStocks(k(ctx), parseSectorCode(code), q),
    sectorInvestors: (ctx, q) => sectorInvestors(k(ctx), q),
    etf: (ctx, code, q) => etf(k(ctx), code, q),
    etfList: (ctx, q) => etfList(k(ctx), q),
    news: (ctx, q) => news(k(ctx), slowTrs, q),
    newsDetail: (ctx, id) => newsDetail(k(ctx), slowTrs, parseNewsId(id)),
    indexInfo: (ctx, code) => indexInfo(k(ctx), parseIndexCode(code)),
    indexChart: (ctx, code, q) => indexChart(k(ctx), parseIndexCode(code), q),
    balance: (ctx) => balance(k(ctx)),
    cash: (ctx) => cash(k(ctx)),
    history: (ctx, q, today) => history(k(ctx), q, today),
    realizedPnl: (ctx, q, today, code) => realizedPnl(k(ctx), q, today, code),
    todayPnl: (ctx, code) => todayPnl(k(ctx), code),
    journal: (ctx, q, today) => journal(k(ctx), q, today),
    openOrders: (ctx) => openOrders(k(ctx)),
    filledOrders: (ctx) => filledOrders(k(ctx)),
    fillsOn: (ctx, date) => fillsOn(k(ctx), date),
    orderStatus: (ctx, orderNo, code) => orderStatus(k(ctx), parseOrderNo(orderNo), parseCode(code)),
    available: (ctx, q) => available(k(ctx), q),
    beginOrder: (ctx, side, order) => beginOrder(k(ctx), side, order, fillTiming),
    amendOrder: (ctx, action, body) => amendOrder(k(ctx), action, parseAmend(action, body), tools()),
    reservations: (ctx, date, today, registered) => reservations(k(ctx), slowTrs, date, today, registered),
    placeReservation: (ctx, side, body) => placeReservation(k(ctx), side, parseReservation(body), tools()),
    cancelReservation: (ctx, body) => cancelReservation(k(ctx), parseReserveCancel(body), tools(), slowTrs),
    conditionList: (ctx) => conditionList(k(ctx)),
    conditionSearch: (ctx, seq) => conditionSearch(k(ctx), parseSeq(seq), conditionMemory),
    realtimeProbe: (ctx) => realtimeProbe(k(ctx), probeWaitMs),
  };

  return {
    id: 'kiwoom',
    name: '키움증권',
    shortName: '키움',
    modes: ['mock', 'real'],
    parseCreds: (parts) => {
      const [appKey, secretKey] = parts;
      if (parts.length !== 2 || !appKey || !secretKey) throw new AuthError(400, KEY_FORMAT_MESSAGE);
      return { appKey, secretKey };
    },
    fingerprint: (creds) => keyFingerprint(creds.appKey),
    prove: async (user, creds) => {
      await client.token(user.id, user.mode, creds);
    },
    dropUser: (userId) => client.dropUser(userId),
    features: KIWOOM_FEATURES,
    ops,
    useOrderTools: (t) => {
      orderTools = t;
    },
  };
}
