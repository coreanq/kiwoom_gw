/**
 * 주문 하나의 체결을 실시간 항목 00(주문체결)으로 기다린다. 요청 하나 안에서만 기다리고 끝나면 닫는다 (알림 아님).
 * 접속 → LOGIN → REG 00 을 setupMs 안에 끝낸다. 그 뒤 오는 00 은 소켓에 쌓였다가 next() 에서 읽힌다
 * (시장가는 주문 응답보다 체결 통보가 먼저 올 수 있다). 소켓은 next() 안에서만 읽으므로 끝난 뒤 남는 타이머가 없다.
 */

import { expectReply, isPing, login } from './condition.ts';
import { SocketTimeout, type Socket } from './socket.ts';

/** 실시간 항목 00(주문체결) 등록·해지 data. 실시간 확인(probe)도 같은 값을 써서, 확인한 것이 실제로 보내는 것과 같게 한다 */
export const REALTIME_00 = [{ item: [''], type: ['00'] }];

export interface FillEvent {
  /** 9203 주문번호, 앞의 0 을 뗀 것 */
  orderNo: string;
  /** 913 주문상태: 접수, 체결, 확인, 취소, 거부 */
  state: string;
  /** 900 주문수량 */
  orderQty: number;
  /** 900 - 902 (명세에 911 체결량이 누적인지 나와 있지 않아 쓰지 않는다) */
  filledQty: number;
  /** 902 미체결수량 */
  remainingQty: number;
  /** 910 체결가. 없거나 0 이면 null */
  filledPrice: number | null;
  /** 919 거부사유 */
  reason: string;
}

export interface FillWatch {
  /** 다음 00 이벤트. 마감 시각까지 없으면 null, 접속이 끊기면 던진다 */
  next(deadline: number): Promise<FillEvent | null>;
  /** REMOVE 를 보내고 닫는다. 여러 번 불러도 한 번만 */
  close(): void;
}

const text = (v: unknown) => String(v ?? '').trim();

/** "000000002", "+71000" → 크기. 비었으면 null */
function magnitude(v: unknown): number | null {
  const s = text(v).replace(/^[+-]/, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function parseFillEvent(values: Record<string, string>): FillEvent {
  const orderQty = magnitude(values['900']) ?? 0;
  const remainingQty = magnitude(values['902']) ?? orderQty; // 미체결수량이 없으면 체결된 것이 없다고 본다
  return {
    orderNo: text(values['9203']).replace(/^0+/, ''),
    state: text(values['913']),
    orderQty,
    filledQty: Math.max(0, orderQty - remainingQty),
    remainingQty,
    filledPrice: magnitude(values['910']) || null,
    reason: text(values['919']),
  };
}

/** REAL 프레임 하나에 든 00 이벤트들 (data 는 배열이라 여러 개일 수 있다) */
function fillEvents(msg: unknown): FillEvent[] {
  if (typeof msg !== 'object' || msg === null) return [];
  const m = msg as Record<string, unknown>;
  if (text(m.trnm).toUpperCase() !== 'REAL' || !Array.isArray(m.data)) return [];
  const events: FillEvent[] = [];
  for (const d of m.data as unknown[]) {
    if (typeof d !== 'object' || d === null) continue;
    const row = d as Record<string, unknown>;
    if (text(row.type) === '00' && typeof row.values === 'object' && row.values !== null) {
      events.push(parseFillEvent(row.values as Record<string, string>));
    }
  }
  return events;
}

/** p 가 마감 시각까지 끝나지 않거나 실패하면 null. 마감 뒤에 늦게 나온 값은 late 로 넘긴다 (늦게 열린 소켓 닫기) */
export function within<T>(p: Promise<T>, deadline: number, late: (v: T) => void = () => {}): Promise<T | null> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      resolve(null);
    }, Math.max(0, deadline - Date.now()));
    p.then(
      (v) => {
        if (done) return late(v);
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function remove(s: Socket): void {
  try {
    s.send({ trnm: 'REMOVE', grp_no: '1', data: REALTIME_00 });
  } catch {
    // 이미 끊긴 접속: 닫기만 한다
  }
  s.close();
}

/**
 * 실시간 00 을 등록한 접속을 연다. open·LOGIN·REG 중 하나라도 실패하거나 setupMs 를 넘기면 닫고 null.
 * 돌려준 FillWatch 는 부르는 쪽이 close() 로 닫는다.
 */
export async function openFillWatch(open: () => Promise<Socket>, token: string, setupMs: number): Promise<FillWatch | null> {
  const deadline = Date.now() + setupMs;
  const s = await within(Promise.resolve().then(open), deadline, (late) => late.close());
  if (!s) return null;
  let registered = false;
  try {
    await login(s, token, deadline);
    s.send({ trnm: 'REG', grp_no: '1', refresh: '1', data: REALTIME_00 });
    registered = true;
    await expectReply(s, 'REG', deadline);
  } catch {
    if (registered) remove(s); // 응답이 늦었을 뿐 등록됐을 수 있다
    else s.close();
    return null;
  }

  const pending: FillEvent[] = [];
  let closed = false;
  return {
    async next(until) {
      for (;;) {
        const queued = pending.shift();
        if (queued) return queued;
        const left = until - Date.now();
        if (left <= 0) return null;
        let msg: unknown;
        try {
          msg = await s.next(left);
        } catch (e) {
          if (e instanceof SocketTimeout) return null; // SocketTimeout 도 KiwoomError 라 먼저 본다
          throw e;
        }
        if (isPing(msg)) {
          s.send(msg);
          continue;
        }
        pending.push(...fillEvents(msg));
      }
    },
    close() {
      if (closed) return;
      closed = true;
      remove(s);
    },
  };
}
