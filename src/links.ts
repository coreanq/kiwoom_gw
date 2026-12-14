/**
 * 메일로 보낸 일회용 링크를 여는 화면: /l/:token. 예전에 보낸 초대 링크(/invite/:token)도 같은 처리.
 * - GET 은 화면만 보여 준다. 바뀌는 일은 모두 POST (메신저·메일 미리보기 봇이 GET 으로 링크를 연다).
 * - 한 링크는 한 번만 쓰인다 (useLink). 거절하면 링크는 쓰지 않은 채 남는다.
 * - 정지된 사용자의 링크는 아무것도 하지 않는다.
 * - 키 입력: 묶인 사용자가 묶인 키와 다른 키를 넣으면 그 이유로 먼저 거절한다. 그 밖에는 키움 토큰 발급으로 키를 증명한 뒤에만
 *   다른 사용자에게 묶인 키인지 본다 (증명 없이 등록 여부를 알려 주지 않게). 거절하면 링크는 쓰지 않은 채 남는다. 묶기는 /api 첫 사용 때.
 * - 마지막 await(본문 읽기, 키움 토큰 발급으로 키 확인) 뒤에 링크·사용자를 다시 보고, 같은 동기 블록에서 쓴다 (단일 프로세스 전제).
 * - 링크 토큰·통합 키·키움 키는 로그와 저장 파일에 남기지 않고, 거절 화면에 키를 다시 보여 주지 않는다.
 */

import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { pendingFull, postGuards, type PageFn } from './apply.ts';
import { BROKER_UNAVAILABLE_MESSAGE, KEY_TAKEN_MESSAGE, modeUnavailableMessage } from './auth.ts';
import { BrokerError, type Brokers } from './brokers/types.ts';
import { contactLine } from './link-mail.ts';
import { consentIsCurrent, NOTICE_ITEMS, NOTICE_VERSION } from './notice.ts';
import { inviteRevealPage } from './pages.ts';
import {
  confirmedPage, consentPage, keyEntryPage, linkActionPage, publicMessagePage, type ConsentValues, type KeyLinkKind,
} from './public-pages.ts';
import type { Application, Consent, LinkKind, Store, User } from './store.ts';

export interface LinkDeps {
  store: Store;
  brokers: Brokers;
  publicOrigin: string;
  /** 사용자가 키움에 등록할 서버 IP */
  serverIp: string;
  now: () => number;
  operatorContact?: string | null;
}

type Found = { kind: LinkKind; user?: User; application?: Application };
type FormBody = Record<string, unknown>;

const GONE = '만료됐거나 이미 사용된 링크입니다. 신청한 메일 주소로 링크 다시 받기(/recover)에서 새 링크를 받거나, 운영자에게 문의하세요.';
const NOT_THE_PINNED_KEY =
  '이 계정에 등록된 키움 키로 확인하지 못했습니다. 앱 키와 시크릿 키 칸을 서로 바꿔 넣지 않았는지 확인하세요. 키를 바꿨다면 운영자에게 키 묶음 해제를 요청하세요.';
const KEY_REFUSED = '키움에서 이 키를 확인하지 못했습니다. 앱 키와 시크릿 키 칸을 서로 바꿔 넣지 않았는지, 두 값을 빠짐없이 그대로 넣었는지, 키움 앱의 허용 IP 에 이 서버 IP 를 넣었는지 확인하세요.';
const KIWOOM_DOWN = '키움이 지금 답하지 않습니다. 잠시 뒤 다시 시도하세요.';
const PENDING_FULL = '확인을 기다리는 신청이 많아 지금은 접수할 수 없습니다. 나중에 이 링크를 다시 열어 주세요. 링크는 메일을 받은 때부터 24시간 동안 쓸 수 있습니다.';

/** 링크 화면에서 받은 키움 키 두 개를 검사한다. 키움 토큰 발급으로 확인하고 통합 키(토큰.앱키.시크릿)를 만드는 데만 쓰며 저장하지 않는다 */
function parseKiwoomKeys(form: FormBody): { appKey: string; secretKey: string } | { error: string } {
  const appKey = String(form.appKey ?? '').trim();
  const secretKey = String(form.secretKey ?? '').trim();
  if (!appKey || !secretKey) return { error: '키움 앱 키와 시크릿 키를 모두 넣으세요.' };
  // 통합 키는 점(.)으로 나누므로 키 안에 점이나 공백이 있으면 안 된다
  if (![appKey, secretKey].every((k) => /^[!-~]{1,200}$/.test(k) && !k.includes('.'))) {
    return { error: '키에 공백이나 점(.)이 들어 있습니다. 키움 포털에서 복사한 값을 그대로 넣었는지 확인하세요.' };
  }
  return { appKey, secretKey };
}

const checked = (form: FormBody, name: string) => typeof form[name] === 'string' && form[name] !== '';

function readConsent(form: FormBody): ConsentValues {
  return {
    notices: NOTICE_ITEMS.filter((n) => checked(form, `notice_${n.id}`)).map((n) => n.id),
    privacy: checked(form, 'privacy'),
    age: checked(form, 'age'),
  };
}

function consentError(v: ConsentValues): string | null {
  if (v.notices.length !== NOTICE_ITEMS.length) return '책임 고지의 모든 항목을 확인해야 합니다.';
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
  const consentNow = (): Consent => ({ version: NOTICE_VERSION, at: new Date(d.now()).toISOString() });

  const show = (c: Context) => {
    const found = d.store.peekLink(c.req.param('token') ?? '');
    if (!found) return gone(c, 404);
    const stop = blocked(found, d.operatorContact);
    if (stop) return message(c, 403, '링크', stop);
    const { kind, user } = found;
    if (kind === 'confirm') return page(c, linkActionPage('신청 확인', '아래 버튼을 누르면 사용 신청이 접수되고, 운영자가 검토합니다.', '신청 확인'));
    if (kind === 'cancel') return page(c, linkActionPage('신청 취소', '아래 버튼을 누르면 사용 신청을 취소하고 신청 내용을 지웁니다.', '신청 취소'));
    if (!user) return gone(c, 404);
    if (kind === 'stop') {
      return page(c, linkActionPage('사용 중단', '아래 버튼을 누르면 바로 사용이 멈추고, 지금 쓰는 통합 키로는 더 요청할 수 없습니다. 삭제는 운영자가 처리합니다.', '사용 멈추기'));
    }
    if (kind === 'consent') return page(c, consentPage(user));
    return page(c, keyEntryPage(kind, user, d.serverIp));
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
      if (pendingFull(d.store)) return message(c, 503, '신청 확인', PENDING_FULL);
      if (!d.store.useLink(raw, kind)) return gone(c, 410);
      d.store.confirmApplication(application.id);
      return page(c, confirmedPage(application.mode, d.serverIp));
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

    const form: FormBody = await c.req.parseBody().catch(() => ({}));
    const consent = readConsent(form);
    // 본문을 읽은(await) 뒤: 링크와 사용자를 다시 본다
    let now = d.store.peekLink(raw);
    if (!now?.user) return gone(c, 410);
    const still = blocked(now, d.operatorContact);
    if (still) return message(c, 403, '링크', still);

    if (kind === 'consent') {
      const missing = consentError(consent);
      if (missing) return page(c, consentPage(now.user, consent, missing), 400);
      if (!d.store.useLink(raw, kind)) return gone(c, 410);
      d.store.updateUser(now.user.id, { consent: consentNow() });
      return message(c, 200, '동의 기록', '동의를 기록했습니다. 지금 쓰는 통합 키를 그대로 쓰면 됩니다.');
    }
    if (!isKeyKind(kind)) return gone(c, 410);

    // 키 입력: 동의 → 키 형식 → 묶인 키와 다른 키 → 키움 토큰 발급으로 증명 → 다른 사용자에게 묶인 키
    // 동의는 지금 판의 동의가 없을 때만 받는다 (신청 때 동의했으면 승인 때 옮겨져 있다)
    const askConsent = !consentIsCurrent(now.user.consent);
    const reshow = (u: User, error: string, status: 400 | 503 = 400) => page(c, keyEntryPage(kind, u, d.serverIp, consent, error), status);
    const missing = askConsent ? consentError(consent) : null;
    if (missing) return reshow(now.user, missing);
    // 쓸 수 없는 계정은 키를 읽기 전에 막는다
    const broker = d.brokers[now.user.broker];
    if (!broker) return message(c, 403, '링크', BROKER_UNAVAILABLE_MESSAGE);
    if (!broker.modes.includes(now.user.mode)) return message(c, 403, '링크', modeUnavailableMessage(broker, now.user.mode));
    const keys = parseKiwoomKeys(form);
    if ('error' in keys) return reshow(now.user, keys.error);
    const creds = broker.parseCreds([keys.appKey, keys.secretKey]);
    const fingerprint = broker.fingerprint(creds);
    // 묶인 사용자는 묶인 키로만: 다른 키면 그 이유로 먼저 (다른 사용자에게 등록됐는지는 알리지 않는다)
    const pinned = now.user.keyPin;
    if (pinned !== null && pinned !== fingerprint) return reshow(now.user, NOT_THE_PINNED_KEY);

    // 키움이 이 키로 토큰을 내줘야 한다: 링크만 가진 사람이 앱 키만 알고 남의 통합 키를 끊거나, 남의 키가 등록됐는지 알아내지 못하게.
    // 여기서는 묶지 않는다 (묶기는 /api 첫 사용 때)
    const proving = now.user;
    try {
      await broker.prove(proving, creds);
    } catch (err) {
      // 키움이 답하고 거절했을 때만 키 문제로 안내한다. 답이 없으면(장애·시간 초과) 키 묶음 해제로 보내지 않는다. 그 밖의 오류는 onError 로
      if (!(err instanceof BrokerError)) throw err;
      if (!err.answered) return reshow(proving, KIWOOM_DOWN, 503);
      return reshow(proving, pinned !== null ? NOT_THE_PINNED_KEY : KEY_REFUSED);
    }
    // 마지막 await 뒤: 그 사이 링크가 쓰였거나 사용자가 정지됐거나 키 묶음이 바뀌었으면 쓰인 링크처럼 답하고 아무것도 하지 않는다
    now = d.store.peekLink(raw);
    if (!now?.user || blocked(now, d.operatorContact) || now.user.keyPin !== pinned) return gone(c, 410);
    // 동의를 묻지 않았는데 그 사이 지금 판의 동의가 없어졌어도 같다 (체크 박스 없이 동의를 기록하지 않는다)
    if (!askConsent && !consentIsCurrent(now.user.consent)) return gone(c, 410);
    // 증명한 뒤에야 다른 사용자를 본다. 누구인지는 말하지 않는다
    if (d.store.keyHeldByOther(fingerprint, now.user.id, now.user.broker)) return reshow(now.user, KEY_TAKEN_MESSAGE);

    // 여기부터 await 없이 쓴다: 링크 사용·새 토큰·동의를 저장 한 번에 (실패하면 아무것도 바뀌지 않는다)
    const u = now.user;
    const token = d.store.redeemLink(raw, kind, askConsent ? consentNow() : (u.consent as Consent));
    if (token === null) return gone(c, 410);
    broker.dropUser(u.id);
    return page(c, inviteRevealPage(u, `${token}.${keys.appKey}.${keys.secretKey}`, d.publicOrigin, d.serverIp), 200, { copyScript: true });
  };

  for (const path of ['/l/:token', '/invite/:token']) {
    r.get(path, show);
    r.post(path, limit, sameSite, knownIp, act);
  }
  return r;
}
