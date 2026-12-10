/**
 * 주문 기록 (JSON Lines). 키·시크릿·토큰은 절대 넣지 않는다.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Mode } from './store.ts';

/** market 시장가, limit 지정가, limit-ioc 지정가(IOC), best 최유리지정가, best-ioc 최유리지정가(IOC) */
export type OrderType = 'market' | 'limit' | 'limit-ioc' | 'best' | 'best-ioc';

export interface OrderEntry {
  at: string;
  userId: string;
  userName: string;
  mode: Mode;
  /** buy 매수, sell 매도, cancel 취소, modify 정정 (예전 기록에는 buy, sell 만 있음) */
  side: 'buy' | 'sell' | 'cancel' | 'modify';
  code: string;
  /** 취소·정정에서 0 = 남은 수량 전부 */
  qty: number;
  /** 매수·매도의 주문 유형. 취소·정정은 null */
  type: OrderType | null;
  /** 정정에서는 새 가격 */
  price: number | null;
  /** accepted = 키움 접수, rejected = 키움 거절, unknown = 응답을 못 받아 모름 */
  outcome: 'accepted' | 'rejected' | 'unknown';
  orderNo: string | null;
  message: string;
  /** 취소·정정한 원래 주문번호 */
  originalOrderNo?: string;
}

export class OrderLog {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  append(entry: OrderEntry): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  /** 최신순 */
  recent(limit: number): OrderEntry[] {
    if (!existsSync(this.file)) return [];
    const lines = readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).reverse().map((l) => JSON.parse(l) as OrderEntry);
  }
}
