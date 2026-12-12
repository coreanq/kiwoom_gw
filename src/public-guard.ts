/**
 * 공개 화면(/apply, /recover, 링크 POST)을 지키는 부품: 접속 IP 키, 같은 출처 확인,
 * 하루 횟수 세기, Turnstile 확인, 메일 도메인(MX) 확인, 본문 크기 제한.
 * 헤더·본문·토큰·IP 는 로그에 남기지 않는다. IP 는 메모리에서 하루만 센다.
 */

import { promises as dnsPromises } from 'node:dns';
import { isIP } from 'node:net';

export const PUBLIC_BODY_LIMIT = 8 * 1024;

/** 6 이면 앞 4개 16비트 묶음(/64), 4 이면 그대로. 앞뒤 공백과 zone id 는 버린다 */
function ipv6Prefix64(ip: string): string {
  let addr = ip.split('%')[0];
  // 끝이 점 표기(IPv4)면 16비트 묶음 둘로 바꾼다
  const dotted = addr.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [, head, a, b, c, d] = dotted;
    addr = `${head}${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`;
  }
  const [left, right] = addr.split('::');
  const l = left ? left.split(':') : [];
  const r = right === undefined ? [] : right ? right.split(':') : [];
  const groups = right === undefined ? l : [...l, ...Array<string>(8 - l.length - r.length).fill('0'), ...r];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}

/** 접속 IP 키. cf-connecting-ip 만 믿는다 (다른 헤더·소켓 주소로 대신하지 않는다). 없거나 IP 가 아니면 null */
export function clientIpKey(headers: Headers): string | null {
  const raw = headers.get('cf-connecting-ip')?.trim();
  if (!raw) return null;
  const v = isIP(raw.split('%')[0]);
  if (v === 4) return raw;
  if (v === 6) return `${ipv6Prefix64(raw)}::/64`;
  return null;
}

/** 다른 사이트에서의 자동 제출을 막는다: Sec-Fetch-Site 가 same-origin 이거나 Origin 이 우리 주소 */
export function sameOrigin(headers: Headers, publicOrigin: string): boolean {
  if (headers.get('sec-fetch-site') === 'same-origin') return true;
  const origin = headers.get('origin');
  return origin !== null && origin === publicOrigin;
}

const KST_MS = 9 * 3600_000;
const kstDay = (ms: number) => new Date(ms + KST_MS).toISOString().slice(0, 10);

/** 한국 시간 하루 단위 횟수. 메모리에서만 세고 날이 바뀌면 지난 것을 버린다 */
export class DailyCounter {
  private day = '';
  private counts = new Map<string, number>();

  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  /** 한도 안이면 세고 true, 이미 한도면 false */
  hit(key: string, limit: number): boolean {
    this.roll();
    const n = this.counts.get(key) ?? 0;
    if (n >= limit) return false;
    this.counts.set(key, n + 1);
    return true;
  }

  size(): number {
    this.roll();
    return this.counts.size;
  }

  private roll(): void {
    const day = kstDay(this.now());
    if (day !== this.day) {
      this.day = day;
      this.counts.clear();
    }
  }
}

export type VerifyTurnstile = (token: string, ip: string) => Promise<boolean>;

export function turnstileVerifier(secretKey: string, fetchImpl: typeof fetch = fetch): VerifyTurnstile {
  return async (token, ip) => {
    if (!token) return false;
    try {
      const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: secretKey, response: token, remoteip: ip }).toString(),
        signal: AbortSignal.timeout(5000),
      });
      if (res.status !== 200) return false;
      const json = (await res.json()) as { success?: boolean };
      return json.success === true;
    } catch {
      return false;
    }
  };
}

export type HasMailDomain = (domain: string) => Promise<boolean>;

interface Resolver {
  resolveMx(domain: string): Promise<{ exchange: string }[]>;
  resolve4(domain: string): Promise<string[]>;
  resolve6(domain: string): Promise<string[]>;
}

/** MX 가 있으면 true, 없으면 A·AAAA(메일 서버로 쓰는 기본 규칙). Null MX(RFC 7505)와 조회 오류는 false */
export function makeHasMailDomain(resolver: Resolver): HasMailDomain {
  const ok = async (p: () => Promise<unknown[]>) => {
    try {
      return (await p()).length > 0;
    } catch {
      return false;
    }
  };
  return async (domain) => {
    const d = domain.trim();
    if (!d) return false;
    try {
      const mx = await resolver.resolveMx(d);
      if (mx.length > 0) return mx.some((r) => r.exchange !== '' && r.exchange !== '.');
    } catch {
      // MX 없음·오류: A/AAAA 로 넘어간다
    }
    return (await ok(() => resolver.resolve4(d))) || (await ok(() => resolver.resolve6(d)));
  };
}

export const hasMailDomain: HasMailDomain = makeHasMailDomain(dnsPromises);
