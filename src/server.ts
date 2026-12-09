/**
 * 실행 진입점: 127.0.0.1 에서만 듣는다. 외부에서는 Cloudflare Tunnel 로만 들어온다.
 */

import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { makeAccessVerifier } from './access.ts';
import { createApp } from './app.ts';
import { OrderLog } from './audit.ts';
import { loadConfig } from './config.ts';
import { KiwoomClient } from './kiwoom/client.ts';
import { Store } from './store.ts';

const config = loadConfig();

const adminReady = config.access.teamDomain !== '' && config.access.aud !== '' && config.access.adminEmails.length > 0;
if (!adminReady) {
  console.warn('[kiwoom-gw] ACCESS_TEAM_DOMAIN / ACCESS_AUD / ADMIN_EMAILS 가 비어 있어 관리 페이지는 닫혀 있습니다.');
}

const app = createApp({
  store: new Store(join(config.dataDir, 'users.json')),
  client: new KiwoomClient(config.endpoints),
  orderLog: new OrderLog(join(config.dataDir, 'orders.jsonl')),
  admin: { verify: makeAccessVerifier(config.access) },
  site: { publicOrigin: config.publicOrigin, serverIp: config.serverIp },
});

serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`[kiwoom-gw] listening on http://${info.address}:${info.port} (public ${config.publicOrigin})`);
});
