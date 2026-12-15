/**
 * 실행 진입점: 127.0.0.1 에서만 듣는다. 외부에서는 Cloudflare Tunnel 로만 들어온다.
 */

import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { makeAccessVerifier } from './access.ts';
import { createApp } from './app.ts';
import { OrderLog } from './audit.ts';
import { StockNames } from './stock-names.ts';
import { loadConfig } from './config.ts';
import { purgeAndNotify } from './link-mail.ts';
import { cloudflareSender, Mailer } from './mailer.ts';
import { hasMailDomain, turnstileVerifier } from './public-guard.ts';
import { serverBrokers } from './server-brokers.ts';
import { Store } from './store.ts';

const config = loadConfig();

const adminReady = config.access.teamDomain !== '' && config.access.aud !== '' && config.access.adminEmails.length > 0;
if (!adminReady) {
  console.warn('[kiwoom-gw] ACCESS_TEAM_DOMAIN / ACCESS_AUD / ADMIN_EMAILS 가 비어 있어 관리 페이지는 닫혀 있습니다.');
}

const store = new Store(join(config.dataDir, 'users.json'));

// 메일 발송: EMAIL_* 가 모두 있어야 켜진다. 답장은 운영자 문의처로
const mailer = config.email
  ? new Mailer({
    file: join(config.dataDir, 'mail.json'),
    send: cloudflareSender({ ...config.email, replyTo: config.operatorContact }),
    now: Date.now,
    budget: config.mailBudget,
  })
  : undefined;

const orderLog = new OrderLog(join(config.dataDir, 'orders.jsonl'));
const stockNames = new StockNames(join(config.dataDir, 'stock-names.json'));

// 키움은 언제나, 토스증권은 TOSS_ENABLED 가 0 이 아니면. 로그에는 증권사 이름만
const brokers = serverBrokers(config);
console.log(`[kiwoom-gw] 등록한 증권사: ${Object.values(brokers).flatMap((b) => (b ? [b.name] : [])).join(', ')}`);

const app = createApp({
  store,
  brokers,
  orderLog,
  stockNames,
  admin: { verify: makeAccessVerifier(config.access) },
  site: { publicOrigin: config.publicOrigin, serverIp: config.serverIp },
  mailer,
  verifyTurnstile: config.turnstile ? turnstileVerifier(config.turnstile.secretKey) : undefined,
  turnstileSiteKey: config.turnstile?.siteKey,
  hasMailDomain,
  operatorContact: config.operatorContact,
});

// 오래된 신청 정리: 시작할 때와 매시간. 30일 넘게 대기한 신청은 자동 거절 메일 (운영자 발송 예산)
const purge = () => {
  purgeAndNotify({ store, mailer, publicOrigin: config.publicOrigin, operatorContact: config.operatorContact })
    .catch((err: unknown) => console.error(`[kiwoom-gw] 신청 정리 실패: ${err instanceof Error ? err.name : typeof err}`));
};
purge();
setInterval(purge, 3600_000).unref();

// 주문 기록은 1년 보관 (/privacy): 시작할 때와 하루마다 지난 것을 지운다. 오류는 이름만 남긴다
const ORDER_LOG_KEEP_MS = 365 * 86_400_000;
const pruneOrderLog = () => {
  try {
    orderLog.pruneOlderThan(ORDER_LOG_KEEP_MS);
  } catch (err) {
    console.error(`[kiwoom-gw] 주문 기록 정리 실패: ${err instanceof Error ? err.name : typeof err}`);
  }
};
pruneOrderLog();
setInterval(pruneOrderLog, 86_400_000).unref();

serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`[kiwoom-gw] listening on http://${info.address}:${info.port} (public ${config.publicOrigin})`);
});
