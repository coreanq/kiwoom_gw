/**
 * 사용자·신청·일회용 링크 저장소 (JSON 파일 한 개)
 * - 접속 토큰과 링크 토큰은 해시만 저장한다 (원문은 만들 때 한 번만 반환)
 * - 쓰기는 동기 + 임시 파일 rename 이라 이벤트 루프 안에서 원자적
 * - 단일 프로세스 전제: 중복 검사와 그에 기대는 쓰기는 `await` 없이 한 블록에서 한다
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Permission = 'info' | 'balance' | 'buy' | 'sell' | 'condition';
export const PERMISSIONS: readonly Permission[] = ['info', 'balance', 'buy', 'sell', 'condition'];

/** mock = 키움 모의투자, real = 실전 */
export type Mode = 'mock' | 'real';

/** 사용자 한 명은 증권사 하나만 쓴다. 저장 파일에 없거나 모르는 값이면 kiwoom 으로 읽는다 */
export type BrokerId = 'kiwoom' | 'toss';
export const BROKER_IDS: readonly BrokerId[] = ['kiwoom', 'toss'];
/**
 * 증권사의 짧은 이름 (Broker.shortName 과 같은 값). 메일 제목·보내는 이 이름의 "{짧은 이름} 중계 서버" 에 쓴다:
 * 그 증권사가 이 서버에 없거나 증권사 목록을 받지 않은 곳에서도 사용자·신청자의 증권사로 부른다
 */
export const BROKER_SHORT_NAMES: Readonly<Record<BrokerId, string>> = { kiwoom: '키움', toss: '토스' };

function readBroker(v: unknown): BrokerId {
  return BROKER_IDS.find((id) => id === v) ?? 'kiwoom';
}

/** approved = 승인됨(아직 키 발급 전) */
export type UserStatus = 'approved' | 'active' | 'suspended';

export interface Consent {
  version: string;
  at: string;
  /** 동의한 고지의 증권사. 새 동의마다 적는다. 없는 기록은 키움 고지에 한 동의다 */
  broker?: BrokerId;
}

export interface User {
  id: string;
  name: string;
  mode: Mode;
  broker: BrokerId;
  permissions: Permission[];
  status: UserStatus;
  /** sha256(접속 토큰). 초대 링크를 열기 전에는 null */
  tokenHash: string | null;
  /** 처음 쓴 키움 앱 키의 지문. null 이면 다음 사용 때 묶임 */
  keyPin: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** 신청 때 적은 메일 (소문자). 관리 화면에서 만든 사용자는 운영자가 넣기 전까지 null */
  email: string | null;
  /** 동의한 고지 버전과 시각 (신청, 또는 초대·재발급·동의 링크). 없으면 /api 를 쓰지 못한다 */
  consent: Consent | null;
}

/** 저장 파일에서 읽는 사용자 필드. 이 밖의 필드(예전 빌드가 남긴 것)는 읽을 때 버린다 */
const USER_FIELDS: readonly (keyof User)[] = [
  'id', 'name', 'mode', 'broker', 'permissions', 'status', 'tokenHash', 'keyPin', 'createdAt', 'lastUsedAt', 'email', 'consent',
];

export interface Application {
  id: string;
  email: string;
  name: string;
  mode: Mode;
  broker: BrokerId;
  permissions: Permission[];
  reason: string;
  consent: Consent;
  state: 'unconfirmed' | 'pending';
  createdAt: string;
  confirmedAt: string | null;
}

export type LinkKind = 'confirm' | 'cancel' | 'invite' | 'reissue' | 'consent' | 'stop';
/** 저장 파일에서 읽는 링크 종류. 이 밖의 종류(예전 빌드가 남긴 것)는 읽을 때 버린다 */
const LINK_KINDS: readonly LinkKind[] = ['confirm', 'cancel', 'invite', 'reissue', 'consent', 'stop'];
export type LinkSubject = { applicationId: string } | { userId: string };

interface Link {
  hash: string;
  kind: LinkKind;
  subject: LinkSubject;
  expiresAt: number;
  usedAt: number | null;
}

export interface Meta {
  applyOpen: boolean;
  /** 토스증권 공개 신청 스위치 (운영자만 바꾼다). 예전 파일에 없으면 닫힘 */
  tossApplyOpen: boolean;
}

interface Data {
  users: User[];
  applications: Application[];
  links: Link[];
  meta: Meta;
}

export type UserPatch = Partial<
  Pick<User, 'name' | 'mode' | 'permissions' | 'status' | 'keyPin' | 'lastUsedAt' | 'consent' | 'email'>
>;

export type ApplicationInput = Omit<Application, 'id' | 'state' | 'createdAt' | 'confirmedAt' | 'broker'> & { broker?: BrokerId };

const DAY_MS = 24 * 60 * 60 * 1000;
const UNCONFIRMED_TTL_MS = DAY_MS;
const PENDING_TTL_MS = 30 * DAY_MS;
const USED_LINK_KEEP_MS = 7 * DAY_MS;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function newAccessToken(): string {
  return `kgw_${randomBytes(32).toString('base64url')}`;
}

function sameSubject(a: LinkSubject, b: LinkSubject): boolean {
  if ('applicationId' in a) return 'applicationId' in b && a.applicationId === b.applicationId;
  return 'userId' in b && a.userId === b.userId;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 읽어 온 JSON 을 현재 모양으로 맞춘다. 고친 게 있으면 changed */
function migrate(parsed: Record<string, unknown>): { data: Data; changed: boolean } {
  let changed = false;

  const users = (parsed.users as Record<string, unknown>[]).map((raw) => {
    // 아는 필드만, 없는 필드는 null (2026-12-10 파일에는 메일·동의가 없다: 그 사용자는 동의 전까지 /api 에서 403)
    const u = Object.fromEntries(USER_FIELDS.map((key) => [key, raw[key] ?? null])) as unknown as User;
    u.broker = readBroker(raw.broker);
    // 배포된 적 없는 옛 상태(키·계좌가 겹쳐 멈춤)는 정지로 읽는다
    if (raw.status === 'conflict') u.status = 'suspended';
    const keys = Object.keys(raw);
    if (keys.length !== USER_FIELDS.length || USER_FIELDS.some((key) => !keys.includes(key)) || u.status !== raw.status || u.broker !== raw.broker) changed = true;
    return u;
  });

  const saved: Link[] = Array.isArray(parsed.links) ? (parsed.links as Link[]) : [];
  // 모르는 종류의 링크는 버린다: 그 토큰은 없는 링크처럼 404
  const links = saved.filter((l) => LINK_KINDS.includes(l.kind));
  if (!Array.isArray(parsed.links) || links.length !== saved.length) changed = true;

  // 이전 빌드로 돌아갔다 만든 초대가 있을 수 있어 매번 확인하고, 있을 때만 옮겨 저장한다
  if (!Array.isArray(parsed.invites)) {
    changed = true;
  } else if (parsed.invites.length > 0) {
    for (const inv of parsed.invites as { codeHash: string; userId: string; expiresAt: number; usedAt: number | null }[]) {
      links.push({ hash: inv.codeHash, kind: 'invite', subject: { userId: inv.userId }, expiresAt: inv.expiresAt, usedAt: inv.usedAt });
    }
    changed = true;
  }

  const applications = Array.isArray(parsed.applications) ? (parsed.applications as Application[]) : [];
  if (!Array.isArray(parsed.applications)) changed = true;
  for (const a of applications) {
    if (!isRecord(a)) continue;
    const broker = readBroker(a.broker);
    if (a.broker !== broker) changed = true;
    a.broker = broker;
  }

  const m = isRecord(parsed.meta) ? parsed.meta : {};
  const meta: Meta = {
    applyOpen: typeof m.applyOpen === 'boolean' ? m.applyOpen : false,
    tossApplyOpen: typeof m.tossApplyOpen === 'boolean' ? m.tossApplyOpen : false,
  };
  if (!isRecord(parsed.meta) || JSON.stringify(m) !== JSON.stringify(meta)) changed = true;

  return { data: { users, applications, links, meta }, changed };
}

export class Store {
  private readonly file: string;
  private readonly now: () => number;
  private data: Data;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    if (!existsSync(file)) {
      this.data = { users: [], applications: [], links: [], meta: { applyOpen: false, tossApplyOpen: false } };
      return;
    }
    // 읽을 수 없는 파일을 빈 저장소로 덮어쓰면 사용자가 모두 사라진다. 내용은 로그에 남기지 않는다.
    const unreadable = new Error(`저장 파일을 읽을 수 없습니다: ${file}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw unreadable;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.users)) throw unreadable;
    const { data, changed } = migrate(parsed);
    this.data = data;
    if (changed) this.save();
  }

  listUsers(): User[] {
    return this.data.users;
  }

  getUser(id: string): User | undefined {
    return this.data.users.find((u) => u.id === id);
  }

  findUserByEmail(email: string): User | undefined {
    const e = normalizeEmail(email);
    return this.data.users.find((u) => u.email === e);
  }

  createUser(input: { name: string; mode: Mode; permissions: Permission[]; broker?: BrokerId }): User {
    const user: User = {
      id: randomUUID(),
      name: input.name,
      mode: input.mode,
      broker: input.broker ?? 'kiwoom',
      permissions: [...input.permissions],
      status: 'active',
      tokenHash: null,
      keyPin: null,
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
      email: null,
      consent: null,
    };
    this.data.users.push(user);
    this.save();
    return user;
  }

  /**
   * 메일 주소가 바뀌면 그 사용자의 링크를 모두 버린다 (이전 주소로 보낸 링크가 남의 손에서 쓰이지 않게). 저장은 한 번.
   * 증권사는 여기서 바꾸지 않는다 (switchBroker 만)
   */
  updateUser(id: string, patch: UserPatch): User {
    const user = this.getUser(id);
    if (!user) throw new Error(`no such user: ${id}`);
    if ('broker' in patch) throw new Error('the broker changes only through switchBroker');
    if (patch.email !== undefined && patch.email !== user.email) this.dropLinksOf({ userId: id });
    Object.assign(user, patch);
    this.save();
    return user;
  }

  /**
   * 사용자의 증권사를 바꾼다 (운영자만, 증권사가 바뀌는 유일한 길). 저장은 한 번.
   * 접속 토큰·키 묶음·고지 동의를 지우고, 아직 쓰지 않은 키 입력·동의 링크를 버린다 (예전 증권사로 보낸 링크가 새 증권사에 쓰이지 않게).
   * 정지된 사용자는 정지 그대로, 그 밖에는 승인됨(새 키 입력 전). 권한은 allowed(새 증권사의 권한)에 있는 것만 남긴다.
   * 같은 증권사로는 바꾸지 않는다 (throw). 주문 기록은 건드리지 않는다
   */
  switchBroker(id: string, broker: BrokerId, mode: Mode, allowed: readonly Permission[]): User {
    const user = this.getUser(id);
    if (!user) throw new Error(`no such user: ${id}`);
    if (user.broker === broker) throw new Error('same broker');
    user.broker = broker;
    user.mode = mode;
    user.permissions = user.permissions.filter((p) => allowed.includes(p));
    user.tokenHash = null;
    user.keyPin = null;
    user.consent = null;
    if (user.status !== 'suspended') user.status = 'approved';
    this.data.links = this.data.links.filter(
      (l) => !(l.usedAt === null && (l.kind === 'invite' || l.kind === 'reissue' || l.kind === 'consent') && sameSubject(l.subject, { userId: id })),
    );
    this.save();
    return user;
  }

  deleteUser(id: string): void {
    this.data.users = this.data.users.filter((u) => u.id !== id);
    this.dropLinksOf({ userId: id });
    this.save();
  }

  /** 같은 증권사를 쓰는 다른 사용자(상태와 상관없이)에게 이 키 지문이 묶여 있는가. 키 하나는 사용자 한 명에게만 */
  keyHeldByOther(fingerprint: string, exceptUserId: string, broker: BrokerId): boolean {
    return this.data.users.some((u) => u.id !== exceptUserId && u.broker === broker && u.keyPin === fingerprint);
  }

  // ── 접속 토큰 ────────────────────────────────────────

  findUserByToken(token: string): User | undefined {
    if (!token) return undefined;
    const hash = sha256(token);
    return this.data.users.find((u) => u.tokenHash === hash);
  }

  /** 새 접속 토큰 발급 (이전 토큰은 즉시 무효). approved → active. 정지된 사용자는 되살리지 않는다 */
  issueToken(userId: string): string {
    const user = this.getUser(userId);
    if (!user) throw new Error(`no such user: ${userId}`);
    if (user.status === 'suspended') throw new Error(`user is ${user.status}`);
    const token = this.setToken(user);
    this.save();
    return token;
  }

  private setToken(user: User): string {
    const token = newAccessToken();
    user.tokenHash = sha256(token);
    if (user.status === 'approved') user.status = 'active';
    return token;
  }

  // ── 일회용 링크 ──────────────────────────────────────

  /**
   * 메일에 넣을 원문을 만든다. commit() 전에는 아무것도 저장하지 않으므로, 발송이 막히거나
   * 실패해도 받은편지함에 이미 있는 링크는 그대로 산다. 대상은 commit 때 있어야 한다.
   */
  prepareLink(kind: LinkKind, subject: LinkSubject, ttlMs: number): { raw: string; commit(): void } {
    const raw = randomBytes(32).toString('base64url');
    const hash = sha256(raw);
    return {
      raw,
      commit: () => {
        if (!this.subjectExists(subject)) throw new Error('no such link subject');
        this.data.links = this.data.links.filter(
          (l) => !(l.usedAt === null && l.kind === kind && sameSubject(l.subject, subject)),
        );
        this.data.links.push({ hash, kind, subject: { ...subject }, expiresAt: this.now() + ttlMs, usedAt: null });
        this.save();
      },
    };
  }

  /** 운영자 화면에 바로 보여 줄 링크: prepare + commit */
  createLink(kind: LinkKind, subject: LinkSubject, ttlMs: number): string {
    const prepared = this.prepareLink(kind, subject, ttlMs);
    prepared.commit();
    return prepared.raw;
  }

  /** 소비하지 않고 유효한지만 확인 (메신저 미리보기 GET 대비) */
  peekLink(raw: string): { kind: LinkKind; user?: User; application?: Application } | null {
    const link = this.validLink(raw);
    if (!link) return null;
    if ('userId' in link.subject) {
      const user = this.getUser(link.subject.userId);
      return user ? { kind: link.kind, user } : null;
    }
    const { applicationId } = link.subject;
    const application = this.data.applications.find((a) => a.id === applicationId);
    return application ? { kind: link.kind, application } : null;
  }

  /** 쓰였거나 만료됐더라도 저장된 링크 기록이 있는지 (읽기만 함) */
  hasLink(raw: string): boolean {
    if (!raw) return false;
    const hash = sha256(raw);
    return this.data.links.some((l) => l.hash === hash);
  }

  /** 링크를 한 번만 쓴다. 이미 썼거나 만료됐거나 종류가 다르면 false (소비하지 않음) */
  useLink(raw: string, kind: LinkKind): boolean {
    const link = this.validLink(raw, kind);
    if (!link || !this.subjectExists(link.subject)) return false;
    link.usedAt = this.now();
    this.save();
    return true;
  }

  /**
   * 키 입력 링크(초대·재발급)를 한 동기 블록에서 쓰고 저장은 한 번: 링크 사용, 새 접속 토큰, 동의 기록.
   * 새 토큰 원문을 돌려준다. 링크가 유효하지 않거나 사용자가 정지됐으면 null (아무것도 바꾸지 않음).
   * 저장이 실패하면 메모리도 되돌리고 던진다: 보여 주지도 못한 새 토큰이 메모리에만 남아 지금 통합 키를 끊지 않게.
   */
  redeemLink(raw: string, kind: 'invite' | 'reissue', consent: Consent): string | null {
    const link = this.validLink(raw, kind);
    const user = link && 'userId' in link.subject ? this.getUser(link.subject.userId) : undefined;
    if (!link || !user || user.status === 'suspended') return null;

    const before = { usedAt: link.usedAt, user: { ...user } };
    link.usedAt = this.now();
    const token = this.setToken(user);
    user.consent = { ...consent };
    try {
      this.save();
    } catch (err) {
      link.usedAt = before.usedAt;
      Object.assign(user, before.user);
      throw err;
    }
    return token;
  }

  private validLink(raw: string, kind?: LinkKind): Link | undefined {
    if (!raw) return undefined;
    const hash = sha256(raw);
    return this.data.links.find(
      (l) => l.hash === hash && l.usedAt === null && l.expiresAt > this.now() && (kind === undefined || l.kind === kind),
    );
  }

  private subjectExists(subject: LinkSubject): boolean {
    return 'userId' in subject
      ? this.getUser(subject.userId) !== undefined
      : this.data.applications.some((a) => a.id === subject.applicationId);
  }

  private dropLinksOf(subject: LinkSubject): void {
    this.data.links = this.data.links.filter((l) => !sameSubject(l.subject, subject));
  }

  // ── 초대 (옛 /invite/:code 호환 래퍼) ─────────────────

  /** 초대 코드 원문을 반환 (저장은 해시만) */
  createInvite(userId: string, ttlMs: number = DAY_MS): string {
    return this.createLink('invite', { userId }, ttlMs);
  }

  peekInvite(code: string): { user: User } | null {
    const found = this.peekLink(code);
    return found?.kind === 'invite' && found.user ? { user: found.user } : null;
  }

  /** 초대를 소비하고 새 접속 토큰을 발급. 이전 토큰은 즉시 무효. 정지된 사용자의 초대는 쓰지 않고 거절 */
  redeemInvite(code: string): { user: User; token: string } | null {
    const link = this.validLink(code, 'invite');
    const user = link && 'userId' in link.subject ? this.getUser(link.subject.userId) : undefined;
    if (!link || !user || user.status === 'suspended') return null;

    link.usedAt = this.now();
    const token = this.setToken(user);
    this.save();
    return { user, token };
  }

  // ── 신청 ─────────────────────────────────────────────

  listApplications(): Application[] {
    return this.data.applications;
  }

  findApplicationByEmail(email: string): Application | undefined {
    const e = normalizeEmail(email);
    return this.data.applications.find((a) => a.email === e);
  }

  /**
   * 메일 확인 전 신청을 새로 만든다. 같은 메일의 확인 전 신청은 바꿔 놓는다.
   * id 를 주면 그 id 로 만든다 (메일에 넣을 링크를 먼저 준비한 호출자용).
   * 이미 확인된(대기 중) 신청이나 사용자가 그 메일을 쓰고 있으면 throw.
   */
  upsertApplication(input: ApplicationInput, id?: string): Application {
    const email = normalizeEmail(input.email);
    if (this.data.users.some((u) => u.email === email)) throw new Error('email already has an account');
    const existing = this.data.applications.find((a) => a.email === email);
    if (existing && existing.state !== 'unconfirmed') throw new Error('email already has a pending application');

    const appId = id ?? randomUUID();
    if (this.data.applications.some((a) => a.id === appId && a !== existing)) throw new Error('application id taken');

    if (existing) {
      this.data.applications = this.data.applications.filter((a) => a !== existing);
      if (existing.id !== appId) this.dropLinksOf({ applicationId: existing.id });
    }
    const application: Application = {
      id: appId,
      email,
      name: input.name,
      mode: input.mode,
      broker: input.broker ?? 'kiwoom',
      permissions: [...input.permissions],
      reason: input.reason,
      consent: { ...input.consent },
      state: 'unconfirmed',
      createdAt: new Date(this.now()).toISOString(),
      confirmedAt: null,
    };
    this.data.applications.push(application);
    this.save();
    return application;
  }

  confirmApplication(id: string): void {
    const application = this.data.applications.find((a) => a.id === id);
    if (!application) throw new Error(`no such application: ${id}`);
    if (application.state === 'unconfirmed') {
      application.state = 'pending';
      application.confirmedAt = new Date(this.now()).toISOString();
      this.save();
    }
  }

  /** 승인: 사용자(approved)를 만들고 신청은 지운다. 동의는 그대로 옮긴다 */
  approveApplication(id: string, mode: Mode, permissions: Permission[]): User {
    const application = this.data.applications.find((a) => a.id === id);
    if (!application) throw new Error(`no such application: ${id}`);
    // 메일 확인 전 신청을 승인하면 메일 소유 증명을 건너뛰게 된다
    if (application.state !== 'pending') throw new Error('application is not confirmed');
    if (this.data.users.some((u) => u.email === application.email)) throw new Error('email already has an account');

    const user: User = {
      id: randomUUID(),
      name: application.name,
      mode,
      broker: application.broker,
      permissions: [...permissions],
      status: 'approved',
      tokenHash: null,
      keyPin: null,
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
      email: application.email,
      consent: { ...application.consent },
    };
    this.data.users.push(user);
    this.removeApplication(id);
    this.save();
    return user;
  }

  deleteApplication(id: string): void {
    this.removeApplication(id);
    this.save();
  }

  private removeApplication(id: string): void {
    this.data.applications = this.data.applications.filter((a) => a.id !== id);
    this.dropLinksOf({ applicationId: id });
  }

  // ── 설정과 정리 ──────────────────────────────────────

  meta(): Meta {
    return { ...this.data.meta };
  }

  setMeta(patch: Partial<Meta>): void {
    Object.assign(this.data.meta, patch);
    this.save();
  }

  /**
   * 확인 전 신청은 24시간, 확인 뒤 대기 신청은 30일이 지나면 지운다. 사용·만료된 링크는 7일 뒤 지운다.
   * 자동 거절된(대기 중이던) 신청을 돌려줘 호출자가 메일을 보낼 수 있게 한다.
   */
  purgeExpired(): Application[] {
    const now = this.now();
    const rejected: Application[] = [];
    const gone: string[] = [];
    for (const a of this.data.applications) {
      if (a.state === 'unconfirmed' && Date.parse(a.createdAt) + UNCONFIRMED_TTL_MS < now) {
        gone.push(a.id);
      } else if (a.state === 'pending' && Date.parse(a.confirmedAt ?? a.createdAt) + PENDING_TTL_MS < now) {
        gone.push(a.id);
        rejected.push(a);
      }
    }
    for (const id of gone) this.removeApplication(id);
    if (gone.length > 0 || this.pruneLinks()) this.save();
    return rejected;
  }

  /** 사용·만료된 지 7일 지난 링크를 버린다. 바뀐 게 있으면 true */
  private pruneLinks(): boolean {
    const cutoff = this.now() - USED_LINK_KEEP_MS;
    const kept = this.data.links.filter((l) => (l.usedAt ?? l.expiresAt) > cutoff);
    const changed = kept.length !== this.data.links.length;
    this.data.links = kept;
    return changed;
  }

  private save(): void {
    this.pruneLinks();
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    // `invites: []` 는 배포 실패로 이전 빌드로 되돌아갔을 때 그 빌드의 save() 가 죽지 않게 남겨 둔다
    writeFileSync(tmp, JSON.stringify({ ...this.data, invites: [] }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
