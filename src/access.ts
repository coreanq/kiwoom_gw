/**
 * Cloudflare Access 로그인 확인 (관리 페이지용)
 * Access 가 원본으로 넘겨 주는 Cf-Access-Jwt-Assertion 을 직접 검증한다.
 * 설정이 하나라도 비어 있으면 항상 거절한다 (닫힌 상태로 실패).
 */

import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export interface AccessConfig {
  /** 예: myteam.cloudflareaccess.com */
  teamDomain: string;
  /** Access 애플리케이션의 AUD 태그 */
  aud: string;
  /** 관리자 이메일 (Access 정책과 같은 목록) */
  adminEmails: string[];
}

export function makeAccessVerifier(cfg: AccessConfig, keySet?: JWTVerifyGetKey) {
  const team = cfg.teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const allowed = new Set(cfg.adminEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const configured = team !== '' && cfg.aud !== '' && allowed.size > 0;
  const issuer = `https://${team}`;
  const keys = keySet ?? (configured ? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)) : undefined);

  return async (jwt: string | undefined): Promise<string | null> => {
    if (!configured || !keys || !jwt) return null;
    try {
      const { payload } = await jwtVerify(jwt, keys, { issuer, audience: cfg.aud, algorithms: ['RS256'] });
      const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
      return allowed.has(email) ? email : null;
    } catch {
      return null;
    }
  };
}
