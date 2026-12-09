/**
 * 환경 변수 → 설정. 키움 키는 여기 없다 (사용자가 요청마다 보냄).
 */

import type { AccessConfig } from './access.ts';
import type { Endpoints } from './kiwoom/client.ts';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  publicOrigin: string;
  serverIp: string;
  access: AccessConfig;
  endpoints: Endpoints;
}

type EnvMap = Record<string, string | undefined>;

function required(env: EnvMap, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`환경 변수 ${name} 가 필요합니다.`);
  return v;
}

export function loadConfig(env: EnvMap = process.env): Config {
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
  };
}
