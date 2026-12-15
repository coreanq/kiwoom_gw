/** 테스트용 가짜 키움 서버 (fetch 대체). 실제 네트워크는 쓰지 않는다. */

import { kiwoomBroker, type KiwoomBrokerDeps } from '../src/brokers/kiwoom/index.ts';
import { TOSS_NOTICE } from '../src/brokers/toss/notice.ts';
import type { Brokers } from '../src/brokers/types.ts';
import { NOTICE_VERSION } from '../src/notice.ts';

/** 키움만 있는 증권사 목록 (createApp 의 brokers) */
export function kiwoomOnly(deps: KiwoomBrokerDeps): Brokers {
  return { kiwoom: kiwoomBroker(deps) };
}

/** 현재 고지 버전에 동의한 사용자 (고지 동의 확인을 지나는 /api 테스트용) */
export const currentConsent = () => ({ version: NOTICE_VERSION, at: '2026-12-11T00:00:00.000Z' });

/** 토스 고지의 현재 버전에 동의한 토스 사용자 (고지는 증권사마다 따로, 동의 기록은 그 증권사를 적는다) */
export const tossConsent = () => ({ version: TOSS_NOTICE.version, at: '2026-12-14T00:00:00.000Z', broker: 'toss' as const });

export interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

export function kstPlus(ms: number): string {
  const d = new Date(Date.now() + 9 * 3600_000 + ms);
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

export class FakeKiwoom {
  calls: Call[] = [];
  issued = 0;
  /** path → 응답 대기열. 비면 기본 성공 응답 */
  replies = new Map<string, Reply[]>();

  reply(path: string, ...replies: Reply[]): void {
    this.replies.set(path, [...(this.replies.get(path) ?? []), ...replies]);
  }

  apiCalls(): Call[] {
    return this.calls.filter((c) => !c.url.endsWith('/oauth2/token'));
  }

  tokenCalls(): Call[] {
    return this.calls.filter((c) => c.url.endsWith('/oauth2/token'));
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    this.calls.push({ url, headers, body });
    const path = new URL(url).pathname;

    const queued = this.replies.get(path)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) {
      return new Response(JSON.stringify(queued.body ?? {}), {
        status: queued.status ?? 200,
        headers: { 'content-type': 'application/json', ...(queued.headers ?? {}) },
      });
    }
    if (path === '/oauth2/token') {
      this.issued += 1;
      const token = `tok-${body.appkey}-${body.secretkey}-${this.issued}`;
      return Response.json({ token, token_type: 'bearer', expires_dt: kstPlus(86_400_000), return_code: 0 });
    }
    return Response.json({ return_code: 0, return_msg: '' });
  };
}

export const ENDPOINTS = {
  real: { rest: 'https://api.test', ws: 'wss://api.test:10000' },
  mock: { rest: 'https://mockapi.test', ws: 'wss://mockapi.test:10000' },
};
