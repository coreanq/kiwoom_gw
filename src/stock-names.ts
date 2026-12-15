/**
 * 종목코드 → 종목명. 중계 서버는 증권사 키를 갖고 있지 않아 스스로 조회하지 못한다.
 * 그래서 사용자의 조회 응답(현재가, 잔고, 종목 검색)이 지나갈 때 거기 있는 코드와 이름을 배워 둔다 (증권사에 더 묻지 않는다).
 * 쓰는 곳: 주문 기록에 이름을 같이 적을 때, 관리 화면이 이름을 보여 줄 때. 아무도 조회한 적 없는 종목은 이름이 없다
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 종목코드: 영문 대문자·숫자 6자 (지수 001, 업종·테마 코드는 길이가 달라 걸러진다) */
const CODE = /^[0-9A-Z]{6}$/;
const NAME_MAX = 60;
/** 응답을 얼마나 깊이 볼지 (현재가는 1, 잔고의 보유 종목은 3) */
const DEPTH = 5;

export class StockNames {
  private readonly file: string | undefined;
  private readonly names = new Map<string, string>();

  /** file 이 없으면 메모리에만 둔다 */
  constructor(file?: string) {
    this.file = file;
    if (!file || !existsSync(file)) return;
    try {
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return;
      for (const [code, name] of Object.entries(data)) this.take(code, name);
    } catch {
      // 읽을 수 없는 파일: 빈 채로 시작해 다시 배운다
    }
  }

  get(code: string): string | undefined {
    return this.names.get(code);
  }

  /** 응답에서 {code, name} 이 함께 있는 곳을 찾아 배우고, 받은 값을 그대로 돌려준다. 새로 배운 것이 있을 때만 파일을 쓴다 */
  learnFrom<T>(value: T): T {
    if (this.walk(value, DEPTH)) this.save();
    return value;
  }

  private walk(v: unknown, depth: number): boolean {
    if (v === null || typeof v !== 'object' || depth < 0) return false;
    let changed = false;
    if (Array.isArray(v)) {
      for (const x of v) changed = this.walk(x, depth - 1) || changed;
      return changed;
    }
    const o = v as Record<string, unknown>;
    changed = this.take(o.code, o.name);
    for (const x of Object.values(o)) changed = this.walk(x, depth - 1) || changed;
    return changed;
  }

  /** 종목코드와 쓸 수 있는 이름이면 넣고, 바뀐 것이 있으면 true */
  private take(code: unknown, name: unknown): boolean {
    if (typeof code !== 'string' || typeof name !== 'string' || !CODE.test(code)) return false;
    const n = name.trim();
    if (!n || n.length > NAME_MAX || this.names.get(code) === n) return false;
    this.names.set(code, n);
    return true;
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.names)), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // 종목명은 보여 주려고 두는 것이다. 못 써도 조회·주문의 답은 그대로 나간다 (메모리에는 남는다)
    }
  }
}
