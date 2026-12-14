/**
 * 증권사 포트: 라우트(app.ts)는 사용자의 증권사를 고르고 그 기능을 부를 뿐, 증권사의 형식을 모른다.
 * 사용자 한 명은 증권사 하나만 쓴다 (User.broker).
 */

import type { OrderTools } from '../orders.ts';
import type { BrokerId, Mode, User } from '../store.ts';
import { FEATURES, type Feature, type FeatureTable } from './features.ts';
import type { Ops } from './ops.ts';

/** 증권사가 낸 오류. 응답 본문은 증권사가 정한다 (키움: { error, kiwoomCode }) */
export abstract class BrokerError extends Error {
  /** 증권사가 답을 했는가 (연결 실패·시간 초과면 false) */
  abstract readonly answered: boolean;
  /** 증권사가 요청을 거절한다고 답했는가 (주문에서 "거절" 과 "알 수 없음" 을 가른다) */
  abstract readonly refused: boolean;
  abstract body(): Record<string, unknown>;
}

/** 기능 하나를 부를 때 받는 것. creds 는 그 증권사의 parseCreds 가 돌려준 값 */
export interface OpCtx<C = unknown> { user: User; creds: C }

export interface Broker<C = unknown> {
  readonly id: BrokerId;
  /** "키움증권" */
  readonly name: string;
  /** 문장 속 짧은 이름 "키움" (주문 메시지: "키움 응답을 받지 못해 …", "키움에는 보내지 않았습니다") */
  readonly shortName: string;
  readonly modes: readonly Mode[];
  /** 통합 키에서 접속 토큰 뒤의 조각들 → 이 증권사의 키. 모양이 틀리면 AuthError(400) */
  parseCreds(parts: readonly string[]): C;
  /** 키 원문 대신 저장하는 지문 */
  fingerprint(creds: C): string;
  /** 이 키로 증권사 토큰을 받아 본다. 실패하면 BrokerError 를 그대로 던진다 */
  prove(user: User, creds: C): Promise<void>;
  /** 사용자가 지워지거나 키가 바뀔 때 메모리의 토큰·접속을 지운다 */
  dropUser(userId: string): void;
  /** 기능마다 됨·안 됨·일부 값만 됨. 표에서 false 인 기능은 ops 에 없어도 된다 */
  readonly features: FeatureTable;
  readonly ops: Partial<Ops<C>>;
  /**
   * createApp 이 한 번 준다: 주문 기록·시계·이중 주문 표 (앱 하나에 하나, 매수·매도의 src/orders.ts 와 같은 것).
   * 매수·매도 말고도 sendOnce·isDuplicate 를 쓰는 기능(키움: 취소·정정·예약)이 있는 증권사만 받는다
   */
  useOrderTools?(tools: OrderTools): void;
}

export type Brokers = Partial<Record<BrokerId, Broker<any>>>;

/** 사용자의 증권사에 그 기능이 없다 (app.ts 가 501 NOT_SUPPORTED 로 답한다) */
export class UnsupportedError extends Error {
  readonly broker: Broker;
  readonly feature: Feature;
  constructor(broker: Broker, feature: Feature) {
    super(`${broker.name}에는 ${FEATURES[feature]} 기능이 없습니다.`);
    this.broker = broker;
    this.feature = feature;
  }
}

/** 기능은 있지만 이 값은 안 된다 (app.ts 가 400 NOT_SUPPORTED 로 답한다) */
export class UnsupportedValueError extends Error {
  readonly broker: Broker;
  readonly feature: Feature;
  readonly allowed: readonly string[];
  constructor(broker: Broker, feature: Feature, allowed: readonly string[]) {
    super(`${broker.name}의 ${FEATURES[feature]}에서는 ${allowed.join(', ')} 만 됩니다.`);
    this.broker = broker;
    this.feature = feature;
    this.allowed = allowed;
  }
}
