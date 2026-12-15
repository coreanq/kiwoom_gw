/**
 * 링크 메일: 주소 상태별 메일 표, 본문 만들기, 보내고 링크 저장하기, 자동 거절 메일, 운영자 메일(승인·거절·동의·재발급).
 * - 새 링크는 메일이 실제로 나간 뒤에만 저장한다. 한도에 걸리거나 발송이 실패하면 아무것도 바뀌지 않아,
 *   이미 받은 메일의 링크가 그대로 산다.
 * - 메일 주소·링크·본문은 로그에 남기지 않는다.
 */

import { randomUUID } from 'node:crypto';
import type { Broker, Brokers } from './brokers/types.ts';
import { ADMIN_MAIL_RESERVE } from './config.ts';
import { SENDER_NAME, type MailKind, type MailMessage, type Mailer, type SendOutcome } from './mailer.ts';
import { esc } from './pages.ts';
import type { RecoverPurpose } from './public-pages.ts';
import {
  BROKER_SHORT_NAMES, type Application, type ApplicationInput, type BrokerId, type LinkKind, type LinkSubject, type Store, type User, type UserStatus,
} from './store.ts';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

/** 링크 메일을 보내는 데 필요한 것 */
export interface MailDeps {
  store: Store;
  mailer: Mailer;
  publicOrigin: string;
}

// ── 주소 상태와 메일 표 ───────────────────────────────

export type Target =
  | { state: 'none' }
  | { state: 'unconfirmed' | 'pending'; application: Application }
  | { state: UserStatus; user: User };

export function targetOf(store: Store, email: string): Target {
  const user = store.findUserByEmail(email);
  if (user) return { state: user.status, user };
  const application = store.findApplicationByEmail(email);
  if (application) return { state: application.state, application };
  return { state: 'none' };
}

/** 메일을 보내는 사이(await) 주소의 상태가 바뀌지 않았는지 */
export function sameTarget(a: Target, b: Target): boolean {
  if (a.state !== b.state) return false;
  if ('user' in a) return 'user' in b && a.user.id === b.user.id;
  if ('application' in a) return 'application' in b && a.application.id === b.application.id;
  return true;
}

export interface Plan {
  subject: string;
  lines: string[];
  link: { kind: LinkKind; subject: LinkSubject; ttlMs: number } | null;
  /** 메일이 나간 뒤, 링크를 저장하기 직전 (새·확인 전 신청을 저장) */
  save?: () => void;
  /** 보내는 이 이름: 받는 사람의 증권사 서버 이름. 없으면 메일 발송의 기본값 (SENDER_NAME) */
  sender?: string;
  /** 맨 끝 문단. 없으면 "신청하지 않았다면 이 메일을 무시하세요." */
  footer?: string;
}

/** 메일을 받는 사람(사용자·신청자)의 증권사 중 메일에 쓰는 것: 키 문장 */
type MailBroker = { keyEntry: Pick<Broker<any>['keyEntry'], 'texts'> };

/**
 * 메일 제목·본문·보내는 이에서 서버를 부르는 이름: 받는 사람의 증권사의 "{짧은 이름} 중계 서버" (키움은 예전 그대로 "키움 중계 서버").
 * 짧은 이름은 증권사 id 의 고정 이름 (그 증권사가 이 서버에 없어도, 증권사 목록을 받지 않은 호출에서도 같다)
 */
function serviceName(id: BrokerId): string {
  return `${BROKER_SHORT_NAMES[id]} 중계 서버`;
}

/**
 * 링크가 있는 메일: 제목(서버 이름 뒤), 본문(n = 서버 이름), 링크 종류와 유효 시간.
 * key: 받는 사람의 증권사가 주는 "키를 넣으라는 문장"을 본문의 at 번째 줄에 넣는다
 */
const LINK_MAILS = {
  confirm: {
    title: '신청 확인', kind: 'confirm', ttlMs: DAY_MS,
    lines: (n) => [`${n} 사용 신청을 확인하려면 아래 링크를 여세요. 확인한 뒤에 운영자가 신청을 검토합니다.`],
  },
  pending: {
    title: '신청 확인 중', kind: 'cancel', ttlMs: DAY_MS,
    lines: () => ['이미 접수되어 확인 중입니다. 운영자가 확인하면 메일로 알려 드립니다.', '신청을 취소하려면 아래 링크를 여세요.'],
  },
  invite: {
    title: '초대 링크', kind: 'invite', ttlMs: 7 * DAY_MS,
    lines: () => ['승인된 신청의 초대 링크를 다시 보냅니다. 이전에 받은 초대 링크는 더 쓸 수 없습니다.'], key: { kind: 'invite', at: 1 },
  },
  /** 운영자가 신청을 승인할 때 */
  approved: {
    title: '신청 승인', kind: 'invite', ttlMs: 7 * DAY_MS,
    lines: (n) => [`${n} 사용 신청이 승인되었습니다.`], key: { kind: 'invite', at: 1 },
  },
  /** 운영자가 동의를 요청할 때 (고지 변경 등) */
  consent: {
    title: '고지 확인 요청', kind: 'consent', ttlMs: 7 * DAY_MS,
    lines: () => ['책임 고지와 개인정보 안내를 확인하고 동의해 주세요.', '아래 링크에서 항목마다 확인하고 동의하면 됩니다. 지금 쓰는 통합 키는 바뀌지 않습니다.'],
  },
  reissue: {
    title: '통합 키 다시 받기', kind: 'reissue', ttlMs: DAY_MS,
    lines: () => ['링크를 쓰지 않으면 아무것도 바뀌지 않습니다.'], key: { kind: 'reissue', at: 0 },
  },
  stop: {
    title: '사용 중단 요청', kind: 'stop', ttlMs: DAY_MS,
    lines: () => ['아래 링크에서 확인하면 바로 사용이 멈춥니다. 삭제는 운영자가 처리합니다.'],
  },
  /** 운영자가 사용자의 증권사를 바꿨을 때: 새 증권사의 키 입력 링크 (제목·키 문장은 새 증권사의 것). switchedPlan 이 만든다 */
  switched: {
    title: '증권사 변경', kind: 'invite', ttlMs: 7 * DAY_MS,
    lines: () => [
      '운영자가 이 계정의 증권사를 바꿨습니다. 지금까지 쓰던 통합 키는 더 쓸 수 없습니다.',
      '새 통합 키가 나오면 AI 에이전트의 보안 저장소에 넣어 둔 통합 키를 지우고 새 통합 키를 넣으세요.',
    ],
    key: { kind: 'invite', at: 1 },
  },
} as const satisfies Record<string, {
  title: string; kind: LinkKind; ttlMs: number; lines: (n: string) => readonly string[]; key?: { kind: 'invite' | 'reissue'; at: number };
}>;

/**
 * owner: 받는 사람의 증권사 id (서버 이름·보내는 이). brokers: 이 서버의 증권사 (키 문장).
 * 그 증권사가 이 서버에 없으면 키 문장을 빼고 보낸다 (링크 화면은 그 사용자에게 403 으로 답한다)
 */
function linkPlan(which: keyof typeof LINK_MAILS, subject: LinkSubject, owner: BrokerId, brokers: Brokers, save?: () => void): Plan {
  const m = LINK_MAILS[which];
  const n = serviceName(owner);
  const broker: MailBroker | undefined = brokers[owner];
  const lines: string[] = [...m.lines(n)];
  if ('key' in m && broker) lines.splice(m.key.at, 0, broker.keyEntry.texts.mailKeyLine(m.key.kind));
  return { subject: `[${n}] ${m.title}`, lines, link: { kind: m.kind, subject, ttlMs: m.ttlMs }, save, sender: n };
}

/** 운영자가 사용자에게 보내는 링크 메일 (운영자 발송 예산) */
export function adminLinkPlan(which: 'approved' | 'consent' | 'reissue', user: Pick<User, 'id' | 'broker'>, brokers: Brokers): Plan {
  return linkPlan(which, { userId: user.id }, user.broker, brokers);
}

/**
 * 운영자가 증권사를 바꾼 뒤의 메일 (user 는 바뀐 사용자, 증권사는 이 서버에 있다): 바뀐 이유, 새 증권사의 키 문장과 링크.
 * notes: 첫 줄 바로 뒤에 넣을 알림 문장 (모의투자→실전투자, 옛 증권사에 남는 주문).
 * 맨 끝은 "신청하지 않았다면 무시" 대신, 예상하지 못한 변경이면 운영자에게 문의하라는 문단
 */
export function switchedPlan(user: Pick<User, 'id' | 'broker'>, brokers: Brokers, notes: readonly string[], contact: string | null | undefined): Plan {
  const plan = linkPlan('switched', { userId: user.id }, user.broker, brokers);
  plan.lines.splice(1, 0, ...notes);
  return { ...plan, footer: `이 변경을 예상하지 못했다면 ${contactLine(contact)}` };
}

/** 그 링크 종류의 유효 시간. 운영자 화면에 바로 보여 주는 링크도 메일과 같은 시간 */
export function linkTtlMs(which: 'invite'): number {
  return LINK_MAILS[which].ttlMs;
}

export function contactLine(contact: string | null | undefined): string {
  return contact ? `운영자에게 문의하세요 (${contact}).` : '운영자에게 문의하세요.';
}

/** 저장된 신청의 내용 (같은 내용으로 다시 저장할 때. 증권사도 그대로) */
function inputOf(a: Application): ApplicationInput {
  return { email: a.email, name: a.name, mode: a.mode, broker: a.broker, permissions: a.permissions, reason: a.reason, consent: a.consent };
}

/**
 * 주소 상태별 메일 (spec 의 표). input 이 있으면 /apply, 없으면 /recover.
 * /recover 는 "기록 없음"이면 보내지 않고 (null), 확인 전 신청의 내용은 바꾸지 않는다 (같은 내용으로 다시 저장).
 * 사용 중인 사용자만 purpose 를 본다 (중단 요청 링크). 나머지 상태는 표 그대로.
 * 메일의 서버 이름과 키 문장은 받는 사람의 증권사 것: 새로 신청하는 내용(input), 아니면 저장된 신청·사용자의 증권사.
 */
export function planFor(
  d: { store: Store; brokers: Brokers; operatorContact?: string | null }, target: Target, purpose: RecoverPurpose, input?: ApplicationInput,
): Plan | null {
  switch (target.state) {
    case 'none': {
      if (!input) return null;
      const id = randomUUID();
      return linkPlan('confirm', { applicationId: id }, input.broker ?? 'kiwoom', d.brokers, () => d.store.upsertApplication(input, id));
    }
    case 'unconfirmed': {
      // 같은 증권사면 같은 id 를 쓴다: 새 id 면 받은편지함에 있는 이전 링크가 신청과 함께 지워진다.
      // 다른 증권사로 다시 신청하면 새 신청(새 id): 이전 증권사로 받은 확인 링크는 이전 신청과 함께 지워진다.
      // /recover 는 같은 내용으로 다시 저장한다: 24시간 정리 시계가 다시 시작해, 메일의 "24시간" 동안 신청이 남는다
      const content = input ?? inputOf(target.application);
      const owner = content.broker ?? 'kiwoom';
      const id = owner === target.application.broker ? target.application.id : randomUUID();
      return linkPlan('confirm', { applicationId: id }, owner, d.brokers, () => d.store.upsertApplication(content, id));
    }
    case 'pending':
      return linkPlan('pending', { applicationId: target.application.id }, target.application.broker, d.brokers);
    case 'approved':
      return linkPlan('invite', { userId: target.user.id }, target.user.broker, d.brokers);
    case 'active':
      return linkPlan(purpose === 'stop' ? 'stop' : 'reissue', { userId: target.user.id }, target.user.broker, d.brokers);
    case 'suspended': {
      const n = serviceName(target.user.broker);
      return { subject: `[${n}] 계정 안내`, lines: [`사용이 정지된 계정입니다. ${contactLine(d.operatorContact)}`], link: null, sender: n };
    }
  }
}

/** 운영자가 신청을 거절할 때 (링크 없음). 서버 이름은 그 신청의 증권사 것 */
export function rejectionPlan(contact: string | null | undefined, application: Pick<Application, 'broker'>): Plan {
  const n = serviceName(application.broker);
  return {
    subject: `[${n}] 신청 결과`,
    lines: [`${n} 사용 신청이 거절되었고, 신청 내용은 지웠습니다.`, `궁금한 점은 ${contactLine(contact)}`],
    link: null,
    sender: n,
  };
}

/** 유효 시간 문구: "7일", "24시간" */
export function validity(ttlMs: number): string {
  return ttlMs > DAY_MS && ttlMs % DAY_MS === 0 ? `${ttlMs / DAY_MS}일` : `${Math.round(ttlMs / HOUR_MS)}시간`;
}

/** 본문: 안내, 링크 하나와 유효 시간, "신청하지 않았다면 무시". 신청자가 쓴 글(이름·사유)은 넣지 않는다 */
function compose(to: string, plan: Plan, url: string | null): MailMessage {
  const paragraphs: { text: string; link?: boolean }[] = plan.lines.map((text) => ({ text }));
  if (url && plan.link) {
    paragraphs.push({ text: url, link: true });
    paragraphs.push({ text: `이 링크는 ${validity(plan.link.ttlMs)} 동안 한 번 쓸 수 있습니다. 다른 사람이나 AI 에이전트에게 주지 말고 직접 여세요.` });
  }
  paragraphs.push({ text: plan.footer ?? '신청하지 않았다면 이 메일을 무시하세요.' });
  // 보내는 이 이름은 기본값과 다를 때만 싣는다 (키움 메일은 예전 메시지 그대로)
  const sender = plan.sender !== undefined && plan.sender !== SENDER_NAME ? { senderName: plan.sender } : {};
  return {
    to,
    subject: plan.subject,
    text: paragraphs.map((p) => p.text).join('\n\n'),
    html: paragraphs.map((p) => (p.link ? `<p><a href="${esc(p.text)}">${esc(p.text)}</a></p>` : `<p>${esc(p.text)}</p>`)).join('\n'),
    ...sender,
  };
}

/** 발송 결과. unsaved: 메일은 나갔지만 그 사이 상태가 바뀌었거나 저장에 실패해 링크를 저장하지 않음 (메일의 링크는 쓸 수 없다) */
export type DeliverOutcome = SendOutcome | 'unsaved';

/**
 * 한 통 보낸다: 한도 확인 → 링크 준비 → 발송 → 'sent' 이고 그 사이 상태가 그대로일 때만 저장(save → commit).
 * 한도 확인·링크 준비·발송 예약은 첫 await 전에 끝난다 (부르는 쪽이 기다리지 않아도 같은 주소의 다음 요청이 예약을 본다).
 * 한도에 걸리거나 발송이 실패하면 아무것도 바꾸지 않는다. 던지지 않는다 (등록된 주소만 500 을 받으면 가입 여부가 드러난다).
 * keep: 그 종류의 오늘 남은 양이 이만큼 이하이면 보내지 않는다 (거절 알림은 ADMIN_MAIL_RESERVE).
 * 결과는 관리 화면이 운영자에게 알리는 데 쓴다 (공개 신청은 쓰지 않는다).
 */
export async function deliver(
  d: MailDeps, kind: MailKind, to: string, plan: Plan, unchanged: () => boolean, keep = 0,
): Promise<DeliverOutcome> {
  let outcome: SendOutcome = 'failed';
  try {
    const verdict = d.mailer.allow(kind, to, keep);
    if (verdict !== 'ok') return verdict;
    const link = plan.link ? d.store.prepareLink(plan.link.kind, plan.link.subject, plan.link.ttlMs) : null;
    outcome = await d.mailer.send(kind, compose(to, plan, link ? `${d.publicOrigin}/l/${link.raw}` : null), keep);
    if (outcome !== 'sent' || !link) return outcome;
    // 마지막 await 뒤: 다시 보고 이 블록에서 쓴다
    if (!unchanged()) return 'unsaved';
    plan.save?.();
    link.commit();
    return 'sent';
  } catch (err) {
    console.error(`[apply] 메일 또는 링크 저장 실패: ${err instanceof Error ? err.name : typeof err}`);
    return outcome === 'sent' ? 'unsaved' : 'failed';
  }
}

// ── 자동 거절 메일 (운영자 발송 예산) ────────────────

/**
 * 오래된 신청을 지우고, 30일 동안 처리되지 않아 자동 거절된 신청자에게 알린다 (시작할 때와 매시간). 운영자 발송 예비분은 쓰지 않는다.
 * 제목과 보내는 이의 서버 이름은 그 신청의 증권사 것 (증권사 id 의 고정 이름이라 증권사 목록은 필요 없다)
 */
export async function purgeAndNotify(d: { store: Store; mailer?: Mailer; publicOrigin: string; operatorContact?: string | null }): Promise<void> {
  const rejected = d.store.purgeExpired();
  const mailer = d.mailer;
  if (!mailer) return;
  for (const a of rejected) {
    const n = serviceName(a.broker);
    const plan: Plan = {
      subject: `[${n}] 신청 결과`,
      lines: [
        '신청이 30일 동안 처리되지 않아 자동으로 거절되었고, 신청 내용은 지웠습니다.',
        `다시 신청하려면 ${d.publicOrigin}/apply 에서 신청하세요. 궁금한 점은 ${contactLine(d.operatorContact)}`,
      ],
      link: null,
      sender: n,
    };
    await deliver({ store: d.store, mailer, publicOrigin: d.publicOrigin }, 'admin', a.email, plan, () => true, ADMIN_MAIL_RESERVE);
  }
}
