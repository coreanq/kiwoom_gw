/**
 * 중계 서버가 제공하는 기능 전부. 호출자가 api-id 나 경로를 고를 수 없다 (정해진 것만).
 */

import type { KiwoomCreds } from './auth.ts';
import type { OrderLog } from './audit.ts';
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

export interface OrderInput {
  code: string;
  qty: number;
  type: 'market' | 'limit';
  price: number | null;
  confirm: boolean;
}

export function parseOrder(body: unknown): OrderInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const code = parseCode(String(b.code ?? ''));
  const qty = b.qty;
  if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1) {
    throw new InputError('qty 는 1 이상의 정수여야 합니다.');
  }
  if (b.type !== 'market' && b.type !== 'limit') {
    throw new InputError("type 은 'market'(시장가) 또는 'limit'(지정가) 입니다.");
  }
  const p = b.price;
  if (b.type === 'limit' && (typeof p !== 'number' || !Number.isInteger(p) || p < 1)) {
    throw new InputError('지정가(limit) 주문에는 price(원, 정수)가 필요합니다.');
  }
  if (b.type === 'market' && p !== undefined && p !== null) {
    throw new InputError('시장가(market) 주문에는 price 를 넣지 않습니다.');
  }
  if (b.confirm !== undefined && typeof b.confirm !== 'boolean') {
    throw new InputError('confirm 은 true 또는 false 입니다.');
  }
  return { code, qty, type: b.type, price: b.type === 'limit' ? (p as number) : null, confirm: b.confirm === true };
}

const UNKNOWN_MSG = '키움 응답을 받지 못해 주문 접수 여부를 알 수 없습니다. 잔고나 주문 내역을 먼저 확인하고, 다시 주문할지 사용자에게 물어보세요.';

export async function placeOrder(ctx: Ctx, side: 'buy' | 'sell', order: OrderInput, log: OrderLog) {
  const summary = { side, code: order.code, qty: order.qty, type: order.type, price: order.price, mode: ctx.user.mode };
  if (!order.confirm) {
    return {
      status: 200 as const,
      body: {
        preview: true,
        order: summary,
        message: '아직 주문하지 않았습니다. 사용자에게 이 내용을 확인받은 뒤, 같은 내용에 "confirm": true 를 붙여 다시 보내면 접수됩니다.',
      },
    };
  }

  const base = {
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

  try {
    const { data } = await call(ctx, side === 'buy' ? 'kt10000' : 'kt10001', '/api/dostk/ordr', {
      dmst_stex_tp: 'KRX',
      stk_cd: order.code,
      ord_qty: String(order.qty),
      ord_uv: order.price === null ? '' : String(order.price),
      trde_tp: order.type === 'market' ? '3' : '0',
    });
    const orderNo = String(data.ord_no ?? '') || null;
    const message = String(data.return_msg ?? '');
    log.append({ ...base, outcome: 'accepted', orderNo, message });
    return { status: 200 as const, body: { ok: true, outcome: 'accepted', orderNo, message, order: summary } };
  } catch (e) {
    // 키움이 코드로 거절한 경우만 "거절". 그 밖(시간 초과·네트워크·5xx)은 접수 여부를 모른다
    if (e instanceof KiwoomError && e.returnCode !== null) {
      log.append({ ...base, outcome: 'rejected', orderNo: null, message: e.message });
      return { status: 502 as const, body: { ok: false, outcome: 'rejected', error: e.message, order: summary } };
    }
    log.append({ ...base, outcome: 'unknown', orderNo: null, message: e instanceof Error ? e.message : String(e) });
    return { status: 504 as const, body: { ok: false, outcome: 'unknown', error: UNKNOWN_MSG, order: summary } };
  }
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
