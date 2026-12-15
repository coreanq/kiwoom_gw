/**
 * 토스 오류 판별. 거절(refused)은 토스가 4xx(408 은 빼고)와 오류 모양({ error: { code, message } }, 토큰 발급은 { error, error_description })으로
 * 답했을 때뿐이다. 5xx, 408, 시간 초과, 연결 실패, 읽을 수 없는 본문은 "알 수 없음" (주문이 접수됐는지 모른다).
 */

import { BrokerError } from '../types.ts';

export interface TossErrorInit {
  answered: boolean;
  refused: boolean;
  status?: number | null;
  code?: string | null;
  retryAfter?: number | null;
}

export class TossError extends BrokerError {
  readonly answered: boolean;
  readonly refused: boolean;
  /** 토스의 HTTP 상태 (답이 없었거나 중계 서버가 거절했으면 null) */
  readonly status: number | null;
  /** 토스 오류 코드 (ip-not-allowed, access_denied …). 토스가 코드를 주지 않았으면 null */
  readonly code: string | null;
  /** 429 의 Retry-After (초) */
  readonly retryAfter: number | null;

  constructor(message: string, init: TossErrorInit) {
    super(message);
    this.answered = init.answered;
    this.refused = init.refused;
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.retryAfter = init.retryAfter ?? null;
  }

  body(): Record<string, unknown> {
    return this.code === null ? { error: this.message } : { error: this.message, brokerCode: this.code };
  }
}

/** 이 코드의 401 이면 토큰을 다시 받아 한 번만 다시 보낸다 */
export const TOKEN_RETRY_CODES: ReadonlySet<string> = new Set(['invalid-token', 'expired-token', 'token-revoked']);

const IP_HINT = '토스증권 WTS 설정 > Open API > 허용 IP 관리 에서 중계 서버의 IP 를 등록하세요.';

interface Envelope {
  code: string;
  message: string;
  field: string | null;
  tickSize: string | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** OAuth 오류 코드 모양 (invalid_client, access_denied …) */
const OAUTH_CODE = /^[a-z_]+$/;

/**
 * 토스 오류 모양이면 그 코드·메시지, 아니면 null. { error: "<코드>", error_description } 모양은 토큰 발급(token)에서만,
 * 그리고 코드가 소문자와 _ 일 때만 (아니면 읽을 수 없는 답)
 */
export function envelopeOf(data: Record<string, unknown> | null, token: boolean): Envelope | null {
  const err = data?.error;
  if (typeof err === 'string') return token && OAUTH_CODE.test(err) ? { code: err, message: text(data?.error_description) ?? '', field: null, tickSize: null } : null;
  if (!err || typeof err !== 'object') return null;
  const e = err as Record<string, unknown>;
  const code = text(e.code);
  if (code === null) return null;
  const hint = e.data && typeof e.data === 'object' ? (e.data as Record<string, unknown>) : {};
  return { code, message: text(e.message) ?? '', field: text(hint.field), tickSize: text(hint.tickSize) };
}

/**
 * 토스가 답했지만 성공이 아닐 때. 메시지는 무슨 일인지와 토스 메시지를 담고, 허용 IP·기다릴 시간·문제 항목을 덧붙인다.
 * 토스 답에서 다른 것(requestId, data 의 나머지)은 넘기지 않는다
 */
export function answerError(status: number, data: Record<string, unknown> | null, retryAfter: number | null, token: boolean): TossError {
  const e = envelopeOf(data, token);
  let message = `${token ? '토스 토큰 발급 실패' : '토스 오류'}: ${e?.message || e?.code || `HTTP ${status}`}`;
  if (e?.field) message += ` (항목: ${e.field}${e.tickSize ? `, 호가 단위: ${e.tickSize}` : ''})`;
  if (e?.code === 'ip-not-allowed' || (token && e?.code === 'access_denied')) message += ` ${IP_HINT}`;
  if (status === 429 && retryAfter !== null) message += ` ${retryAfter}초 뒤에 다시 시도하세요.`;
  // 408(요청 시간 초과)은 오류 모양이 있어도 거절이 아니다: 주문이 접수되지 않았다는 증거가 아니다 (알 수 없음)
  return new TossError(message, { answered: true, refused: e !== null && status >= 400 && status < 500 && status !== 408, status, code: e?.code ?? null, retryAfter });
}

/** 성공 상태인데 본문을 읽을 수 없다 (알 수 없음) */
export function unreadable(status: number): TossError {
  return new TossError(`토스 응답을 읽지 못했습니다 (HTTP ${status})`, { answered: true, refused: false, status });
}

/**
 * 주문 요청이 토스로 나가기 전에 멈췄다 (토큰·계좌·간격 기다림): 보낸 것이 없는 것이 확실해 거절(refused)로 답한다.
 * kind 는 무슨 요청인가: 새 주문(order)이면 접수된 주문이 없다고, 취소·정정 요청이면 원래 주문이 그대로라고 알린다.
 * why 는 멈춘 단계, detail 은 그 단계의 TossError 글 (토큰·키·계좌번호·fetch 오류 글이 들어 있지 않다). 글이 아니면 null
 */
export function notSent(kind: 'order' | 'cancel' | 'modify', why: string, detail: string | null): TossError {
  const word = kind === 'cancel' ? '취소' : '정정';
  const head = kind === 'order'
    ? `토스에 주문을 보내지 않았습니다 (${why}). 접수된 주문은 없습니다.`
    : `토스에 ${word} 요청을 보내지 않았습니다 (${why}). 원래 주문은 ${word}되지 않고 그대로입니다.`;
  return new TossError(`${head}${detail ? ` 원인: ${detail}` : ''}`, { answered: false, refused: true });
}

/** 연결 실패·시간 초과: 토스가 답하지 않았다. fetch 오류 메시지(주소·내부 사정이 들어 있을 수 있음)는 넘기지 않는다 */
export function noAnswer(e: unknown): TossError {
  const name = e && typeof e === 'object' ? (e as { name?: unknown }).name : undefined;
  const timedOut = name === 'TimeoutError' || name === 'AbortError';
  return new TossError(timedOut ? '토스 응답 시간 초과' : '토스 서버에 연결하지 못했습니다.', { answered: false, refused: false });
}
