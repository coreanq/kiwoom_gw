/**
 * 키움 WebSocket 을 "보내고 다음 메시지 기다리기" 형태로 감싼 것
 */

import WebSocket from 'ws';
import { KiwoomError } from './errors.ts';

export interface Socket {
  send(message: unknown): void;
  /** 다음 메시지 (JSON 이면 객체). 시간 안에 안 오거나 연결이 끊기면 실패 */
  next(timeoutMs: number): Promise<unknown>;
  close(): void;
}

export type OpenSocket = (url: string, timeoutMs: number) => Promise<Socket>;

/** next() 가 시간 안에 메시지를 못 받음 (연결은 살아 있을 수 있다) */
export class SocketTimeout extends KiwoomError {
  constructor() {
    super('키움 웹소켓 응답 시간 초과');
  }
}

export const openWs: OpenSocket = (url, timeoutMs) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
    const queue: unknown[] = [];
    let waiter: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
    let failure: Error | null = null;
    let opened = false;

    const fail = (err: Error) => {
      failure ??= err;
      if (!opened) reject(err);
      if (waiter) {
        clearTimeout(waiter.timer);
        const w = waiter;
        waiter = null;
        w.reject(failure);
      }
    };

    ws.on('message', (data) => {
      const text = data.toString();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // 문자열 그대로 (예: "PING")
      }
      if (waiter) {
        clearTimeout(waiter.timer);
        const w = waiter;
        waiter = null;
        w.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    });
    ws.on('error', (err) => fail(new KiwoomError(`키움 웹소켓 오류: ${err.message}`)));
    ws.on('close', () => fail(new KiwoomError('키움 웹소켓 연결이 끊겼습니다.')));
    ws.on('open', () => {
      opened = true;
      resolve({
        send: (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
        next: (ms) => {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          if (failure) return Promise.reject(failure);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              waiter = null;
              rej(new SocketTimeout());
            }, ms);
            waiter = { resolve: res, reject: rej, timer };
          });
        },
        close: () => ws.close(),
      });
    });
  });
