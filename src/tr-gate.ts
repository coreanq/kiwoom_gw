/**
 * 초당 1회처럼 호출 한도가 낮은 키움 TR(뉴스, 예약주문 조회)을 사용자·TR 마다 차례로 보낸다.
 * 앞 호출이 끝나고 gapMs 가 지나야 다음 호출이 나간다 (동시에 와도 줄을 세움).
 */
export class TrGate {
  private readonly gapMs: number;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(gapMs: number) {
    this.gapMs = gapMs;
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      setTimeout(() => {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }, this.gapMs);
    }
  }
}
