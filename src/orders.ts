/**
 * 어느 증권사도 건너뛸 수 없는 매수·매도 흐름: 미리보기(confirm 없으면 보내지 않음), 10초 안 같은 주문 막기, 주문 기록,
 * 한 번만 보내기(거절·알 수 없음 가르기). 증권사는 보내기와 체결 확인만 한다 (Ops.beginOrder 의 세션).
 * 취소·정정·예약 주문은 아직 여기를 거치지 않는다: 미리보기와 기록을 증권사 쪽(amendOrder, placeReservation,
 * cancelReservation)이 하고 sendOnce 만 함께 쓴다. 두 번째 증권사를 붙이기 전에 이것도 여기로 옮긴다.
 */

import type { OrderEntry, OrderLog } from './audit.ts';
import { BrokerError, type Broker, type OpCtx } from './brokers/types.ts';
import { ORDER_TYPE_INFO, type OrderInput } from './input.ts';
import type { BrokerId } from './store.ts';

/** 주문 기능이 앱 하나에서 함께 쓰는 것 (createApp 이 만들고 모든 증권사가 함께 쓴다) */
export interface OrderTools {
  log: OrderLog;
  now: () => number;
  /** 최근 보낸 매수·매도 → 보낸 시각 (같은 주문을 10초 안에 다시 보내지 않게) */
  recentOrders: Map<string, number>;
}

/** n: 증권사 짧은 이름 (Broker.shortName) */
const unknownMessage = (n: string) =>
  `${n} 응답을 받지 못해 주문 접수 여부를 알 수 없습니다. 잔고나 주문 내역을 먼저 확인하고, 다시 주문할지 사용자에게 물어보세요.`;

const DUPLICATE_WINDOW_MS = 10_000;
/** n: 증권사 짧은 이름 (Broker.shortName) */
const duplicateMessage = (n: string) => `같은 주문(종목·수량·유형·가격)을 10초 안에 다시 보내서 막았습니다. ${n}에는 보내지 않았습니다. `
  + '앞 주문이 들어갔는지 order-status, orders, fills 로 먼저 확인하고, 정말 한 번 더 주문하려면 사용자에게 확인받은 뒤 잠시 후 다시 보내세요.';

/** 같은 주문을 10초 안에 또 보내려 하면 true. 아니면 지금 보내는 것으로 적어 둔다 (결과와 상관없이) */
export function isDuplicate(tools: OrderTools, key: string): boolean {
  const now = tools.now();
  for (const [k, at] of tools.recentOrders) if (now - at >= DUPLICATE_WINDOW_MS) tools.recentOrders.delete(k);
  if (tools.recentOrders.has(key)) return true;
  tools.recentOrders.set(key, now);
  return false;
}

/** 기록 한 줄에서 결과 말고 나머지. 증권사(broker)는 꼭 넣는다 */
export type LogBase = Omit<OrderEntry, 'outcome' | 'orderNo' | 'message' | 'broker'> & { broker: BrokerId };

/** 접수됐을 때 기록할 번호(log)와 돌려줄 번호(reply), 증권사 메시지 */
export interface Sent<R> {
  log: Pick<OrderEntry, 'orderNo' | 'registeredDate'>;
  reply: R;
  message: string;
}

/** 주문 요청을 한 번만 보내고 결과를 기록한다. 실패해도 다시 보내지 않는다 */
export async function sendOnce<S, R>(send: () => Promise<Sent<R>>, base: LogBase, summary: S, log: OrderLog, unknownMsg: string) {
  try {
    const r = await send();
    const message = r.message;
    log.append({ ...base, outcome: 'accepted', ...r.log, message });
    return { status: 200 as const, body: { ok: true as const, outcome: 'accepted' as const, ...r.reply, message, order: summary } };
  } catch (e) {
    // 증권사가 거절한다고 답한 경우만 "거절". 그 밖(시간 초과·네트워크·5xx)은 접수 여부를 모른다
    if (e instanceof BrokerError && e.refused) {
      log.append({ ...base, outcome: 'rejected', orderNo: null, message: e.message });
      return { status: 502 as const, body: { ok: false as const, outcome: 'rejected' as const, error: e.message, order: summary } };
    }
    log.append({ ...base, outcome: 'unknown', orderNo: null, message: e instanceof Error ? e.message : String(e) });
    return { status: 504 as const, body: { ok: false as const, outcome: 'unknown' as const, error: unknownMsg, order: summary } };
  }
}

/**
 * 매수·매도. 라우트가 opOf 로 port 에 beginOrder 가 있는지 먼저 봤다.
 * arrivedAt: 이 요청이 서버에 도착한 시각 (Date.now 기준). 체결 기다림은 여기서부터 잰다 (묶기가 걸린 시간만큼 짧아진다)
 */
export async function placeOrder<C>(
  port: Broker<C>, ctx: OpCtx<C>, side: 'buy' | 'sell', order: OrderInput, tools: OrderTools, arrivedAt = Date.now(),
) {
  const summary = { side, code: order.code, qty: order.qty, type: order.type, price: order.price, mode: ctx.user.mode };
  if (!order.confirm) {
    return {
      status: 200 as const,
      body: {
        preview: true,
        order: summary,
        typeName: ORDER_TYPE_INFO[order.type].name,
        message: '아직 주문하지 않았습니다. 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.',
      },
    };
  }

  if (isDuplicate(tools, [ctx.user.id, side, order.code, order.qty, order.type, order.price ?? ''].join('|'))) {
    return { status: 409 as const, body: { ok: false, error: duplicateMessage(port.shortName), order: summary } };
  }

  const base: LogBase = {
    at: new Date().toISOString(),
    userId: ctx.user.id,
    userName: ctx.user.name,
    email: ctx.user.email,
    mode: ctx.user.mode,
    broker: port.id,
    side,
    code: order.code,
    qty: order.qty,
    type: order.type,
    price: order.price,
  };
  // 증권사 쪽 준비(실시간 체결 등록 등)는 보내기 전에
  const session = await port.ops.beginOrder!(ctx, side, order);
  try {
    // 여기서 한 번만 보낸다. 아래 어느 길로도 다시 보내지 않는다
    const sent = await sendOnce(async () => {
      const { orderNo, message } = await session.send();
      return { log: { orderNo }, reply: { orderNo }, message };
    }, base, summary, tools.log, unknownMessage(port.shortName));
    if (sent.status !== 200) return sent;
    // 접수 기록을 남긴 뒤에 확인한다
    const fill = await session.fill(sent.body.orderNo, arrivedAt);
    return { status: sent.status, body: { ...sent.body, fill } };
  } finally {
    session.close();
  }
}
