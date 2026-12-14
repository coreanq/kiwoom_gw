/**
 * 환경 변수 → 설정. 키움 키는 여기 없다 (사용자가 요청마다 보냄).
 */

import type { AccessConfig } from './access.ts';
import type { Endpoints } from './brokers/kiwoom/client.ts';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  publicOrigin: string;
  serverIp: string;
  access: AccessConfig;
  endpoints: Endpoints;
  /** 메일 발송 (Cloudflare Email Sending). EMAIL_ACCOUNT_ID, EMAIL_API_TOKEN, EMAIL_FROM 이 모두 있어야 켜진다 */
  email: { accountId: string; apiToken: string; from: string } | null;
  /** 운영자 연락처 (OPERATOR_CONTACT). 메일의 reply_to */
  operatorContact: string | null;
  /** 메일 예산: 한국 시간 하루 종류별, 월 합계 */
  mailBudget: { confirm: number; recover: number; admin: number; monthly: number };
  /** 공개 신청 화면의 Turnstile. 키 둘이 모두 있어야 켜진다 */
  turnstile: { siteKey: string; secretKey: string } | null;
}

/**
 * 운영자 발송(mailBudget.admin) 중 거절 알림(한 건 거절, 대기 전부 거절, 30일 자동 거절)이 쓰지 않고 남겨 두는 그날 마지막 통수.
 * 승인·재발급·동의 메일은 이 몫까지 쓴다
 */
export const ADMIN_MAIL_RESERVE = 10;

type EnvMap = Record<string, string | undefined>;

function required(env: EnvMap, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`환경 변수 ${name} 가 필요합니다.`);
  return v;
}

function optionalInt(env: EnvMap, name: string, fallback: number): number {
  const v = env[name]?.trim();
  if (!v) return fallback;
  if (!/^[0-9]+$/.test(v)) throw new Error(`환경 변수 ${name} 는 0 이상의 정수여야 합니다.`);
  return Number(v);
}

export function loadConfig(env: EnvMap = process.env): Config {
  const emailAccountId = env.EMAIL_ACCOUNT_ID?.trim();
  const emailApiToken = env.EMAIL_API_TOKEN?.trim();
  const emailFrom = env.EMAIL_FROM?.trim();
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim();
  const turnstileSecretKey = env.TURNSTILE_SECRET_KEY?.trim();
  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port: Number(env.PORT ?? 8787),
    dataDir: env.DATA_DIR?.trim() || './data',
    publicOrigin: required(env, 'PUBLIC_ORIGIN').replace(/\/+$/, ''),
    serverIp: required(env, 'SERVER_IP'),
    access: {
      teamDomain: env.ACCESS_TEAM_DOMAIN?.trim() ?? '',
      aud: env.ACCESS_AUD?.trim() ?? '',
      adminEmails: (env.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim()).filter(Boolean),
    },
    endpoints: {
      real: {
        rest: env.KIWOOM_REAL_REST?.trim() || 'https://api.kiwoom.com',
        ws: env.KIWOOM_REAL_WS?.trim() || 'wss://api.kiwoom.com:10000',
      },
      mock: {
        rest: env.KIWOOM_MOCK_REST?.trim() || 'https://mockapi.kiwoom.com',
        ws: env.KIWOOM_MOCK_WS?.trim() || 'wss://mockapi.kiwoom.com:10000',
      },
    },
    email: emailAccountId && emailApiToken && emailFrom ? { accountId: emailAccountId, apiToken: emailApiToken, from: emailFrom } : null,
    operatorContact: env.OPERATOR_CONTACT?.trim() || null,
    mailBudget: {
      confirm: optionalInt(env, 'MAIL_DAILY_CONFIRM', 50),
      recover: optionalInt(env, 'MAIL_DAILY_RECOVER', 20),
      admin: optionalInt(env, 'MAIL_DAILY_ADMIN', 30),
      monthly: optionalInt(env, 'MAIL_MONTHLY', 2700),
    },
    turnstile: turnstileSiteKey && turnstileSecretKey ? { siteKey: turnstileSiteKey, secretKey: turnstileSecretKey } : null,
  };
}
