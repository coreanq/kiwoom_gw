/**
 * 환경 변수 → 설정. 증권사 키(키움 앱 키·시크릿 키, 토스 client_id·client_secret)는 여기 없다 (사용자가 요청마다 보냄).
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
  /** 토스증권. enabled: TOSS_ENABLED (비우거나 1 이면 켬, 0 이면 끔). rest: TOSS_REST (끝의 / 는 뗀다) */
  toss: { enabled: boolean; rest: string };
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

/** 비었거나 1: 켬, 0: 끔. 그 밖의 값은 시작하지 않는다 (실제 돈이 오가는 증권사가 오타로 켜지거나 꺼지지 않게) */
function onOff(env: EnvMap, name: string): boolean {
  const v = env[name]?.trim();
  if (!v || v === '1') return true;
  if (v === '0') return false;
  throw new Error(`환경 변수 ${name} 는 0 또는 1 이어야 합니다 (비워 두면 1).`);
}

/** 토스증권 주소: https:// 만 (client id·시크릿·토큰이 암호화 없이 오가지 않게). 비우면 공식 주소, 끝의 / 는 뗀다 */
function tossRest(env: EnvMap): string {
  const v = (env.TOSS_REST?.trim() || 'https://openapi.tossinvest.com').replace(/\/+$/, '');
  if (!v.startsWith('https://')) throw new Error('환경 변수 TOSS_REST 는 https:// 로 시작하는 주소여야 합니다 (비워 두면 https://openapi.tossinvest.com).');
  return v;
}

/** 키움 주소: 암호화된 주소(https://, wss://)만 (앱 키·시크릿·토큰이 암호화 없이 오가지 않게). 비우면 공식 주소 */
function kiwoomUrl(env: EnvMap, name: string, scheme: 'https://' | 'wss://', fallback: string): string {
  const v = env[name]?.trim() || fallback;
  if (!v.startsWith(scheme)) throw new Error(`환경 변수 ${name} 는 ${scheme} 로 시작하는 주소여야 합니다 (비워 두면 ${fallback}).`);
  return v;
}

/** 공개 주소: 에이전트가 통합 키를 이 주소로 보낸다. 암호화된 주소(https://)만 */
function publicOrigin(env: EnvMap): string {
  const v = required(env, 'PUBLIC_ORIGIN').trim().replace(/\/+$/, '');
  if (!v.startsWith('https://')) throw new Error('환경 변수 PUBLIC_ORIGIN 은 https:// 로 시작하는 주소여야 합니다.');
  return v;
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
    publicOrigin: publicOrigin(env),
    serverIp: required(env, 'SERVER_IP'),
    access: {
      teamDomain: env.ACCESS_TEAM_DOMAIN?.trim() ?? '',
      aud: env.ACCESS_AUD?.trim() ?? '',
      adminEmails: (env.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim()).filter(Boolean),
    },
    endpoints: {
      real: {
        rest: kiwoomUrl(env, 'KIWOOM_REAL_REST', 'https://', 'https://api.kiwoom.com'),
        ws: kiwoomUrl(env, 'KIWOOM_REAL_WS', 'wss://', 'wss://api.kiwoom.com:10000'),
      },
      mock: {
        rest: kiwoomUrl(env, 'KIWOOM_MOCK_REST', 'https://', 'https://mockapi.kiwoom.com'),
        ws: kiwoomUrl(env, 'KIWOOM_MOCK_WS', 'wss://', 'wss://mockapi.kiwoom.com:10000'),
      },
    },
    toss: {
      enabled: onOff(env, 'TOSS_ENABLED'),
      rest: tossRest(env),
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
