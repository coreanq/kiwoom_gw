/**
 * 주문 기록 (JSON Lines). 키·시크릿·토큰은 절대 넣지 않는다.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BROKER_IDS, type BrokerId, type Mode } from './store.ts';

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
  /** 종목명: 주문할 때 서버가 알던 이름 (stock-names.ts). 몰랐으면 없다. 예전 기록 줄에도 없다 */
  name?: string;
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

export const ORDER_SIDES: readonly OrderEntry['side'][] = ['buy', 'sell', 'cancel', 'modify', 'reserve-buy', 'reserve-sell', 'reserve-cancel'];
export const ORDER_OUTCOMES: readonly OrderEntry['outcome'][] = ['accepted', 'rejected', 'unknown'];

/** 주문 기록을 고르는 조건. 없는 칸은 가리지 않는다 */
export interface OrderFilter {
  broker?: BrokerId;
  userId?: string;
  side?: OrderEntry['side'];
  outcome?: OrderEntry['outcome'];
  /** 종목코드 (대문자). 같은 것만 */
  code?: string;
  /** 종목명의 일부 (대소문자 가리지 않음). 종목 칸에 코드가 아닌 글자를 넣었을 때 */
  stockName?: string;
}

/**
 * 관리 화면 주소의 조건 (broker, user, side, outcome, code). 아는 값이 아니면 그 조건은 없는 것으로 본다.
 * code 칸은 종목코드 모양(영문·숫자 6자)이면 코드로, 아니면 종목명의 일부로 읽는다
 */
export function parseOrderFilter(q: Record<string, string | undefined>): OrderFilter {
  const f: OrderFilter = {};
  const pick = <T extends string>(v: string | undefined, known: readonly T[]) => known.find((k) => k === v);
  const broker = pick(q.broker, BROKER_IDS);
  if (broker) f.broker = broker;
  if (q.user && q.user.length <= 100) f.userId = q.user;
  const side = pick(q.side, ORDER_SIDES);
  if (side) f.side = side;
  const outcome = pick(q.outcome, ORDER_OUTCOMES);
  if (outcome) f.outcome = outcome;
  const stock = (q.code ?? '').trim();
  if (/^[0-9A-Za-z]{6}$/.test(stock)) f.code = stock.toUpperCase();
  else if (stock && stock.length <= 40) f.stockName = stock;
  return f;
}

/** 종목코드로 지금 아는 종목명을 찾는 것 (기록 줄에 이름이 없을 때) */
export type NameOf = (code: string) => string | undefined;

function matches(o: OrderEntry, f: OrderFilter, nameOf: NameOf): boolean {
  return (f.broker === undefined || (o.broker ?? 'kiwoom') === f.broker)
    && (f.userId === undefined || o.userId === f.userId)
    && (f.side === undefined || o.side === f.side)
    && (f.outcome === undefined || o.outcome === f.outcome)
    && (f.code === undefined || String(o.code).toUpperCase() === f.code)
    && (f.stockName === undefined || (o.name ?? nameOf(o.code) ?? '').toLowerCase().includes(f.stockName.toLowerCase()));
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

  /** 기록 전부 (오래된 것부터). 읽을 수 없는 줄은 건너뛴다 */
  private all(): OrderEntry[] {
    if (!existsSync(this.file)) return [];
    const entries: OrderEntry[] = [];
    for (const l of readFileSync(this.file, 'utf8').split('\n')) {
      if (!l) continue;
      try {
        entries.push(JSON.parse(l) as OrderEntry);
      } catch {
        // 읽을 수 없는 줄
      }
    }
    return entries;
  }

  /** 사용자 한 명의 기록: 최신순으로 limit 건까지, 그리고 그 사용자의 전체 건수 */
  forUser(userId: string, limit: number): { orders: OrderEntry[]; total: number } {
    const mine = this.all().filter((o) => o.userId === userId);
    return { orders: mine.slice(-limit).reverse(), total: mine.length };
  }

  /** 조건에 맞는 기록: 최신순으로 limit 건까지, 그리고 맞는 것의 전체 건수. nameOf: 이름이 없는 줄의 종목명 (종목명 조건에 쓴다) */
  search(filter: OrderFilter, limit: number, nameOf: NameOf = () => undefined): { orders: OrderEntry[]; total: number } {
    const found = this.all().filter((o) => matches(o, filter, nameOf));
    return { orders: found.slice(-limit).reverse(), total: found.length };
  }

  /** 기록에 나오는 사용자 (삭제된 사용자 포함). 이름은 가장 최근 기록의 것이고, 이름순 */
  users(): { id: string; name: string }[] {
    const names = new Map<string, string>();
    for (const o of this.all()) names.set(o.userId, o.userName);
    return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  }

  /** 사용자 번호마다 기록 건수 (관리 화면의 사용자 카드) */
  countsByUser(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const o of this.all()) counts.set(o.userId, (counts.get(o.userId) ?? 0) + 1);
    return counts;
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
