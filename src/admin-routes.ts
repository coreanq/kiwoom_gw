/**
 * 관리 화면의 신청·메일 라우트. app.ts 가 /admin 의 로그인·같은 출처 POST 검사(adminGate) 뒤에 붙인다.
 *  POST /admin/apply/open                 신청 받기 스위치 (open=on|off)
 *  POST /admin/applications/:id/approve   승인 (mode, perm) → 사용자(승인됨) + 초대 메일 (7일)
 *  POST /admin/applications/:id/reject    거절: 신청을 지우고 거절 메일
 *  POST /admin/applications/reject-all    확인 대기 신청 전부 거절
 *  POST /admin/users/:id/email            메일 없는 사용자에게 메일 넣기
 *  POST /admin/users/:id/consent-mail | reissue-mail
 * - 운영자 메일은 모두 kind 'admin'. 결과 화면에 발송 결과를 알리고, 메일에 넣은 링크는 보여 주지 않는다.
 *   신청을 지우거나 사용자를 만드는 일은 메일보다 먼저 한다 (메일 한도가 차도 대기열이 막히지 않게).
 * - 검사와 쓰기는 마지막 await(본문 읽기) 뒤 한 동기 블록에서 한다 (단일 프로세스 전제).
 * - 메일 주소·링크·본문은 로그에 남기지 않는다.
 */

import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { applyBlockers, parseEmail, PENDING_CAP, type PageFn } from './apply.ts';
import { ADMIN_MAIL_RESERVE } from './config.ts';
import {
  applicationsSection, approvedPage, mailResultPage, refusedPage, rejectedAllPage, rejectedPage, signupSection, type AdminMailOutcome,
} from './admin-pages.ts';
import { adminLinkPlan, deliver, rejectionPlan, type Plan } from './link-mail.ts';
import type { Mailer } from './mailer.ts';
import type { VerifyTurnstile } from './public-guard.ts';
import { PERMISSIONS, type Store, type UserStatus } from './store.ts';

export interface AdminDeps {
  store: Store;
  publicOrigin: string;
  mailer?: Mailer;
  /** 아래 둘은 신청 열림 조건을 보여 주는 데만 쓴다 (값은 화면에 내지 않는다) */
  verifyTurnstile?: VerifyTurnstile;
  operatorContact?: string | null;
}

/** 관리 화면 위쪽: 신청 받기·메일 발송 현황, 신청 목록 */
export function adminTop(d: AdminDeps): string {
  return `${signupSection({ switchOn: d.store.meta().applyOpen, blockers: applyBlockers(d), mail: d.mailer?.stats() ?? null })}
${applicationsSection(d.store.listApplications(), PENDING_CAP)}`;
}

type FormBody = Record<string, unknown>;

function one(v: unknown): string {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === 'string' ? x : '';
}

function all(v: unknown): string[] {
  return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');
}

/** 대기 전부 거절에서 동시에 보내는 거절 메일 수 */
const REJECT_ALL_PARALLEL = 5;

/** items 를 한 번에 limit 개까지 동시에 fn 으로 처리한다. 결과는 items 순서대로 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const NO_USER = '없는 사용자입니다.';
const NO_APPLICATION = '없는 신청입니다. 이미 승인·거절·취소됐을 수 있습니다.';
const NO_EMAIL = '메일이 없는 사용자입니다. 먼저 메일을 넣으세요.';

export function adminRoutes(d: AdminDeps, page: PageFn): Hono {
  const r = new Hono();
  const { store } = d;
  const refuse = (c: Context, status: ContentfulStatusCode, message: string) => page(c, refusedPage(message), status);
  const applicationOf = (id: string) => store.listApplications().find((a) => a.id === id);
  /** 운영자 발송 예산으로 한 통. 메일 발송 설정이 없으면 보내지 않는다. keep: 남겨 둘 그날 운영자 발송 수 */
  const mail = async (to: string, plan: Plan, unchanged: () => boolean, keep = 0): Promise<AdminMailOutcome> =>
    d.mailer ? deliver({ store, mailer: d.mailer, publicOrigin: d.publicOrigin }, 'admin', to, plan, unchanged, keep) : 'nomailer';
  /** 거절 알림: 운영자 발송의 마지막 ADMIN_MAIL_RESERVE 통은 쓰지 않는다 (승인·동의·재발급 메일 몫) */
  const rejectionMail = (to: string) => mail(to, rejectionPlan(d.operatorContact), () => true, ADMIN_MAIL_RESERVE);

  r.post('/admin/apply/open', async (c) => {
    const open = one((await c.req.parseBody()).open);
    if (open !== 'on' && open !== 'off') return refuse(c, 400, '켜기(on) 또는 끄기(off)를 고르세요.');
    store.setMeta({ applyOpen: open === 'on' });
    return c.redirect('/admin', 303);
  });

  // ── 신청 ──────────────────────────────────────────

  r.post('/admin/applications/reject-all', async (c) => {
    // 이 블록에서 전부 지우고, 거절 메일은 한도가 되는 만큼만 (한도가 차도 대기열은 비운다).
    // 메일은 한 번에 REJECT_ALL_PARALLEL 통씩: 한 통에 최대 10초라 차례로 보내면 Cloudflare 의 약 100초 제한을 넘을 수 있다
    const rejected = store.listApplications().filter((a) => a.state === 'pending');
    for (const a of rejected) store.deleteApplication(a.id);
    const outcomes = await mapLimit(rejected, REJECT_ALL_PARALLEL, (a) => rejectionMail(a.email));
    return page(c, rejectedAllPage(outcomes));
  });

  r.post('/admin/applications/:id/approve', async (c) => {
    const form: FormBody = await c.req.parseBody({ all: true });
    // 본문을 읽은(마지막 await) 뒤: 아직 대기 중인지 보고 이 블록에서 승인한다
    const a = applicationOf(c.req.param('id'));
    if (!a) return refuse(c, 404, NO_APPLICATION);
    if (a.state !== 'pending') return refuse(c, 400, '메일 확인을 마친 신청만 승인할 수 있습니다.');
    const mode = one(form.mode);
    if (mode !== 'mock' && mode !== 'real') return refuse(c, 400, '모드를 고르세요.');
    const picked = new Set(all(form.perm));
    const user = store.approveApplication(a.id, mode, PERMISSIONS.filter((p) => picked.has(p)));
    // 메일이 나가지 않아도 사용자는 승인된 채로 남고, 결과 화면이 초대 링크 버튼을 준다
    const outcome = await mail(a.email, adminLinkPlan('approved', user.id), () => {
      const now = store.getUser(user.id);
      return now?.status === 'approved' && now.email === a.email;
    });
    return page(c, approvedPage(user, outcome));
  });

  r.post('/admin/applications/:id/reject', async (c) => {
    // 메일 확인 전 신청은 주소 소유가 확인되지 않아 거절 메일을 보내지 않는다 (24시간 뒤 저절로 지워진다)
    const a = applicationOf(c.req.param('id'));
    if (!a) return refuse(c, 404, NO_APPLICATION);
    if (a.state !== 'pending') return refuse(c, 400, '메일 확인을 마친 신청만 거절합니다. 확인 전 신청은 24시간 뒤 저절로 지워집니다.');
    store.deleteApplication(a.id);
    return page(c, rejectedPage(a, await rejectionMail(a.email)));
  });

  // ── 사용자 ────────────────────────────────────────

  r.post('/admin/users/:id/email', async (c) => {
    const typed = one((await c.req.parseBody()).email).trim();
    // 본문을 읽은 뒤: 이 블록에서 겹침을 보고 쓴다
    const u = store.getUser(c.req.param('id'));
    if (!u) return refuse(c, 404, NO_USER);
    if (u.email) return refuse(c, 400, '이미 메일이 있는 사용자입니다. 메일은 바꾸지 않습니다.');
    const email = parseEmail(typed);
    if (!email) return refuse(c, 400, '메일 주소를 확인하세요.');
    if (store.listUsers().some((o) => o.id !== u.id && o.email === email) || store.findApplicationByEmail(email)) {
      return refuse(c, 400, '다른 사용자나 신청이 이미 쓰는 메일 주소입니다.');
    }
    store.updateUser(u.id, { email });
    return c.redirect('/admin', 303);
  });

  /** 메일이 있는 사용자에게 운영자 메일 한 통. need: 그 상태의 사용자에게만 (보낸 뒤 링크를 저장하기 직전에도 다시 본다) */
  const userMail = (path: string, which: 'consent' | 'reissue', title: string, need?: { status: UserStatus; refusal: string }) => {
    r.post(`/admin/users/:id/${path}`, async (c) => {
      const u = store.getUser(c.req.param('id'));
      if (!u) return refuse(c, 404, NO_USER);
      if (need && u.status !== need.status) return refuse(c, 400, need.refusal);
      const email = u.email;
      if (!email) return refuse(c, 400, NO_EMAIL);
      const outcome = await mail(email, adminLinkPlan(which, u.id), () => {
        const now = store.getUser(u.id);
        return !!now && now.email === email && (!need || now.status === need.status);
      });
      return page(c, mailResultPage(title, u, outcome));
    });
  };
  userMail('consent-mail', 'consent', '동의 메일');
  userMail('reissue-mail', 'reissue', '재발급 메일', { status: 'active', refusal: '사용 중인 사용자에게만 보냅니다.' });

  return r;
}
