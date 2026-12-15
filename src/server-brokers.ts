/**
 * 실행하는 서버(src/server.ts)가 등록하는 증권사. 키움은 언제나, 토스증권은 TOSS_ENABLED 가 0 이 아니면.
 * 토스가 꺼져 있으면 toss 칸 자체가 없다 (그러면 가이드·신청서·화면 어디에도 토스증권이 나오지 않는다).
 * 키움이 먼저: 관리 화면의 만들기 폼 등은 이 순서를 따른다. fetchImpl 은 테스트에서만 바꿔 끼운다.
 */

import { KiwoomClient } from './brokers/kiwoom/client.ts';
import { kiwoomBroker } from './brokers/kiwoom/index.ts';
import { TossClient } from './brokers/toss/client.ts';
import { tossBroker } from './brokers/toss/index.ts';
import type { Brokers } from './brokers/types.ts';
import type { Config } from './config.ts';

export function serverBrokers(config: Pick<Config, 'endpoints' | 'toss'>, fetchImpl?: typeof fetch): Brokers {
  return {
    kiwoom: kiwoomBroker({ client: new KiwoomClient(config.endpoints, fetchImpl) }),
    ...(config.toss.enabled ? { toss: tossBroker({ client: new TossClient({ rest: config.toss.rest, fetch: fetchImpl }) }) } : {}),
  };
}
