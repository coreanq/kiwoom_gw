/**
 * 토스증권 REST 호출기
 * - 토큰은 프로세스 메모리에만, 사용자마다 하나. 토스는 클라이언트 하나에 살아 있는 토큰이 하나뿐이라
 *   새로 받으면 앞의 것이 무효가 된다: 동시에 와도 한 번만 받고(single-flight), 키 증명·모든 기능이 같이 쓴다
 * - 기억한 토큰·계좌 목록은 사용자 + client id + 시크릿(SHA-256)이 모두 같을 때만 쓴다 → 시크릿이 틀리면 토스에 물어 거절된다.
 *   다른 키로 새로 받은 것이 성공해야 바꾸고, 실패하면 기억한 것을 그대로 둔다. 시크릿 원문은 두지 않는다
 * - 다시 보내기는 401 invalid-token / expired-token / token-revoked 일 때 토큰을 새로 받아 같은 본문으로 한 번뿐.
 *   그 밖에는 다시 보내지 않는다 (주문이 실제로 접수됐는지 모를 때 다시 보내면 이중 주문이 될 수 있음)
 * - 같은 사용자의 같은 한도 그룹 호출은 차례로, 그룹 간격을 두고 보낸다 (다른 그룹·다른 사용자는 기다리지 않는다)
 * - 계좌 목록과 accountSeq 는 사용자마다 따로 둔다. accountSeq 는 int64 라 처음부터 끝까지 10진 문자열로 다룬다
 * - 주문 요청(order: 새 주문·취소·정정)은 첫 요청을 쓰기 시작하기 전(토큰·계좌·간격 기다림)에 멈추면 "보내지 않음" 거절로 던지고,
 *   간격 기다림은 orderWaitMs 까지만 한다 (줄에 밀린 주문이 늦게 나가지 않게). 요청을 쓰기 시작한 뒤에는 이 한도가 끼어들지 않는다
 */

import { sha256 } from '../../store.ts';
import { TrGate } from '../../tr-gate.ts';
import { hideSecrets } from '../hide-secrets.ts';
import type { TossCreds } from './index.ts';
import { answerError, envelopeOf, noAnswer, notSent, TOKEN_RETRY_CODES, TossError, unreadable } from './errors.ts';

export { TossError } from './errors.ts';

/** 토스 문서의 호출 한도 그룹 (MARKET_INDICATOR 는 지표 현재가와 지수 투자자별 매매가 함께 쓴다) */
export type TossGroup =
  | 'AUTH' | 'ACCOUNT' | 'ASSET' | 'STOCK' | 'STOCK_ALL' | 'MARKET_DATA' | 'MARKET_DATA_CHART'
  | 'MARKET_INDICATOR' | 'MARKET_INDICATOR_CHART' | 'ORDER' | 'ORDER_HISTORY' | 'ORDER_INFO';

/** 그룹별 초당 한도 (토스 문서). ORDER_INFO 는 09:00–09:10 의 낮은 값 */
const PER_SECOND: Record<TossGroup, number> = {
  AUTH: 5, ACCOUNT: 1, ASSET: 5, STOCK: 5, STOCK_ALL: 1, MARKET_DATA: 15, MARKET_DATA_CHART: 20,
  MARKET_INDICATOR: 10, MARKET_INDICATOR_CHART: 5, ORDER: 10, ORDER_HISTORY: 5, ORDER_INFO: 3,
};

/** 기본 간격(ms) = 1000 / 한도 를 올림한 것에 10 % 더해 올림 (정수 계산) */
export const TOSS_GAPS_MS: Readonly<Record<TossGroup, number>> = Object.fromEntries(
  Object.entries(PER_SECOND).map(([g, n]) => [g, Math.ceil((Math.ceil(1000 / n) * 11) / 10)]),
) as Record<TossGroup, number>;

const TIMEOUT_MS = 15_000;
/** 주문 요청이 같은 사용자의 앞선 주문 호출 뒤에서 기다리는 한도 */
const ORDER_WAIT_MS = 3000;

/** "보내지 않음" 의 단계 */
const NOT_SENT_TOKEN = '토큰을 받지 못함';
const NOT_SENT_ACCOUNT = '주문할 계좌를 정하지 못함';
const NOT_SENT_QUEUE = '앞선 주문 요청이 밀려 제때 보내지 못함';
/** 토큰 문제 401 뒤 다시 보내기가 한도를 넘김: 첫 요청이 이미 나갔으니 "보내지 않음" 이 아니다 (알 수 없음) */
const REPEAT_LATE = '토큰을 다시 받은 뒤 주문 요청을 다시 보내지 못했습니다 (앞선 주문 요청이 밀림).';
/** 계좌 목록을 다시 묻기까지. 나중에 연 계좌가 오래된 목록 때문에 골라지지 않게 */
const ACCOUNTS_TTL_MS = 10 * 60_000;
/** access_token 은 공백 없는 출력 가능한 ASCII */
const PRINTABLE = /^[\x21-\x7e]+$/;
const DIGITS = /^[0-9]+$/;
/** 통합 키 끝에 넣을 수 있는 계좌(accountSeq): int64 라 19자리까지. parseCreds, 키 입력의 계좌 고르기, 쓸 계좌 정하기가 같은 모양을 쓴다 */
export const ACCOUNT_SEQ = /^[0-9]{1,19}$/;

export interface TossAccount {
  accountNo: string;
  /** int64 를 10진 문자열로 */
  accountSeq: string;
  accountType: string;
}

export interface TossRequest {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** true 면 X-Tossinvest-Account 에 이 사용자의 accountSeq 를 싣는다 */
  account?: boolean;
  /**
   * 주문을 보내는 요청: true 는 새 주문 POST, 'cancel'·'modify' 는 취소·정정 POST. 첫 요청을 쓰기 전에 멈추면
   * (토큰·계좌 실패, 간격 기다림이 orderWaitMs 를 넘김) 그 요청에 맞는 "보내지 않음" 거절 TossError 를 던진다
   */
  order?: boolean | 'cancel' | 'modify';
}

export interface TossClientOptions {
  rest: string;
  fetch?: typeof fetch;
  /** 지금 시각(ms). 토큰 만료 계산에 쓴다 (기본 Date.now) */
  now?: () => number;
  /** 그룹별 간격(ms). 테스트에서 줄인다 */
  gapsMs?: Partial<Record<TossGroup, number>>;
  /** 요청 하나(본문 읽기까지)의 시간 제한(ms). 넘으면 "답하지 않음" (기본 15초) */
  timeoutMs?: number;
  /** 주문 요청이 그룹 간격을 기다리는 한도(ms). 넘으면 보내지 않는다 (기본 3초). 테스트에서 줄인다 */
  orderWaitMs?: number;
}

interface IssuedToken {
  token: string;
  expiresAt: number;
}

/** 기억한 값이 어느 키의 것인가: client id 와 시크릿을 합친 SHA-256 (원문은 두지 않는다) */
const keyOf = (creds: TossCreds): string => sha256(`${creds.clientId}\n${creds.clientSecret}`);

interface Answer {
  status: number;
  headers: Headers;
  /** JSON 객체가 아니면 null */
  data: Record<string, unknown> | null;
}

/** 본문 → 객체. accountSeq 숫자는 JSON.parse 가 2^53 을 넘는 값을 바꾸지 않도록 미리 문자열로 감싼다 */
function readJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text.replace(/"accountSeq"\s*:\s*(\d+)/g, '"accountSeq":"$1"'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function retryAfterOf(headers: Headers): number | null {
  const raw = headers.get('retry-after');
  const n = raw === null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export class TossClient {
  private readonly rest: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly orderWaitMs: number;
  private readonly gates: Record<TossGroup, TrGate>;
  /** 사용자 → 그 사용자의 토큰 하나와 그 키 */
  private readonly tokens = new Map<string, IssuedToken & { key: string }>();
  /** 사용자 → 그 사용자의 계좌 목록 하나와 그 키, 받은 시각 */
  private readonly accountLists = new Map<string, { key: string; list: TossAccount[]; fetchedAt: number }>();
  /** "사용자\n키" → 받는 중인 토큰·계좌 목록 (같은 사용자·같은 키끼리만 함께 기다린다) */
  private readonly tokenFlights = new Map<string, Promise<IssuedToken>>();
  private readonly accountFlights = new Map<string, Promise<TossAccount[]>>();

  constructor(opts: TossClientOptions) {
    this.rest = opts.rest;
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
    this.orderWaitMs = opts.orderWaitMs ?? ORDER_WAIT_MS;
    const gaps = { ...TOSS_GAPS_MS, ...opts.gapsMs };
    this.gates = Object.fromEntries(Object.entries(gaps).map(([g, ms]) => [g, new TrGate(ms)])) as Record<TossGroup, TrGate>;
  }

  /** 정지·키 묶음 해제·삭제·키 다시 입력 때 그 사용자의 토큰과 계좌 목록을 지운다 */
  dropUser(userId: string): void {
    this.tokens.delete(userId);
    this.accountLists.delete(userId);
    for (const flights of [this.tokenFlights, this.accountFlights] as Map<string, unknown>[]) {
      for (const id of [...flights.keys()]) if (id.startsWith(`${userId}\n`)) flights.delete(id);
    }
  }

  /**
   * 이 사용자의 토큰. 같은 키(client id + 시크릿)면 만료 60초 전까지 다시 쓰고, 같은 키끼리는 동시에 와도 한 번만 받는다.
   * 다른 키면 새로 받는다: 성공하면 기억한 것을 바꾸고, 실패하면 그 오류를 던지고 기억한 것은 그대로 둔다
   */
  async token(userId: string, creds: TossCreds): Promise<string> {
    const key = keyOf(creds);
    const cached = this.tokens.get(userId);
    if (cached?.key === key && cached.expiresAt - 60_000 > this.now()) return cached.token;
    const issued = await this.once(this.tokenFlights, userId, key, () => this.issue(userId, creds), (t) => this.tokens.set(userId, { key, ...t }));
    return issued.token;
  }

  /**
   * 토스 API 하나를 부르고 성공 envelope 의 result 를 돌려준다. 토큰 무효 401 이면 한 번만 새 토큰으로 같은 본문을 다시 보낸다.
   * 실패는 TossError 로 던진다
   */
  async call<T>(userId: string, creds: TossCreds, group: TossGroup, req: TossRequest): Promise<T> {
    // 주문 요청: 첫 요청을 쓰기 전의 실패는 아무것도 나가지 않았으니 "보내지 않음" 거절로 바꾼다 (그 밖의 요청은 그대로 던진다)
    const kind = req.order === 'cancel' || req.order === 'modify' ? req.order : 'order';
    const before = async <V>(why: string, step: () => Promise<V>): Promise<V> => {
      if (!req.order) return step();
      try {
        return await step();
      } catch (e) {
        throw notSent(kind, why, e instanceof TossError ? e.message : null);
      }
    };
    // 주문 요청은 토큰을 먼저 받아 본다: 토큰 문제를 계좌 문제와 가려 알린다 (토큰은 기억되어 아래에서 그대로 쓴다)
    if (req.order) await before(NOT_SENT_TOKEN, () => this.token(userId, creds));
    const account = req.account ? await before(NOT_SENT_ACCOUNT, () => this.accountSeq(userId, creds)) : null;
    const query = req.query && Object.keys(req.query).length > 0 ? `?${new URLSearchParams(req.query)}` : '';
    const url = `${this.rest}${req.path}${query}`;
    const body = req.body === undefined ? undefined : JSON.stringify(req.body);
    /** late: 주문 요청이 간격을 orderWaitMs 넘게 기다리면 던질 오류 (그때까지 그 요청은 쓰지 않았다) */
    const send = (token: string, late: () => TossError) => {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (account !== null) headers['x-tossinvest-account'] = account;
      return this.send(userId, group, url, { method: req.method, headers, body }, [token, creds.clientId, creds.clientSecret], req.order ? { ms: this.orderWaitMs, late } : undefined);
    };

    const first = await before(NOT_SENT_TOKEN, () => this.token(userId, creds));
    let a = await send(first, () => notSent(kind, NOT_SENT_QUEUE, null));
    if (a.status === 401 && TOKEN_RETRY_CODES.has(envelopeOf(a.data, false)?.code ?? '')) {
      // 여기부터는 첫 요청이 이미 나갔다: 다시 받기·다시 보내기의 실패는 "보내지 않음" 이 아니다
      this.forgetToken(userId, first);
      a = await send(await this.token(userId, creds), () => new TossError(REPEAT_LATE, { answered: false, refused: false }));
    }
    if (a.status < 200 || a.status >= 300) throw answerError(a.status, a.data, retryAfterOf(a.headers), false);
    if (!a.data || !('result' in a.data)) throw unreadable(a.status);
    return a.data.result as T;
  }

  /**
   * 이 키의 계좌 목록. 사용자마다 10분 동안 기억하고, 토큰과 같은 규칙으로 키(client id + 시크릿)가 같을 때만 다시 쓴다.
   * 숫자 accountSeq 가 없는 줄이 하나라도 있으면 답 전체를 읽을 수 없는 것으로 본다 (줄을 건너뛰지 않는다)
   */
  async accounts(userId: string, creds: TossCreds): Promise<TossAccount[]> {
    const key = keyOf(creds);
    const known = this.accountLists.get(userId);
    if (known?.key === key && this.now() - known.fetchedAt < ACCOUNTS_TTL_MS) return known.list;
    const load = async () => {
      const rows = await this.call<unknown>(userId, creds, 'ACCOUNT', { method: 'GET', path: '/api/v1/accounts' });
      // readJson 이 숫자 accountSeq 를 10진 문자열로 감싸 두었다
      if (!Array.isArray(rows) || !rows.every((r) => r && typeof r === 'object' && typeof r.accountSeq === 'string' && DIGITS.test(r.accountSeq))) {
        throw unreadable(200);
      }
      return rows.map((r: Record<string, unknown>) => ({
        accountNo: String(r.accountNo ?? ''), accountSeq: String(r.accountSeq), accountType: String(r.accountType ?? ''),
      }));
    };
    return this.once(this.accountFlights, userId, key, load, (list) => this.accountLists.set(userId, { key, list, fetchedAt: this.now() }));
  }

  /**
   * 주문·잔고에 쓸 계좌: 통합 키의 계좌(목록에 있는 종합매매(BROKERAGE) 계좌여야 함), 없으면 하나뿐인 종합매매 계좌.
   * 고를 수 없으면 거절
   */
  async accountSeq(userId: string, creds: TossCreds): Promise<string> {
    const list = await this.accounts(userId, creds);
    // 통합 키에 넣을 수 없는 계좌는 세지 않는다 (키 입력이 고르게 하지 않는 계좌)
    const brokerage = list.filter((a) => a.accountType === 'BROKERAGE' && ACCOUNT_SEQ.test(a.accountSeq));
    const cannotChoose = () => new TossError(
      `이 토스증권 키로 쓸 종합매매 계좌를 정할 수 없습니다 (종합매매 계좌 ${brokerage.length}개). 통합 키를 다시 만들면서 쓸 계좌를 고르세요.`,
      { answered: true, refused: true },
    );
    if (creds.accountSeq !== null) {
      if (!list.some((a) => a.accountSeq === creds.accountSeq)) {
        throw new TossError('통합 키의 계좌가 이 키의 계좌 목록에 없습니다. 통합 키를 다시 만들어 계좌를 다시 고르세요.', { answered: true, refused: true });
      }
      if (!brokerage.some((a) => a.accountSeq === creds.accountSeq)) throw cannotChoose();
      return creds.accountSeq;
    }
    if (brokerage.length === 1) return brokerage[0].accountSeq;
    throw cannotChoose();
  }

  private async issue(userId: string, creds: TossCreds): Promise<{ token: string; expiresAt: number }> {
    const a = await this.send(userId, 'AUTH', `${this.rest}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: creds.clientId, client_secret: creds.clientSecret }).toString(),
    }, [creds.clientId, creds.clientSecret]);
    if (a.status < 200 || a.status >= 300) throw answerError(a.status, a.data, retryAfterOf(a.headers), true);
    const token = a.data?.access_token;
    const expiresIn = a.data?.expires_in;
    if (typeof token !== 'string' || !PRINTABLE.test(token) || typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) throw unreadable(a.status);
    return { token, expiresAt: this.now() + expiresIn * 1000 };
  }

  /**
   * (사용자, 키)마다 한 번만 받는다. 성공하면 keep 으로 기억하고, 실패하면 아무것도 바꾸지 않는다.
   * 받는 사이 dropUser 가 지웠으면 기억하지 않는다
   */
  private once<V>(flights: Map<string, Promise<V>>, userId: string, key: string, load: () => Promise<V>, keep: (v: V) => void): Promise<V> {
    const id = `${userId}\n${key}`;
    const flying = flights.get(id);
    if (flying) return flying;
    let promise!: Promise<V>;
    promise = (async () => {
      try {
        const v = await load();
        if (flights.get(id) === promise) keep(v);
        return v;
      } finally {
        if (flights.get(id) === promise) flights.delete(id);
      }
    })();
    flights.set(id, promise);
    return promise;
  }

  /** 401 을 받은 토큰이 아직 기억된 토큰일 때만 지운다 (다른 호출이 이미 새로 받았으면 그것을 쓴다) */
  private forgetToken(userId: string, token: string): void {
    if (this.tokens.get(userId)?.token === token) this.tokens.delete(userId);
  }

  /**
   * HTTP 요청 하나 (그룹 간격, 시간 제한은 본문 읽기까지). 답이 없으면 TossError(answered: false).
   * 답에 secrets 가 그대로 들어 있으면 가린다 (새 토큰을 주는 성공 답은 빼고: 토큰은 글자 그대로 써야 한다).
   * cap 을 주면 그룹 간격을 cap.ms 까지만 기다린다: 넘으면 요청을 쓰지 않고 cap.late() 를 던지고, 나중에 차례가 와도 보내지 않는다.
   * 한도와 요청 쓰기는 같은 표시(started·gaveUp)를 보고 한쪽만 이긴다: 요청을 쓰기 시작한 뒤에는 한도가 끼어들지 않는다
   */
  private send(userId: string, group: TossGroup, url: string, init: RequestInit, secrets: string[], cap?: { ms: number; late: () => TossError }): Promise<Answer> {
    let started = false;
    let gaveUp = false;
    let capTimer: NodeJS.Timeout | undefined;
    const run = this.gates[group].run(userId, async () => {
      if (gaveUp) throw new Error('기다림을 그만둔 요청'); // 보내지 않는다 (답은 이미 했다)
      started = true;
      clearTimeout(capTimer);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      try {
        // 다른 주소로 가라는 답은 따라가지 않는다 (따라가면 키가 든 본문이 그 주소로도 간다)
        const res = await this.fetchImpl(url, { ...init, signal: ctl.signal, redirect: 'error' });
        const text = await res.text();
        return { status: res.status, headers: res.headers, data: readJson(group === 'AUTH' && res.ok ? text : hideSecrets(text, secrets)) };
      } catch (e) {
        throw noAnswer(e);
      } finally {
        clearTimeout(timer);
      }
    });
    if (!cap) return run;
    run.catch(() => {}); // 그만둔 뒤에 끝나는 run 의 거절은 여기서 버린다 (아래 race 는 그대로 받는다)
    const late = new Promise<never>((_, reject) => {
      capTimer = setTimeout(() => {
        if (started) return;
        gaveUp = true;
        reject(cap.late());
      }, cap.ms);
    });
    return Promise.race([run, late]);
  }
}
