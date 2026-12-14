/**
 * 주문 기록 (JSON Lines). 키·시크릿·토큰은 절대 넣지 않는다.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrokerId, Mode } from './store.ts';

/** market 시장가, limit 지정가, limit-ioc 지정가(IOC), best 최유리지정가, best-ioc 최유리지정가(IOC) */
export type OrderType = 'market' | 'limit' | 'limit-ioc' | 'best' | 'best-ioc';

export interface OrderEntry {
  at: string;
  userId: string;
  userName: string;
  /** 사용자의 메일. 메일이 없는 사용자(배포 전 사용자)는 null. 예전 기록 줄에는 이 필드가 없다 */
  email: string | null;
  mode: Mode;
  /** 주문을 보낸 증권사. 이제 쓰는 줄에는 늘 있고, 예전 기록 줄에는 없다 (그때는 모두 키움) */
  broker?: BrokerId;
  /**
   * buy 매수, sell 매도, cancel 취소, modify 정정, reserve-buy 예약매수, reserve-sell 예약매도, reserve-cancel 예약취소
   * (예전 기록에는 buy, sell 만 있음)
   */
  side: 'buy' | 'sell' | 'cancel' | 'modify' | 'reserve-buy' | 'reserve-sell' | 'reserve-cancel';
  code: string;
  /** 취소·정정에서 0 = 남은 수량 전부 */
  qty: number;
  /** 매수·매도의 주문 유형. 취소·정정은 null */
  type: OrderType | null;
  /** 정정에서는 새 가격 */
  price: number | null;
  /** accepted = 키움 접수, rejected = 키움 거절, unknown = 응답을 못 받아 모름 */
  outcome: 'accepted' | 'rejected' | 'unknown';
  /** 주문번호. 예약매수·예약매도는 예약번호 */
  orderNo: string | null;
  message: string;
  /** 취소·정정한 원래 주문번호. 예약취소는 취소한 예약번호 */
  originalOrderNo?: string;
  /** 예약주문의 등록일자 (키움 rgst_dt) */
  registeredDate?: string;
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

  /**
   * maxAgeMs 보다 오래된 기록을 지우고 지운 수를 돌려준다. 읽을 수 없는 줄은 건드리지 않는다.
   * 읽기부터 바꿔 쓰기까지 await 가 없어서 그 사이 append 가 끼어들지 않는다
   */
  pruneOlderThan(maxAgeMs: number, nowMs: number = Date.now()): number {
    if (!existsSync(this.file)) return 0;
    const cutoff = nowMs - maxAgeMs;
    const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    const kept = lines.filter((l) => {
      try {
        return !(Date.parse((JSON.parse(l) as OrderEntry).at) < cutoff);
      } catch {
        return true;
      }
    });
    if (kept.length === lines.length) return 0;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, kept.map((l) => `${l}\n`).join(''), { mode: 0o600 });
    renameSync(tmp, this.file);
    return lines.length - kept.length;
  }
}
