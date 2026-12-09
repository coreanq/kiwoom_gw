/**
 * 주문 기록 (JSON Lines). 키·시크릿·토큰은 절대 넣지 않는다.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Mode } from './store.ts';

export interface OrderEntry {
  at: string;
  userId: string;
  userName: string;
  mode: Mode;
  side: 'buy' | 'sell';
  code: string;
  qty: number;
  type: 'market' | 'limit';
  price: number | null;
  /** accepted = 키움 접수, rejected = 키움 거절, unknown = 응답을 못 받아 모름 */
  outcome: 'accepted' | 'rejected' | 'unknown';
  orderNo: string | null;
  message: string;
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
