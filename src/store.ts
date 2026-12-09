/**
 * 사용자·초대 링크 저장소 (JSON 파일 한 개)
 * - 접속 토큰과 초대 코드는 해시만 저장한다 (원문은 만들 때 한 번만 반환)
 * - 쓰기는 동기 + 임시 파일 rename 이라 이벤트 루프 안에서 원자적
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Permission = 'info' | 'balance' | 'buy' | 'sell' | 'condition';
export const PERMISSIONS: readonly Permission[] = ['info', 'balance', 'buy', 'sell', 'condition'];

/** mock = 키움 모의투자, real = 실전 */
export type Mode = 'mock' | 'real';

export interface User {
  id: string;
  name: string;
  mode: Mode;
  permissions: Permission[];
  status: 'active' | 'suspended';
  /** sha256(접속 토큰). 초대 링크를 열기 전에는 null */
  tokenHash: string | null;
  /** 처음 쓴 키움 앱 키의 지문. null 이면 다음 사용 때 묶임 */
  keyPin: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

interface Invite {
  codeHash: string;
  userId: string;
  expiresAt: number;
  usedAt: number | null;
}

interface Data {
  users: User[];
  invites: Invite[];
}

export type UserPatch = Partial<Pick<User, 'name' | 'mode' | 'permissions' | 'status' | 'keyPin' | 'lastUsedAt'>>;

const DAY_MS = 24 * 60 * 60 * 1000;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export class Store {
  private readonly file: string;
  private readonly now: () => number;
  private data: Data;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    this.data = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as Data)
      : { users: [], invites: [] };
  }

  listUsers(): User[] {
    return this.data.users;
  }

  getUser(id: string): User | undefined {
    return this.data.users.find((u) => u.id === id);
  }

  createUser(input: { name: string; mode: Mode; permissions: Permission[] }): User {
    const user: User = {
      id: randomUUID(),
      name: input.name,
      mode: input.mode,
      permissions: [...input.permissions],
      status: 'active',
      tokenHash: null,
      keyPin: null,
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
    };
    this.data.users.push(user);
    this.save();
    return user;
  }

  updateUser(id: string, patch: UserPatch): User {
    const user = this.getUser(id);
    if (!user) throw new Error(`no such user: ${id}`);
    Object.assign(user, patch);
    this.save();
    return user;
  }

  deleteUser(id: string): void {
    this.data.users = this.data.users.filter((u) => u.id !== id);
    this.data.invites = this.data.invites.filter((i) => i.userId !== id);
    this.save();
  }

  /** 초대 코드 원문을 반환 (저장은 해시만) */
  createInvite(userId: string, ttlMs: number = DAY_MS): string {
    if (!this.getUser(userId)) throw new Error(`no such user: ${userId}`);
    const code = randomBytes(24).toString('base64url');
    this.data.invites.push({ codeHash: sha256(code), userId, expiresAt: this.now() + ttlMs, usedAt: null });
    this.save();
    return code;
  }

  /** 소비하지 않고 유효한지만 확인 (메신저 미리보기 GET 대비) */
  peekInvite(code: string): { user: User } | null {
    const invite = this.validInvite(code);
    const user = invite && this.getUser(invite.userId);
    return user ? { user } : null;
  }

  /** 초대를 소비하고 새 접속 토큰을 발급. 이전 토큰은 즉시 무효 */
  redeemInvite(code: string): { user: User; token: string } | null {
    const invite = this.validInvite(code);
    const user = invite && this.getUser(invite.userId);
    if (!invite || !user) return null;

    invite.usedAt = this.now();
    const token = `kgw_${randomBytes(32).toString('base64url')}`;
    user.tokenHash = sha256(token);
    this.save();
    return { user, token };
  }

  findUserByToken(token: string): User | undefined {
    if (!token) return undefined;
    const hash = sha256(token);
    return this.data.users.find((u) => u.tokenHash === hash);
  }

  private validInvite(code: string): Invite | undefined {
    if (!code) return undefined;
    const hash = sha256(code);
    return this.data.invites.find((i) => i.codeHash === hash && i.usedAt === null && i.expiresAt > this.now());
  }

  private save(): void {
    // 만료·사용된 초대는 7일 지나면 정리
    const cutoff = this.now() - 7 * DAY_MS;
    this.data.invites = this.data.invites.filter((i) => (i.usedAt ?? i.expiresAt) > cutoff);

    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
