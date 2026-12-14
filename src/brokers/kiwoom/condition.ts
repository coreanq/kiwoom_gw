/**
 * 조건검색 (요청할 때 한 번 검색, 실시간 유지 없음)
 * 접속 → LOGIN → CNSRLST(목록, 키움 내부 규칙상 먼저) → CNSRREQ(search_type 0, 연속조회) → 닫기
 */

import { KiwoomError, returnCodeOf } from './errors.ts';
import type { Socket } from './socket.ts';

const MAX_PAGES = 10;

export function isPing(msg: unknown): boolean {
  if (typeof msg === 'string') return msg.trim().toUpperCase() === 'PING';
  return typeof msg === 'object' && msg !== null && String((msg as Record<string, unknown>).trnm).toUpperCase() === 'PING';
}

/** trnm 이 맞는 응답이 올 때까지(마감 시각 전까지) 기다린다. PING 은 그대로 돌려보내고, 다른 메시지는 건너뛴다 */
export async function expectReply(s: Socket, trnm: string, deadline: number): Promise<Record<string, unknown>> {
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new KiwoomError('키움 웹소켓 응답 시간 초과');
    const msg = await s.next(left);
    if (isPing(msg)) {
      s.send(msg);
      continue;
    }
    if (typeof msg !== 'object' || msg === null) continue;
    const m = msg as Record<string, unknown>;
    if (String(m.trnm).toUpperCase() !== trnm) continue;
    const code = returnCodeOf(m);
    if (code !== 0) throw new KiwoomError(`키움 오류: ${String(m.return_msg ?? code)}`, code);
    return m;
  }
}

export async function login(s: Socket, token: string, deadline: number): Promise<void> {
  s.send({ trnm: 'LOGIN', token });
  await expectReply(s, 'LOGIN', deadline);
}

export async function listConditions(s: Socket, deadline: number): Promise<Array<{ seq: string; name: string }>> {
  s.send({ trnm: 'CNSRLST' });
  const r = await expectReply(s, 'CNSRLST', deadline);
  const rows = Array.isArray(r.data) ? r.data : [];
  return rows.map((row) => {
    const [seq, name] = Array.isArray(row) ? row : [(row as Record<string, unknown>).seq, (row as Record<string, unknown>).name];
    return { seq: String(seq ?? '').trim(), name: String(name ?? '') };
  });
}

function num(v: unknown): number | null {
  const s = String(v ?? '').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export async function searchCondition(s: Socket, seq: string, deadline: number) {
  await listConditions(s, deadline);

  const items: Array<Record<string, unknown>> = [];
  let contYn = 'N';
  let nextKey = '';
  let truncated = false;
  for (let page = 0; ; page += 1) {
    s.send({ trnm: 'CNSRREQ', seq, search_type: '0', stex_tp: 'K', cont_yn: contYn, next_key: nextKey });
    const r = await expectReply(s, 'CNSRREQ', deadline);
    if (Array.isArray(r.data)) items.push(...(r.data as Array<Record<string, unknown>>));
    if (r.cont_yn !== 'Y' || !r.next_key) break;
    if (page + 1 >= MAX_PAGES) {
      truncated = true; // 키움에 더 있지만 여기서 멈춤
      break;
    }
    contYn = 'Y';
    nextKey = String(r.next_key);
  }

  const normalized = items.map((it) => {
    const price = num(it['10']);
    const rate = num(it['12']);
    return {
      code: String(it['9001'] ?? '').trim().replace(/^[AJQ](?=[0-9A-Z]{6}$)/, ''),
      name: String(it['302'] ?? ''),
      price: price === null ? null : Math.abs(price),
      change: num(it['11']),
      // '000001500' = +1.50%
      changeRate: rate === null ? null : rate / 1000,
      volume: num(it['13']),
    };
  });
  return { items: normalized, truncated };
}
