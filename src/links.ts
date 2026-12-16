/**
 * 메일로 보낸 일회용 링크를 여는 화면: /l/:token. 예전에 보낸 초대 링크(/invite/:token)도 같은 처리.
 * - GET 은 화면만 보여 준다. 바뀌는 일은 모두 POST (메신저·메일 미리보기 봇이 GET 으로 링크를 연다).
 * - 한 링크는 한 번만 쓰인다 (useLink). 거절하면 링크는 쓰지 않은 채 남는다.
 * - 정지된 사용자의 링크는 아무것도 하지 않는다. 사용자의 증권사가 이 서버에 없으면 키·동의 링크는 403.
 * - 키 칸, 고지, 문구는 사용자의 증권사 것(broker.keyEntry, broker.notice, broker.messages).
 * - 키 입력: 묶인 사용자가 묶인 키와 다른 키를 넣으면 그 이유로 먼저 거절한다. 그 밖에는 증권사 토큰 발급으로 키를 증명한 뒤에만
 *   다른 사용자에게 묶인 키인지 본다 (증명 없이 등록 여부를 알려 주지 않게). 거절하면 링크는 쓰지 않은 채 남는다. 묶기는 /api 첫 사용 때.
 * - 증권사가 고를 계좌를 주고(keyEntry.accounts) 계좌가 여럿이면, 키를 증명한 뒤 계좌 고르기 화면을 보인다 (링크는 쓰지 않는다).
 *   그 화면의 POST 는 키를 처음부터 다시 증명하고 계좌 목록을 다시 읽어, 고른 계좌가 그 목록에 있을 때만 링크를 쓴다.
 *   두 단계 사이에 서버는 아무것도 두지 않는다 (키는 화면의 숨은 칸으로만 오간다).
 * - 마지막 await(본문 읽기, 키 확인, 계좌 목록) 뒤에 링크·사용자를 다시 보고, 같은 동기 블록에서 쓴다 (단일 프로세스 전제).
 * - 링크 토큰·통합 키·증권사 키는 로그와 저장 파일에 남기지 않고, 거절 화면에 키를 다시 보여 주지 않는다.
 */

import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { pendingFull, postGuards, type PageFn } from './apply.ts';
import { AuthError, BROKER_UNAVAILABLE_MESSAGE, modeUnavailableMessage } from './auth.ts';
import { BrokerError, type Broker, type Brokers, type Notice } from './brokers/types.ts';
import { consentMatches } from './consent.ts';
import { contactLine } from './link-mail.ts';
import { brokerMark, inviteRevealPage } from './pages.ts';
import {
  accountPickPage, confirmedPage, consentPage, keyEntryPage, linkActionPage, publicMessagePage, type ConsentValues, type KeyLinkKind,
} from './public-pages.ts';
import type { Application, Consent, LinkKind, Store, User } from './store.ts';

export interface LinkDeps {
  store: Store;
  brokers: Brokers;
  publicOrigin: string;
  /** 사용자가 증권사에 등록할 서버 IP */
  serverIp: string;
  now: () => number;
  operatorContact?: string | null;
}

type Found = { kind: LinkKind; user?: User; application?: Application };
type FormBody = Record<string, unknown>;

const GONE = '만료됐거나 이미 사용된 링크입니다. 신청한 메일 주소로 링크 다시 받기(/recover)에서 새 링크를 받거나, 운영자에게 문의하세요.';
const PENDING_FULL = '확인을 기다리는 신청이 많아 지금은 접수할 수 없습니다. 나중에 이 링크를 다시 열어 주세요. 링크는 메일을 받은 때부터 24시간 동안 쓸 수 있습니다.';
const ACCOUNT_NOT_LISTED = '고른 계좌를 이 키로 쓸 수 없습니다. 계좌를 다시 고르세요.';
/** 고를 계좌가 하나 이하로 줄어 키 화면으로 돌아갈 때 (그 화면에는 고를 것이 없다) */
const ACCOUNT_LIST_CHANGED = '계좌 목록이 바뀌어 고른 계좌를 쓸 수 없습니다. 키를 다시 넣으세요.';
/** 키·동의 링크를 처리하는 사이 운영자가 그 사용자의 증권사를 바꿨을 때 (아무것도 쓰지 않는다) */
const BROKER_CHANGED = '그 사이 이 계정의 증권사가 바뀌어 이 링크는 쓸 수 없으니, 새로 받은 메일의 링크를 열거나 운영자에게 문의하세요.';

const checked = (form: FormBody, name: string) => typeof form[name] === 'string' && form[name] !== '';

/** notice: 사용자의 증권사 고지 */
function readConsent(form: FormBody, notice: Notice): ConsentValues {
  return {
    notices: notice.items.filter((n) => checked(form, `notice_${n.id}`)).map((n) => n.id),
    privacy: checked(form, 'privacy'),
    age: checked(form, 'age'),
  };
}

function consentError(v: ConsentValues, notice: Notice): string | null {
  if (v.notices.length !== notice.items.length) return '책임 고지의 모든 항목을 확인해야 합니다.';
  if (!v.privacy) return '개인정보 수집·이용에 동의해야 합니다.';
  if (!v.age) return '만 19세 이상만 쓸 수 있습니다.';
  return null;
}

function isKeyKind(kind: LinkKind): kind is KeyLinkKind {
  return kind === 'invite' || kind === 'reissue';
}

/** 사용자 상태 때문에 이 링크가 아무것도 하지 않을 때 보여 줄 문구. 신청 링크는 상태가 없다 */
function blocked(found: Found, contact: string | null | undefined): string | null {
  return found.user?.status === 'suspended' ? `사용이 정지된 계정입니다. ${contactLine(contact)}` : null;
}

export function linkRoutes(d: LinkDeps, page: PageFn): Hono {
  const r = new Hono();
  // 링크 POST 는 IP 를 세지 않는다 (32바이트 무작위 토큰). cf-connecting-ip 가 있는지만 본다
  const { limit, sameSite, knownIp } = postGuards(page, d.publicOrigin);

  const message = (c: Context, status: ContentfulStatusCode, title: string, text: string) => page(c, publicMessagePage(title, text), status);
  const gone = (c: Context, status: 404 | 410) => message(c, status, '링크', GONE);
  /** 이 증권사 고지의 지금 판에 지금 한 동의 (어느 증권사 고지인지 함께 적는다) */
  const consentNow = (broker: Broker<any>): Consent => ({ version: broker.notice.version, at: new Date(d.now()).toISOString(), broker: broker.id });

  /** 이 조각들을 이 증권사의 parseCreds 가 받는가 (모양 오류 AuthError 만 거짓, 그 밖의 오류는 던진다) */
  const parses = (broker: Broker<any>, parts: string[]): boolean => {
    try {
      broker.parseCreds(parts);
      return true;
    } catch (err) {
      if (err instanceof AuthError) return false;
      throw err;
    }
  };

  const show = (c: Context) => {
    const found = d.store.peekLink(c.req.param('token') ?? '');
    if (!found) return gone(c, 404);
    const stop = blocked(found, d.operatorContact);
    if (stop) return message(c, 403, '링크', stop);
    const { kind, user, application } = found;
    if (kind === 'confirm') {
      // 신청한 증권사가 이 서버에 없으면 POST 와 같은 답 (확인 뒤 화면이 그 증권사의 키 받는 단계를 보여 준다)
      if (application && !d.brokers[application.broker]) return message(c, 403, '링크', BROKER_UNAVAILABLE_MESSAGE);
      return page(c, linkActionPage('신청 확인', '아래 버튼을 누르면 사용 신청이 접수되고, 운영자가 검토합니다.', '신청 확인'));
    }
    if (kind === 'cancel') return page(c, linkActionPage('신청 취소', '아래 버튼을 누르면 사용 신청을 취소하고 신청 내용을 지웁니다.', '신청 취소'));
    if (!user) return gone(c, 404);
    if (kind === 'stop') {
      return page(c, linkActionPage('사용 중단', '아래 버튼을 누르면 바로 사용이 멈추고, 지금 쓰는 통합 키로는 더 요청할 수 없습니다. 삭제는 운영자가 처리합니다.', '사용 멈추기'));
    }
    const broker = d.brokers[user.broker];
    if (!broker) return message(c, 403, '링크', BROKER_UNAVAILABLE_MESSAGE);
    if (kind === 'consent') return page(c, consentPage(user, broker, brokerMark(broker, d.brokers)));
    if (!broker.modes.includes(user.mode)) return message(c, 403, '링크', modeUnavailableMessage(broker, user.mode));
    return page(c, keyEntryPage(kind, user, broker, d.serverIp, brokerMark(broker, d.brokers)));
  };

  const act = async (c: Context) => {
    const raw = c.req.param('token') ?? '';
    const found = d.store.peekLink(raw);
    // 기록이 없는 토큰(없었거나 주체와 함께 지워짐)은 GET처럼 404, 쓰였거나 만료된 링크는 410
    if (!found) return gone(c, d.store.hasLink(raw) ? 410 : 404);
    const stop = blocked(found, d.operatorContact);
    if (stop) return message(c, 403, '링크', stop);
    const { kind, application, user } = found;

    // 신청 확인·취소, 사용 중단: await 없이 이 블록에서 확인하고 쓴다
    if (application && kind === 'confirm') {
      const applied = d.brokers[application.broker];
      if (!applied) return message(c, 403, '링크', BROKER_UNAVAILABLE_MESSAGE);
      if (pendingFull(d.store)) return message(c, 503, '신청 확인', PENDING_FULL);
      if (!d.store.useLink(raw, kind)) return gone(c, 410);
      d.store.confirmApplication(application.id);
      return page(c, confirmedPage(applied.keyEntry.texts, application.mode, d.serverIp, brokerMark(applied, d.brokers)));
    }
    if (application && kind === 'cancel') {
      if (!d.store.useLink(raw, kind)) return gone(c, 410);
      d.store.deleteApplication(application.id);
      return message(c, 200, '신청 취소', '신청을 취소했습니다. 신청 내용은 지웠습니다.');
    }
    if (!user) return gone(c, 410);
    if (kind === 'stop') {
      if (!d.store.useLink(raw, kind)) return gone(c, 410);
      d.store.updateUser(user.id, { status: 'suspended' });
      d.brokers[user.broker]?.dropUser(user.id);
      return message(c, 200, '사용 중단', '사용을 멈췄습니다. 삭제는 운영자가 처리합니다.');
    }

    // 화면을 연 때의 사용자와 증권사. 기다릴 때마다 그 사이 운영자가 증권사를 바꿨는지 먼저 본다 (바꾸면 이 링크는 지워진다):
    // 바뀌었으면 아무것도 쓰지 않고, 옛 증권사가 그 사이 기억한 것을 지우고, 그 이유를 알린다
    const startUserId = user.id;
    const startBroker = user.broker;
    const switched = (): boolean => {
      const cur = d.store.getUser(startUserId);
      if (!cur || cur.broker === startBroker) return false;
      d.brokers[startBroker]?.dropUser(startUserId);
      return true;
    };
    const brokerChanged = (c: Context) => message(c, 410, '링크', BROKER_CHANGED);

    const form: FormBody = await c.req.parseBody().catch(() => ({}));
    if (switched()) return brokerChanged(c);
    // 본문을 읽은(await) 뒤: 링크와 사용자를 다시 본다
    let now = d.store.peekLink(raw);
    if (!now?.user) return gone(c, 410);
    const still = blocked(now, d.operatorContact);
    if (still) return message(c, 403, '링크', still);
    // 고지와 키 칸은 사용자의 증권사 것: 이 서버에 없는 증권사면 키도 동의도 받지 않는다
    const broker = d.brokers[now.user.broker];
    if (!broker) return message(c, 403, '링크', BROKER_UNAVAILABLE_MESSAGE);
    const consent = readConsent(form, broker.notice);
    const mark = brokerMark(broker, d.brokers);

    if (kind === 'consent') {
      const missing = consentError(consent, broker.notice);
      if (missing) return page(c, consentPage(now.user, broker, mark, consent, missing), 400);
      if (!d.store.useLink(raw, kind)) return gone(c, 410);
      d.store.updateUser(now.user.id, { consent: consentNow(broker) });
      return message(c, 200, '동의 기록', '동의를 기록했습니다. 지금 쓰는 통합 키를 그대로 쓰면 됩니다.');
    }
    if (!isKeyKind(kind)) return gone(c, 410);
    // 쓸 수 없는 계정은 키를 읽기 전에 막는다
    if (!broker.modes.includes(now.user.mode)) return message(c, 403, '링크', modeUnavailableMessage(broker, now.user.mode));

    // 키 입력: 동의 → 키 형식 → 묶인 키와 다른 키 → 증권사 토큰 발급으로 증명 → (계좌 목록) → 다른 사용자에게 묶인 키 → (계좌 고르기)
    // 동의는 그 증권사 고지의 지금 판 동의가 없을 때만 받는다 (신청 때 동의했으면 승인 때 옮겨져 있다)
    const askConsent = !consentMatches(now.user.consent, broker);
    const reshow = (u: User, error: string, status: 400 | 503 = 400) => page(c, keyEntryPage(kind, u, broker, d.serverIp, mark, consent, error), status);
    const missing = askConsent ? consentError(consent, broker.notice) : null;
    if (missing) return reshow(now.user, missing);
    const keys = broker.keyEntry.read(form);
    if ('error' in keys) return reshow(now.user, keys.error);
    const creds = broker.parseCreds(keys.parts);
    const fingerprint = broker.fingerprint(creds);
    // 묶인 사용자는 묶인 키로만: 다른 키면 그 이유로 먼저 (다른 사용자에게 등록됐는지는 알리지 않는다)
    const pinned = now.user.keyPin;
    if (pinned !== null && pinned !== fingerprint) return reshow(now.user, broker.messages.notPinnedKey);

    // 증권사가 이 키로 토큰을 내줘야 한다: 링크만 가진 사람이 키 한쪽만 알고 남의 통합 키를 끊거나, 남의 키가 등록됐는지 알아내지 못하게.
    // 여기서는 묶지 않는다 (묶기는 /api 첫 사용 때)
    const proving = now.user;
    // 증권사가 키 자체를 거절했을 때(broker.isKeyProblem)만 키 문제로 안내한다. 그 밖의 증권사 오류(장애·요청 한도·시간 초과)는
    // "답하지 않음"(503)이고 키 묶음 해제로 보내지 않는다. 증권사 오류가 아니면 onError 로
    const refusedPage = (err: unknown) => {
      if (!(err instanceof BrokerError)) throw err;
      if (!broker.isKeyProblem(err)) return reshow(proving, broker.messages.down, 503);
      return reshow(proving, pinned !== null ? broker.messages.notPinnedKey : broker.messages.keyRefused);
    };
    try {
      await broker.prove(proving, creds);
    } catch (err) {
      if (switched()) return brokerChanged(c);
      return refusedPage(err);
    }
    if (switched()) return brokerChanged(c);
    let accounts: { id: string; label: string }[] = [];
    if (broker.keyEntry.accounts) {
      let listed: { id: string; label: string }[] | { error: string };
      try {
        listed = await broker.keyEntry.accounts(proving, creds);
      } catch (err) {
        if (switched()) return brokerChanged(c);
        return refusedPage(err);
      }
      if (switched()) return brokerChanged(c);
      // 계좌는 있지만 하나도 고를 수 없다: 증권사의 문구로 거절 (링크는 쓰지 않는다)
      if ('error' in listed) return reshow(proving, listed.error);
      accounts = listed;
    }
    // 마지막 await 뒤: 그 사이 링크가 쓰였거나 사용자가 정지됐거나 키 묶음이 바뀌었으면 쓰인 링크처럼 답하고 아무것도 하지 않는다
    now = d.store.peekLink(raw);
    if (!now?.user || blocked(now, d.operatorContact) || now.user.keyPin !== pinned) {
      broker.dropUser(startUserId); // 증명하며 받은 토큰을 남기지 않는다 (정지·삭제 때의 dropUser 는 이미 지나갔다)
      return gone(c, 410);
    }
    // 동의를 묻지 않았는데 그 사이 지금 판의 동의가 없어졌어도 같다 (체크 박스 없이 동의를 기록하지 않는다)
    if (!askConsent && !consentMatches(now.user.consent, broker)) return gone(c, 410);
    // 증명한 뒤에야 다른 사용자를 본다. 누구인지는 말하지 않는다
    const u = now.user;
    if (d.store.keyHeldByOther(fingerprint, u.id, u.broker)) return reshow(u, broker.messages.keyTaken);

    // 계좌 고르기: 고른 계좌는 방금 읽은 목록에 있어야 한다. 아직 안 골랐고 계좌가 여럿이면 고르는 화면 (링크는 쓰지 않는다)
    let parts = keys.parts;
    if (broker.keyEntry.accounts && broker.keyEntry.withAccount) {
      const picked = typeof form.account === 'string' ? form.account : '';
      const pick = (error?: string) => {
        const hidden: [string, string][] = broker.keyEntry.fields.map((f) => [f.name, String(form[f.name] ?? '')]);
        if (askConsent) {
          for (const id of consent.notices) hidden.push([`notice_${id}`, 'on']);
          hidden.push(['privacy', 'on'], ['age', 'on']);
        }
        return page(c, accountPickPage(kind, u, hidden, accounts, mark, error), error ? 400 : 200);
      };
      if (picked !== '') {
        // 고른 계좌를 더한 조각도 parseCreds 가 받아야 한다: 아니면 아무것도 쓰지 않고 계좌 거절
        const final = accounts.some((a) => a.id === picked) ? broker.keyEntry.withAccount(parts, picked) : null;
        if (final === null || !parses(broker, final)) return accounts.length > 1 ? pick(ACCOUNT_NOT_LISTED) : reshow(u, ACCOUNT_LIST_CHANGED);
        parts = final;
      } else if (accounts.length > 1) {
        return pick();
      }
    }

    // 여기부터 await 없이 쓴다: 링크 사용·새 토큰·동의를 저장 한 번에 (실패하면 아무것도 바뀌지 않는다)
    const token = d.store.redeemLink(raw, kind, askConsent ? consentNow(broker) : (u.consent as Consent));
    if (token === null) return gone(c, 410);
    broker.dropUser(u.id);
    const combined = `${token}.${parts.join('.')}`;
    return page(c, inviteRevealPage(u, broker, combined, d.publicOrigin, d.serverIp, mark, parts.length > keys.parts.length), 200, { copyScript: true });
  };

  for (const path of ['/l/:token', '/invite/:token']) {
    r.get(path, show);
    r.post(path, limit, sameSite, knownIp, act);
  }
  return r;
}
