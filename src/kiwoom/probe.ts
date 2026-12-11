/**
 * 실시간 접속 확인 (읽기 전용, 주문 없음).
 * 1) 첫 접속 A: LOGIN → 실시간 항목 00(주문체결) REG → 받아들여지면 바로 REMOVE
 * 2) 같은 토큰으로 두 번째 접속 B: LOGIN → waitMs 동안 A 를 지켜본다 (끊기는지, 키움이 무엇을 보내는지)
 * 단계마다 따로 잡아 결과에 남긴다. 소켓을 닫는 것은 부르는 쪽(KiwoomClient)이 한다.
 */

import { expectReply, isPing, login } from './condition.ts';
import { KiwoomError } from './errors.ts';
// 주문 체결 대기(fill-watch)가 보내는 것과 똑같이 등록해서, 확인 결과가 그 등록에도 들어맞게 한다
import { REALTIME_00 as REALTIME_ITEM } from './fill-watch.ts';
import { SocketTimeout, type Socket } from './socket.ts';

export interface ProbeEnv {
  /** 같은 주소로 새 웹소켓을 연다 */
  open: () => Promise<Socket>;
  token: string;
  /** 이 시각(ms)까지 모두 끝낸다 */
  deadline: number;
  /** B 가 로그인한 뒤 A 를 지켜보는 시간(ms). 마감 시각을 넘지 않게 줄인다 */
  waitMs: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 키움이 보낸 프레임에서 판단에 필요한 칸만 (값을 그대로) */
function summarize(msg: unknown): unknown {
  if (typeof msg !== 'object' || msg === null) return String(msg).slice(0, 200);
  const m = msg as Record<string, unknown>;
  return Object.fromEntries(['trnm', 'return_code', 'return_msg', 'code', 'message'].filter((k) => m[k] !== undefined).map((k) => [k, m[k]]));
}

/** 새 접속을 열고 LOGIN. 실패해도 던지지 않고 이유를 돌려준다 (열린 소켓은 부르는 쪽이 닫음) */
async function connect(env: ProbeEnv): Promise<{ socket: Socket | null; ok: boolean; error: string | null }> {
  let socket: Socket | null = null;
  try {
    socket = await env.open();
    await login(socket, env.token, env.deadline);
    return { socket, ok: true, error: null };
  } catch (e) {
    return { socket, ok: false, error: message(e) };
  }
}

/** until 까지 A 를 지켜본다. PING 은 돌려보내고, 다른 프레임은 적어 둔다 */
async function watch(s: Socket, until: number) {
  const frames: unknown[] = [];
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) return { closed: false, error: null, frames };
    try {
      const msg = await s.next(left);
      if (isPing(msg)) {
        s.send(msg);
        continue;
      }
      frames.push(summarize(msg));
    } catch (e) {
      if (e instanceof SocketTimeout) return { closed: false, error: null, frames };
      return { closed: true, error: message(e), frames };
    }
  }
}

export async function probeRealtime(env: ProbeEnv) {
  const register = { ok: false, returnCode: null as number | null, message: '', removed: false, removeError: null as string | null };
  const first = await connect(env);
  const firstLogin = { ok: first.ok, error: first.error };
  const a = first.ok ? first.socket : null;

  if (a) {
    const s = a;
    try {
      s.send({ trnm: 'REG', grp_no: '1', refresh: '1', data: REALTIME_ITEM });
      const r = await expectReply(s, 'REG', env.deadline);
      register.ok = true;
      register.returnCode = 0;
      register.message = String(r.return_msg ?? '');
    } catch (e) {
      register.returnCode = e instanceof KiwoomError ? e.returnCode : null;
      register.message = message(e);
    }
    if (register.ok) {
      try {
        s.send({ trnm: 'REMOVE', grp_no: '1', data: REALTIME_ITEM });
        await expectReply(s, 'REMOVE', env.deadline);
        register.removed = true;
      } catch (e) {
        register.removeError = message(e);
      }
    }
  } else {
    register.message = '첫 접속의 로그인이 안 돼 확인하지 못했습니다.';
  }

  const twoSessions = {
    firstLogin,
    secondLogin: { ok: false, error: null as string | null },
    waitedMs: 0,
    firstClosed: null as boolean | null,
    firstError: null as string | null,
    firstMessages: [] as unknown[],
    explanation: '',
  };
  if (!a) {
    twoSessions.secondLogin.error = '첫 접속의 로그인이 안 돼 두 번째 접속은 해 보지 않았습니다.';
    twoSessions.explanation = `첫 접속의 로그인이 실패했습니다: ${firstLogin.error}`;
    return { register, twoSessions };
  }

  const second = await connect(env);
  twoSessions.secondLogin = { ok: second.ok, error: second.error };
  const started = Date.now();
  const watched = await watch(a, Math.min(started + env.waitMs, env.deadline));
  twoSessions.waitedMs = Date.now() - started;
  twoSessions.firstClosed = watched.closed;
  twoSessions.firstError = watched.error;
  twoSessions.firstMessages = watched.frames;
  const seconds = (twoSessions.waitedMs / 1000).toFixed(1);
  if (!twoSessions.secondLogin.ok) {
    twoSessions.explanation = `같은 토큰으로 두 번째 접속의 로그인이 실패했습니다: ${twoSessions.secondLogin.error}`;
  } else if (watched.closed) {
    twoSessions.explanation = '같은 토큰으로 두 번째 접속이 로그인하자 첫 번째 접속이 끊겼습니다. 한 토큰으로는 웹소켓 접속을 하나만 유지할 수 있는 것으로 보입니다.';
  } else {
    twoSessions.explanation = `같은 토큰으로 두 접속 모두 로그인됐고, 약 ${seconds}초 동안 첫 번째 접속이 끊기지 않았습니다.`;
  }
  return { register, twoSessions };
}
