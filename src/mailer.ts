/**
 * 메일 발송 (Cloudflare Email Sending REST API) + 예산.
 * 월 3,000통 안에서 하루 예산으로 나눠 쓰고, 같은 주소로는 자주 보내지 않는다.
 * 카운터는 자기 JSON 파일에 저장해 재시작해도 이어진다. 주소는 sha256 으로만 저장한다.
 * 본문·주소·토큰은 로그에 남기지 않는다.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type MailKind = 'confirm' | 'recover' | 'admin';
/** senderName: 보내는 이 이름 (받는 사람의 증권사 서버 이름). 없으면 SENDER_NAME */
export interface MailMessage { to: string; subject: string; text: string; html: string; senderName?: string }
export type SendFn = (m: MailMessage) => Promise<{ ok: boolean; status: number }>;

/** 보내는 이 이름의 기본값 (키움 메일과 증권사를 모르는 메일) */
export const SENDER_NAME = '키움 중계 서버';

export function cloudflareSender(
  cfg: { accountId: string; apiToken: string; from: string; replyTo: string | null },
  fetchImpl: typeof fetch = fetch,
): SendFn {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/email/sending/send`;
  return async (m) => {
    const body: Record<string, unknown> = {
      to: m.to,
      from: { address: cfg.from, name: m.senderName ?? SENDER_NAME },
      ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
      subject: m.subject,
      text: m.text,
      html: m.html,
    };
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => null)) as { success?: boolean } | null;
      return { ok: res.status === 200 && json?.success === true, status: res.status };
    } catch {
      return { ok: false, status: 0 };
    }
  };
}

/** reserve: 그 종류의 오늘 남은 양이 keep 통 이하라 보내지 않음 (거절 알림이 운영자 발송 예비분을 남길 때) */
export type SendOutcome = 'sent' | 'budget' | 'throttled' | 'reserve' | 'failed';
type Budget = { confirm: number; recover: number; admin: number; monthly: number };
/** 관리 화면의 발송 현황: 오늘(한국 시간)·이번 달 보낸 수, 429 로 공개 발송을 멈춘 시각, 설정된 한도 */
export interface MailStats {
  day: string;
  month: string;
  sent: Record<MailKind, number>;
  monthTotal: number;
  blockedUntil: string | null;
  budget: Budget;
}

const KST_MS = 9 * 3600_000;
const DAY_MS = 24 * 3600_000;
const ADDRESS_GAP_MS = 10 * 60_000;
const ADDRESS_PER_DAY = 3;

const kstDay = (ms: number) => new Date(ms + KST_MS).toISOString().slice(0, 10);
const nextKstMidnight = (ms: number) => (Math.floor((ms + KST_MS) / DAY_MS) + 1) * DAY_MS - KST_MS;
const hashAddress = (to: string) => createHash('sha256').update(to.trim().toLowerCase()).digest('hex');

interface State {
  day: string;
  month: string;
  sent: Record<MailKind, number>;
  monthTotal: number;
  /** 429 로 공개 발송을 멈춘 시각(ms). 지나면 풀린다 */
  blockedUntil: number | null;
  /** 오늘 실패한 발송 수 (재시도하지 않고 기록만 한다) */
  failed: number;
  /** 주소 sha256 → 마지막 발송 시각과 오늘 발송 수. confirm·recover 만 센다 */
  addrs: Record<string, { last: number; count: number }>;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

export class Mailer {
  private readonly file: string;
  private readonly sendFn: SendFn;
  private readonly now: () => number;
  private readonly budget: Budget;
  private state: State;

  constructor(o: { file: string; send: SendFn; now: () => number; budget: Budget }) {
    this.file = o.file;
    this.sendFn = o.send;
    this.now = o.now;
    this.budget = o.budget;
    this.state = this.load();
    this.roll();
  }

  /** 검사만 한다 (세지 않는다). 호출자는 링크를 만들기 전에 먼저 확인한다. keep: 이 종류의 오늘 남은 양이 이만큼 이하이면 보내지 않는다 */
  allow(kind: MailKind, to: string, keep = 0): 'ok' | 'budget' | 'throttled' | 'reserve' {
    this.roll();
    const s = this.state;
    if (kind !== 'admin') {
      if (s.blockedUntil !== null) return 'budget';
      if (s.monthTotal >= this.budget.monthly) return 'budget';
    }
    if (s.sent[kind] >= this.budget[kind]) return 'budget';
    if (this.budget[kind] - s.sent[kind] <= keep) return 'reserve';
    if (kind !== 'admin') {
      const a = s.addrs[hashAddress(to)];
      if (a && (this.now() - a.last < ADDRESS_GAP_MS || a.count >= ADDRESS_PER_DAY)) return 'throttled';
    }
    return 'ok';
  }

  async send(kind: MailKind, m: MailMessage, keep = 0): Promise<SendOutcome> {
    // 검사와 예약을 같은 동기 구간에서 한다. 보내는 동안 들어온 요청도 예약된 수를 본다 (예비분 keep 도 정확히 지켜진다)
    const verdict = this.allow(kind, m.to, keep);
    if (verdict !== 'ok') return verdict;
    const s = this.state;
    const day = s.day;
    const month = s.month;
    const key = kind === 'admin' ? null : hashAddress(m.to);
    const previous = key === null ? undefined : s.addrs[key];
    s.sent[kind]++;
    s.monthTotal++;
    if (key !== null) s.addrs[key] = { last: this.now(), count: (previous?.count ?? 0) + 1 };

    let r: { ok: boolean; status: number };
    try {
      r = await this.sendFn(m);
    } catch {
      r = { ok: false, status: 0 };
    }
    this.roll();
    if (r.ok) {
      this.save();
      return 'sent';
    }
    // 실패: 예약을 정확히 되돌린다 (보내는 사이 날·달이 바뀌었으면 이미 비워진 카운터는 건드리지 않는다)
    if (s.day === day) {
      s.sent[kind]--;
      if (key !== null) {
        if (previous) s.addrs[key] = previous;
        else delete s.addrs[key];
      }
    }
    if (s.month === month) s.monthTotal--;
    s.failed++;
    if (r.status === 429) s.blockedUntil = nextKstMidnight(this.now());
    this.save();
    return 'failed';
  }

  stats(): MailStats {
    this.roll();
    const s = this.state;
    return {
      day: s.day,
      month: s.month,
      sent: { ...s.sent },
      monthTotal: s.monthTotal,
      blockedUntil: s.blockedUntil === null ? null : new Date(s.blockedUntil).toISOString(),
      budget: { ...this.budget },
    };
  }

  /** 날·달이 바뀌었으면 카운터를 비우고, 지난 429 차단을 푼다 */
  private roll(): void {
    const s = this.state;
    const now = this.now();
    const day = kstDay(now);
    if (s.day !== day) {
      s.day = day;
      s.sent = { confirm: 0, recover: 0, admin: 0 };
      s.failed = 0;
      s.addrs = {};
    }
    if (s.month !== day.slice(0, 7)) {
      s.month = day.slice(0, 7);
      s.monthTotal = 0;
    }
    if (s.blockedUntil !== null && now >= s.blockedUntil) s.blockedUntil = null;
  }

  private load(): State {
    const fresh: State = {
      day: '',
      month: '',
      sent: { confirm: 0, recover: 0, admin: 0 },
      monthTotal: 0,
      blockedUntil: null,
      failed: 0,
      addrs: {},
    };
    if (!existsSync(this.file)) return fresh;
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<State>;
      const addrs: State['addrs'] = {};
      for (const [k, v] of Object.entries(j.addrs ?? {})) addrs[k] = { last: num(v?.last), count: num(v?.count) };
      return {
        day: typeof j.day === 'string' ? j.day : '',
        month: typeof j.month === 'string' ? j.month : '',
        sent: { confirm: num(j.sent?.confirm), recover: num(j.sent?.recover), admin: num(j.sent?.admin) },
        monthTotal: num(j.monthTotal),
        blockedUntil: typeof j.blockedUntil === 'number' && Number.isFinite(j.blockedUntil) ? j.blockedUntil : null,
        failed: num(j.failed),
        addrs,
      };
    } catch {
      return fresh;
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
