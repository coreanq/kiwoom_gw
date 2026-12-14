/** 키움 오류 판별 (REST·WebSocket 공용) */

import { BrokerError } from '../types.ts';

export class KiwoomError extends BrokerError {
  readonly returnCode: number | null;
  readonly httpStatus: number | null;
  constructor(message: string, returnCode: number | null = null, httpStatus: number | null = null) {
    super(message);
    this.returnCode = returnCode;
    this.httpStatus = httpStatus;
  }

  /** HTTP 응답이 있었다 (없으면 연결 실패·시간 초과) */
  get answered(): boolean {
    return this.httpStatus !== null;
  }

  /** 키움이 코드로 거절했다 */
  get refused(): boolean {
    return this.returnCode !== null;
  }

  body(): Record<string, unknown> {
    return { error: this.message, kiwoomCode: this.returnCode };
  }
}

/** 키움 공식 SDK 와 같은 기준: 이 코드면 토큰을 다시 받아 한 번 재시도 */
const AUTH_RETRY_CODES = new Set([8005, 8031, 8103]);
const EMBEDDED_CODE = /\[(\d{3,5}):|CODE=(\d{3,5})/;

export function returnCodeOf(data: Record<string, unknown>): number {
  const raw = data.return_code;
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export function isAuthExpiry(code: number | null, msg: unknown): boolean {
  if (code !== null && AUTH_RETRY_CODES.has(code)) return true;
  const m = EMBEDDED_CODE.exec(String(msg ?? ''));
  return m !== null && AUTH_RETRY_CODES.has(Number(m[1] ?? m[2]));
}
