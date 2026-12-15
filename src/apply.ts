/**
 * 공개 신청(/apply), 메일 보냄(/apply/sent), 링크 다시 받기(/recover), 개인정보 안내(/privacy).
 * 주소 상태별 메일 표와 발송은 link-mail.ts, 링크를 여는 화면(/l/:token)은 links.ts.
 * - 끝나면 언제나 303 → /apply/sent. 주소의 가입 여부는 화면으로 알 수 없고, 메일 내용만 상태에 따라 다르다.
 *   닫힘·IP 한도·대기 한도로 거절할 때도 주소를 보기 전에 거절해, 모든 주소에 같은 답을 준다.
 * - 한도·중복 검사는 마지막 await(Turnstile, MX) 뒤 한 동기 블록에서 다시 하고 그 자리에서 센다 (단일 프로세스 전제).
 * - 메일 주소·링크·본문·헤더는 로그에 남기지 않는다.
 */

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { deliver, planFor, sameTarget, targetOf } from './link-mail.ts';
import type { Mailer } from './mailer.ts';
import type { Brokers } from './brokers/types.ts';
import {
  applyFormPage, privacyPage, publicMessagePage, recoverFormPage, sentPage, type ApplyBroker, type ApplyValues, type RecoverPurpose,
} from './public-pages.ts';
import { defaultMode } from './pages.ts';
import { clientIpKey, DailyCounter, PUBLIC_BODY_LIMIT, sameOrigin, type HasMailDomain, type VerifyTurnstile } from './public-guard.ts';
import { BROKER_IDS, type ApplicationInput, type Store } from './store.ts';

export interface PublicDeps {
  store: Store;
  /** 메일의 키 문장은 받는 사용자의 증권사 것 */
  brokers: Brokers;
  publicOrigin: string;
  now: () => number;
  mailer?: Mailer;
  verifyTurnstile?: VerifyTurnstile;
  hasMailDomain: HasMailDomain;
  turnstileSiteKey?: string;
  operatorContact?: string | null;
}

/** app.ts 의 page(): 공통 보안 헤더. turnstile 이면 Turnstile 스크립트·iframe 을 CSP 에 더한다 */
export type PageFn = (c: Context, html: string, status?: ContentfulStatusCode, opts?: { turnstile?: boolean; copyScript?: boolean }) => Response | Promise<Response>;

const APPLY_PER_IP = 3;
const RECOVER_PER_IP = 5;
export const PENDING_CAP = 30;
/** 메일 도메인은 신청자가 정한다: DNS 가 늦으면 메일을 못 받는 주소로 본다 */
const MX_TIMEOUT_MS = 3000;

type OpenDeps = Pick<PublicDeps, 'store' | 'mailer' | 'verifyTurnstile' | 'operatorContact'>;

/** 신청을 열지 못하게 하는 빠진 조건의 이름 (관리 화면용. 값은 담지 않는다) */
export function applyBlockers(d: OpenDeps): string[] {
  const missing: string[] = [];
  if (!d.mailer) missing.push('메일 발송 설정');
  if (!d.verifyTurnstile) missing.push('Turnstile 설정');
  if (!d.operatorContact) missing.push('OPERATOR_CONTACT');
  if (!d.store.meta().applyOpen) missing.push('스위치');
  return missing;
}

/** 신청 열림: 운영자 스위치 + 메일 발송 + Turnstile + 문의처 */
export function applyOpen(d: OpenDeps): boolean {
  return applyBlockers(d).length === 0;
}

/** 토스 신청을 받지 않는 이유 (관리 화면용). 비어 있으면 받는 중: 신청이 열림 + 토스가 이 서버에 있음 + 토스 신청 스위치 (기본 꺼짐) */
export function tossApplyBlockers(d: OpenDeps & Pick<PublicDeps, 'brokers'>): string[] {
  const reasons: string[] = [];
  if (applyBlockers(d).length > 0) reasons.push('신청 받기가 닫혀 있음');
  if (!d.brokers.toss) reasons.push('토스증권 연결 없음');
  if (!d.store.meta().tossApplyOpen) reasons.push('토스 신청 스위치 꺼짐');
  return reasons;
}

/**
 * 신청서에서 고를 수 있는 증권사 (GET, POST, 마지막 await 뒤에 같은 판단): 키움, 그리고 토스 신청이 열렸으면 토스.
 * 첫째(키움)가 기본: 증권사 칸이 없는 신청서(토스가 닫혀 있을 때의 예전 신청서)는 키움으로 받는다
 */
function offeredBrokers(d: PublicDeps): ApplyBroker[] {
  const offered: ApplyBroker[] = [];
  if (d.brokers.kiwoom) offered.push(d.brokers.kiwoom);
  if (d.brokers.toss && tossApplyBlockers(d).length === 0) offered.push(d.brokers.toss);
  return offered;
}

/** /recover 는 신청 스위치와 상관없다 (신청을 닫아도 기존 사용자는 재발급·중단 메일을 받아야 한다) */
function recoverOpen(d: PublicDeps): boolean {
  return !!d.mailer && !!d.verifyTurnstile && !!d.operatorContact;
}

/** 확인을 기다리는 신청이 한도에 찼는지 (/apply 와 신청 확인 링크가 같은 한도를 본다) */
export function pendingFull(store: Store): boolean {
  return store.listApplications().filter((a) => a.state === 'pending').length >= PENDING_CAP;
}

/**
 * 공개 POST 공통 (/apply, /recover, 링크), 이 순서로: 본문을 읽기 전에 크기 제한(413), 다른 사이트에서 보낸 요청 거절(403),
 * cf-connecting-ip 가 없거나 IP 가 아니면 거절(400. 다른 헤더나 소켓 주소로 대신하지 않는다)
 */
export function postGuards(page: PageFn, publicOrigin: string): { limit: MiddlewareHandler; sameSite: MiddlewareHandler; knownIp: MiddlewareHandler } {
  const origin = new URL(publicOrigin).origin;
  return {
    limit: bodyLimit({
      maxSize: PUBLIC_BODY_LIMIT,
      onError: (c) => page(c, publicMessagePage('보낸 내용이 너무 큽니다', '입력한 내용을 줄여 다시 보내 주세요.'), 413),
    }),
    sameSite: async (c, next) => {
      if (!sameOrigin(c.req.raw.headers, origin)) return page(c, publicMessagePage('접근 거부', '다른 사이트에서 보낸 요청은 받지 않습니다.'), 403);
      await next();
    },
    knownIp: async (c, next) => {
      if (!clientIpKey(c.req.raw.headers)) return page(c, publicMessagePage('요청 거부', '접속 정보를 확인할 수 없습니다.'), 400);
      await next();
    },
  };
}

// ── 신청서 읽기 ───────────────────────────────────────

/** 이름·사유에서 지우는 제어 문자와 방향 전환 문자 */
const CONTROL = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

type FormBody = Record<string, unknown>;

function one(v: unknown): string {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === 'string' ? x : '';
}

function all(v: unknown): string[] {
  return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');
}

const EMAIL_MAX = 254;
const clean = (v: unknown) => one(v).replace(CONTROL, '').trim();
const length = (s: string) => [...s].length;
/** 넣은 그대로 (길이 검사는 parseEmail). 신청서에 다시 보여 줄 때만 칸 길이로 자른다 */
const typedEmail = (form: FormBody) => one(form.email).trim();
const fitEmail = <T extends { email: string }>(v: T): T => ({ ...v, email: v.email.slice(0, EMAIL_MAX) });

/** 신청 메일 주소 검사 (관리 화면의 메일 넣기도 같은 검사). 소문자로 맞춘 주소, 맞지 않으면 null */
export function parseEmail(typed: string): string | null {
  const e = typed.toLowerCase();
  return e.length <= EMAIL_MAX && EMAIL.test(e) ? e : null;
}

/**
 * 신청서의 증권사 칸 → 고른 증권사. 칸이 없거나 비었으면 키움. 지금 고를 수 없는 증권사(토스 신청이 닫힘, 이 서버에 없음)면 'closed',
 * 모르는 값이면 null
 */
function pickBroker(d: PublicDeps, form: FormBody): ApplyBroker | 'closed' | null {
  const raw = one(form.broker);
  const id = raw === '' ? 'kiwoom' : BROKER_IDS.find((b) => b === raw);
  if (!id) return null;
  return offeredBrokers(d).find((b) => b.id === id) ?? 'closed';
}

/** broker: 고른 증권사. 모드·권한·고지는 그 증권사 것만 읽는다 (그 증권사에 없는 권한은 버린다) */
function readApply(form: FormBody, broker: ApplyBroker): { values: ApplyValues; modeOk: boolean } {
  const mode = one(form.mode);
  const picked = new Set(all(form.perm));
  const offered = broker.modes.find((m) => m === mode);
  return {
    modeOk: offered !== undefined,
    values: {
      email: typedEmail(form),
      name: clean(form.name),
      mode: offered ?? defaultMode(broker),
      permissions: broker.permissions.filter((p) => picked.has(p)),
      reason: clean(form.reason),
      notices: broker.notice.items.filter((n) => one(form[`notice_${n.id}`]) !== '').map((n) => n.id),
      privacy: one(form.privacy) !== '',
      age: one(form.age) !== '',
    },
  };
}

function applyError(v: ApplyValues, modeOk: boolean, broker: ApplyBroker): string | null {
  if (!parseEmail(v.email)) return '메일 주소를 확인하세요.';
  if (length(v.name) < 1 || length(v.name) > 30) return '이름은 1~30자로 넣으세요.';
  if (!modeOk) return '희망 모드를 고르세요.';
  if (v.permissions.length === 0) return '쓰려는 기능을 하나 이상 고르세요.';
  if (length(v.reason) < 1 || length(v.reason) > 200) return '신청 사유는 1~200자로 넣으세요.';
  if (v.notices.length !== broker.notice.items.length) return '책임 고지의 모든 항목을 확인해야 신청할 수 있습니다.';
  if (!v.privacy) return '개인정보 수집·이용에 동의해야 신청할 수 있습니다.';
  if (!v.age) return '만 19세 이상만 신청할 수 있습니다.';
  return null;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([p.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

// ── 라우트 ────────────────────────────────────────────

type PublicEnv = { Variables: { ipKey: string; rawIp: string } };

export function publicRoutes(d: PublicDeps, page: PageFn): Hono<PublicEnv> {
  const r = new Hono<PublicEnv>();
  const perIp = new DailyCounter(d.now);
  const siteKey = d.turnstileSiteKey ?? '';

  const message = (c: Context, status: ContentfulStatusCode, title: string, text: string) => page(c, publicMessagePage(title, text), status);
  const applyClosed = (c: Context, status: ContentfulStatusCode) => message(c, status, '사용 신청', '지금은 신청을 받지 않습니다.');
  /** 고른 증권사의 신청을 지금 받지 않는다 (토스 신청이 닫혔거나 토스가 이 서버에 없다). 주소를 보기 전에 답한다 */
  const brokerClosed = (c: Context) => message(c, 503, '사용 신청', '지금은 고른 증권사의 신청을 받지 않습니다.');
  const recoverClosed = (c: Context, status: ContentfulStatusCode) =>
    message(c, status, '링크 다시 받기', '지금은 메일을 보낼 수 없습니다. 잠시 뒤 다시 시도하세요.');
  const tooMany = (c: Context) => message(c, 429, '요청이 너무 많습니다', '오늘은 이 접속에서 더 보낼 수 없습니다. 내일 다시 시도하세요.');

  // 본문을 읽기 전에 크기 제한 → 같은 출처 → cf-connecting-ip (없으면 knownIp 가 거절) → 횟수를 셀 IP 키
  const { limit, sameSite, knownIp } = postGuards(page, d.publicOrigin);
  const ipVars: MiddlewareHandler<PublicEnv> = async (c, next) => {
    c.set('ipKey', clientIpKey(c.req.raw.headers)!); // knownIp 가 이미 확인했다
    // Turnstile 에는 /64 키가 아니라 받은 주소 그대로
    c.set('rawIp', (c.req.header('cf-connecting-ip') ?? '').trim());
    await next();
  };

  /** Turnstile → 메일 도메인. 문제가 있으면 신청서에 보여 줄 문구 */
  const humanAndDomain = async (verify: VerifyTurnstile, form: FormBody, rawIp: string, email: string): Promise<string | null> => {
    if (!(await verify(one(form['cf-turnstile-response']), rawIp))) return '자동 입력 방지 확인에 실패했습니다. 다시 시도하세요.';
    const domain = email.slice(email.indexOf('@') + 1);
    if (!(await withTimeout(d.hasMailDomain(domain), MX_TIMEOUT_MS, false))) return '이 메일 주소의 도메인으로는 메일을 보낼 수 없습니다. 주소를 확인하세요.';
    return null;
  };

  /** 증권사를 고를 수 있으면(둘 이상) 그 목록, 아니면 null (키움만 받을 때는 예전 신청서 그대로) */
  const choiceOf = (offered: ApplyBroker[]) => (offered.length > 1 ? offered : null);

  // ?broker= 로 고른 증권사의 신청서. 고를 수 없는 값이면 첫째(키움) 신청서
  r.get('/apply', (c) => {
    const offered = offeredBrokers(d);
    if (!applyOpen(d) || offered.length === 0) return applyClosed(c, 200);
    const broker = offered.find((b) => b.id === c.req.query('broker')) ?? offered[0];
    return page(c, applyFormPage(siteKey, broker, choiceOf(offered)), 200, { turnstile: true });
  });
  r.get('/apply/sent', (c) => page(c, sentPage()));
  r.get('/recover', (c) => (recoverOpen(d) ? page(c, recoverFormPage(siteKey, d.brokers), 200, { turnstile: true }) : recoverClosed(c, 200)));
  r.get('/privacy', (c) => page(c, privacyPage(d.operatorContact ?? null, d.brokers)));

  r.post('/apply', limit, sameSite, knownIp, ipVars, async (c) => {
    const { mailer, verifyTurnstile } = d;
    if (!mailer || !verifyTurnstile || !applyOpen(d)) return applyClosed(c, 503);
    const form: FormBody = await c.req.parseBody({ all: true }).catch(() => ({}));
    // 증권사부터: 고를 수 없는 증권사면 주소를 보기 전에 거절한다 (아무것도 저장하지 않는다)
    const offered = offeredBrokers(d);
    if (offered.length === 0) return applyClosed(c, 503);
    const picked = pickBroker(d, form);
    if (picked === 'closed') return brokerClosed(c);
    const broker = picked ?? offered[0];
    const { values, modeOk } = readApply(form, broker);
    const reshow = (error: string) => page(c, applyFormPage(siteKey, broker, choiceOf(offered), fitEmail(values), error), 400, { turnstile: true });
    if (picked === null) return reshow('신청할 증권사를 고르세요.');
    const invalid = applyError(values, modeOk, broker);
    if (invalid) return reshow(invalid);
    const email = parseEmail(values.email)!;
    const problem = await humanAndDomain(verifyTurnstile, form, c.get('rawIp'), email);
    if (problem) return reshow(problem);

    // ── 마지막 await 뒤: 주소를 보기 전에 다시 거절하고, 여기서 센다 ──
    if (!applyOpen(d)) return applyClosed(c, 503);
    if (!offeredBrokers(d).some((b) => b.id === broker.id)) return brokerClosed(c);
    if (pendingFull(d.store)) {
      return message(c, 503, '사용 신청', '확인을 기다리는 신청이 많아 지금은 새 신청을 받지 않습니다. 나중에 다시 신청하세요.');
    }
    if (!perIp.hit(`apply|${c.get('ipKey')}`, APPLY_PER_IP)) return tooMany(c);

    const input: ApplicationInput = {
      email, name: values.name, mode: values.mode, broker: broker.id, permissions: values.permissions, reason: values.reason,
      consent: { version: broker.notice.version, at: new Date(d.now()).toISOString(), broker: broker.id },
    };
    const target = targetOf(d.store, email);
    const plan = planFor(d, target, 'reissue', input);
    // 한도 확인·링크 준비·발송 예약은 여기서 끝나고, 보내기를 기다리지 않고 답한다 (deliver 는 던지지 않는다)
    if (plan) void deliver({ store: d.store, mailer, publicOrigin: d.publicOrigin }, 'confirm', email, plan, () => sameTarget(targetOf(d.store, email), target));
    return c.redirect('/apply/sent', 303);
  });

  r.post('/recover', limit, sameSite, knownIp, ipVars, async (c) => {
    const { mailer, verifyTurnstile } = d;
    if (!mailer || !verifyTurnstile || !recoverOpen(d)) return recoverClosed(c, 503);
    const form: FormBody = await c.req.parseBody({ all: true }).catch(() => ({}));
    const values = { email: typedEmail(form), purpose: (one(form.purpose) === 'stop' ? 'stop' : 'reissue') as RecoverPurpose };
    const reshow = (error: string) => page(c, recoverFormPage(siteKey, d.brokers, fitEmail(values), error), 400, { turnstile: true });
    const email = parseEmail(values.email);
    if (!email) return reshow('메일 주소를 확인하세요.');
    const problem = await humanAndDomain(verifyTurnstile, form, c.get('rawIp'), email);
    if (problem) return reshow(problem);

    // ── 마지막 await 뒤 ──
    if (!recoverOpen(d)) return recoverClosed(c, 503);
    if (!perIp.hit(`recover|${c.get('ipKey')}`, RECOVER_PER_IP)) return tooMany(c);

    const target = targetOf(d.store, email);
    const plan = planFor(d, target, values.purpose);
    // "기록 없음"이면 보내지 않는다. 보내기를 기다리지 않고 답하므로 응답 시간으로도 가입 여부를 알 수 없다
    if (plan) void deliver({ store: d.store, mailer, publicOrigin: d.publicOrigin }, 'recover', email, plan, () => sameTarget(targetOf(d.store, email), target));
    return c.redirect('/apply/sent', 303);
  });

  return r;
}
