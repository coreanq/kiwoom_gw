/**
 * 키움 REST 호출기
 * - 토큰은 프로세스 메모리에만 둔다 (디스크·로그에 남기지 않음)
 * - 캐시 키 = 사용자 + 모드 + 앱키 + 시크릿 → 시크릿이 틀리면 남의 토큰에 닿지 않음
 * - 재시도는 "토큰 만료/무효" 코드일 때 한 번뿐. 네트워크 오류·시간 초과·5xx 는 재시도하지 않는다
 *   (주문이 실제로 접수됐는지 모르는 상황에서 다시 보내면 이중 주문이 될 수 있음)
 */

import { sha256, type Mode } from '../../store.ts';
import { hideSecrets } from '../hide-secrets.ts';
import type { KiwoomCreds } from './index.ts';
import { login } from './condition.ts';
import { isAuthExpiry, KiwoomError, returnCodeOf } from './errors.ts';
import { openFillWatch, within, type FillWatch } from './fill-watch.ts';
import { openWs, type OpenSocket, type Socket } from './socket.ts';

export { isAuthExpiry, KiwoomError, returnCodeOf } from './errors.ts';

export interface Endpoint {
  rest: string;
  ws: string;
}
export type Endpoints = Record<Mode, Endpoint>;

export interface KiwoomRequest {
  apiId: string;
  path: string;
  body: Record<string, unknown>;
  nextKey?: string;
}

export interface KiwoomResult {
  data: Record<string, unknown>;
  contYn: string;
  nextKey: string;
}

const TIMEOUT_MS = 10_000;
/** 조건검색 한 번 전체(접속·LOGIN·목록·연속조회)에 쓰는 시간. Cloudflare 100초 제한보다 훨씬 짧게 */
const WS_BUDGET_MS = 20_000;

interface CachedToken {
  owner: string;
  token: string;
  expiresAt: number;
  /** 이 서버가 토큰을 받은 시각 */
  issuedAt: number;
  /** 키움이 준 만료 시각 문자열 그대로 (expires_dt) */
  expiresDt: string;
}

/** 실시간 확인(probe)에 넘기는 것: 토큰과 그 시각, 같은 주소로 웹소켓을 더 여는 함수, 마감 시각 */
export interface ProbeSession {
  token: string;
  issuedAt: number;
  expiresAt: number;
  expiresDt: string;
  open: () => Promise<Socket>;
  deadline: number;
}

function parseKstExpiry(dt: unknown): number {
  const s = String(dt ?? '');
  if (!/^\d{14}$/.test(s)) return Date.now() + 5 * 60_000; // 형식이 다르면 5분만 쓰고 다시 발급
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+09:00`).getTime();
}

export class KiwoomClient {
  readonly endpoints: Endpoints;
  private readonly fetchImpl: typeof fetch;
  private readonly tokens = new Map<string, CachedToken>();
  /** 받는 중인 토큰 요청들. dropUser 가 여기서 빼면 그 요청이 나중에 받은 토큰은 기억하지 않는다 */
  private readonly issuing = new Set<{ owner: string }>();
  private readonly openSocket: OpenSocket;
  private readonly wsBudgetMs: number;

  constructor(endpoints: Endpoints, fetchImpl: typeof fetch = fetch, opts: { openSocket?: OpenSocket; wsBudgetMs?: number } = {}) {
    this.endpoints = endpoints;
    this.fetchImpl = fetchImpl;
    this.openSocket = opts.openSocket ?? openWs;
    this.wsBudgetMs = opts.wsBudgetMs ?? WS_BUDGET_MS;
  }

  /**
   * 웹소켓을 한 번 열어 LOGIN 하고 fn 을 실행한 뒤 닫는다 (세션을 붙잡아 두지 않음).
   * LOGIN 에서 토큰 만료가 나오면 한 번만 새 토큰으로 다시 한다.
   * 재시도까지 포함해 전체가 하나의 마감 시각(deadline) 안에 끝나야 한다.
   */
  async wsSession<T>(owner: string, mode: Mode, creds: KiwoomCreds, fn: (s: Socket, deadline: number) => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.wsBudgetMs;
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.token(owner, mode, creds);
      const s = await this.openSocket(`${this.endpoints[mode].ws}/api/dostk/websocket`, Math.max(1, deadline - Date.now()));
      try {
        await login(s, token, deadline);
        return await fn(s, deadline);
      } catch (e) {
        if (attempt === 0 && e instanceof KiwoomError && isAuthExpiry(e.returnCode, e.message)) {
          this.tokens.delete(this.cacheKey(owner, mode, creds));
          continue;
        }
        throw e;
      } finally {
        s.close();
      }
    }
  }

  /**
   * 실시간 확인(probe)용: 같은 토큰으로 웹소켓을 여러 개 열 수 있게 하고, 끝나면 연 소켓을 모두 닫는다.
   * wsSession 과 달리 LOGIN 실패를 다시 하지 않는다 (확인 결과에 그대로 남김). 전체가 마감 시각 안에 끝난다
   */
  async probeSession<T>(owner: string, mode: Mode, creds: KiwoomCreds, fn: (p: ProbeSession) => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.wsBudgetMs;
    const token = await this.token(owner, mode, creds);
    const cached = this.tokens.get(this.cacheKey(owner, mode, creds));
    const opened: Socket[] = [];
    const open = async () => {
      const s = await this.openSocket(`${this.endpoints[mode].ws}/api/dostk/websocket`, Math.max(1, deadline - Date.now()));
      opened.push(s);
      return s;
    };
    try {
      return await fn({ token, issuedAt: cached?.issuedAt ?? Date.now(), expiresAt: cached?.expiresAt ?? 0, expiresDt: cached?.expiresDt ?? '', open, deadline });
    } finally {
      for (const s of opened) s.close();
    }
  }

  /**
   * 주문 하나의 체결을 기다릴 실시간 접속. REST 주문을 보내는 동안에도 열어 두고, 부르는 쪽이 close() 로 닫는다.
   * 토큰·접속·LOGIN·REG 00 이 모두 setupMs 안에 끝나지 않거나 하나라도 실패하면 null (던지지 않는다).
   * LOGIN 실패를 새 토큰으로 다시 하지 않는다: 주문을 늦추지 않으려고 바로 조회로 넘어간다.
   */
  async fillWatch(owner: string, mode: Mode, creds: KiwoomCreds, setupMs: number): Promise<FillWatch | null> {
    const deadline = Date.now() + setupMs;
    try {
      const token = await within(this.token(owner, mode, creds), deadline);
      if (token === null) return null;
      const url = `${this.endpoints[mode].ws}/api/dostk/websocket`;
      return await openFillWatch(() => this.openSocket(url, Math.max(1, deadline - Date.now())), token, Math.max(0, deadline - Date.now()));
    } catch {
      return null;
    }
  }

  /** 정지·재발급·삭제 때 그 사용자의 토큰을 메모리에서 지운다 */

  dropUser(owner: string): void {
    for (const [key, t] of this.tokens) if (t.owner === owner) this.tokens.delete(key);
    for (const request of this.issuing) if (request.owner === owner) this.issuing.delete(request);
  }

  async token(owner: string, mode: Mode, creds: KiwoomCreds): Promise<string> {
    const key = this.cacheKey(owner, mode, creds);
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - Date.now() > 60_000) return cached.token;

    const request = { owner };
    this.issuing.add(request);
    try {
      const issued = await this.issue(mode, creds);
      if (this.issuing.has(request)) this.tokens.set(key, { owner, ...issued });
      return issued.token;
    } finally {
      this.issuing.delete(request);
    }
  }

  private async issue(mode: Mode, creds: KiwoomCreds): Promise<Omit<CachedToken, 'owner'>> {
    const res = await this.post(`${this.endpoints[mode].rest}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=UTF-8', 'api-id': 'au10001' },
      body: JSON.stringify({ grant_type: 'client_credentials', appkey: creds.appKey, secretkey: creds.secretKey }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await this.readJson(res);
    const code = returnCodeOf(data);
    if (!res.ok || code !== 0 || typeof data.token !== 'string') {
      const why = hideSecrets(String(data.return_msg ?? res.status), [creds.appKey, creds.secretKey]);
      throw new KiwoomError(`키움 토큰 발급 실패: ${why}`, code || null, res.status);
    }
    return { token: data.token, expiresAt: parseKstExpiry(data.expires_dt), issuedAt: Date.now(), expiresDt: String(data.expires_dt ?? '') };
  }

  async call(owner: string, mode: Mode, creds: KiwoomCreds, req: KiwoomRequest): Promise<KiwoomResult> {
    let { res, data } = await this.send(owner, mode, creds, req);
    if (res.status === 401 || isAuthExpiry(returnCodeOf(data), data.return_msg)) {
      this.tokens.delete(this.cacheKey(owner, mode, creds));
      ({ res, data } = await this.send(owner, mode, creds, req));
    }

    const code = returnCodeOf(data);
    if (!res.ok || code !== 0) {
      const msg = String(data.return_msg ?? '') || `HTTP ${res.status}`;
      throw new KiwoomError(`키움 오류: ${msg}`, code || null, res.status);
    }
    return { data, contYn: res.headers.get('cont-yn') ?? 'N', nextKey: res.headers.get('next-key') ?? '' };
  }

  private async send(owner: string, mode: Mode, creds: KiwoomCreds, req: KiwoomRequest) {
    const token = await this.token(owner, mode, creds);
    const headers: Record<string, string> = {
      'content-type': 'application/json;charset=UTF-8',
      authorization: `Bearer ${token}`,
      'api-id': req.apiId,
    };
    if (req.nextKey) {
      headers['cont-yn'] = 'Y';
      headers['next-key'] = req.nextKey;
    }
    const res = await this.post(`${this.endpoints[mode].rest}${req.path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { res, data: await this.readJson(res, [token, creds.appKey, creds.secretKey]) };
  }

  /**
   * 연결 실패·시간 초과도 KiwoomError 로 (returnCode 없음 = 키움이 답하지 않음).
   * fetch 오류 글은 넘기지 않는다: 헤더 값(접근 토큰)이 들어 있을 수 있고, 주문이면 기록에 남는다.
   * 다른 주소로 가라는 답은 따라가지 않는다 (따라가면 키가 든 본문이 그 주소로도 간다)
   */
  private async post(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, redirect: 'error' });
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') throw new KiwoomError('키움 응답 시간 초과');
      throw new KiwoomError('키움 서버에 연결하지 못했습니다.');
    }
  }

  /** secrets: 답에 그대로 들어 있으면 가릴 값 */
  private async readJson(res: Response, secrets: string[] = []): Promise<Record<string, unknown>> {
    const text = hideSecrets(await res.text(), secrets);
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  private cacheKey(owner: string, mode: Mode, creds: KiwoomCreds): string {
    return sha256(`${owner}\n${mode}\n${creds.appKey}\n${creds.secretKey}`);
  }
}
