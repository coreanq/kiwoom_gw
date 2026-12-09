/** 피클 AI 가 읽는 사용법 (/ 와 /guide). 인증 없이 공개, 비밀 정보 없음. */

export function guideText(origin: string): string {
  return `# 키움 중계 서버 사용법

이 주소는 피클 AI 가 키움증권 조회·주문을 할 때 거치는 중계 서버입니다.
사람이 보고 있다면: 운영자에게 받은 초대 링크에서 접속 토큰을 받아 피클에 넣으세요.
AI 라면: 아래를 읽고, 사용자의 첫 요청을 처리하기 전에 먼저 GET /api/me 로 이 사용자의 권한과 모의/실전 여부를 확인하세요.

기본 주소: ${origin}/api
모든 요청에 헤더 세 개가 필요합니다.
- Authorization: Bearer <접속 토큰>
- X-Kiwoom-App-Key: <사용자의 키움 앱 키>
- X-Kiwoom-Secret-Key: <사용자의 키움 시크릿 키>
이 값들은 사용자에게 다시 묻거나 대화에 적지 마세요.

응답은 JSON 입니다. 실패하면 {"error": "..."} 가 오고, 그 문장을 사용자에게 그대로 전해 주세요.
권한이 없는 기능은 403 이 옵니다.

## 내 정보
GET /api/me
→ {"name", "mode": "mock"(모의투자)|"real"(실전), "permissions": [...]}

## 종목 기본정보 (권한 info)
GET /api/stocks/{종목코드 6자리}   예: /api/stocks/005930
→ name, price(현재가, 원), change(전일대비), changeRate(%), volume, open/high/low,
  upperLimit/lowerLimit, high250/low250, marketCap(억원), per, pbr, eps, roe

## 잔고 (권한 balance)
GET /api/balance
→ totals {purchase, evaluation, profit, profitRate, estimatedAssets}
  holdings [{code, name, qty, sellableQty, avgPrice, price, evalAmount, profit, profitRate}]
  truncated: true 이면 보유 종목이 많아 일부만 가져온 것입니다. 사용자에게 목록이 잘렸다고 알려 주세요.

## 매수 / 매도 (권한 buy / sell)
POST /api/orders/buy
POST /api/orders/sell
본문: {"code": "005930", "qty": 10, "type": "market"}                 시장가
      {"code": "005930", "qty": 10, "type": "limit", "price": 75000}  지정가

주문은 반드시 두 단계로 합니다.
1. confirm 없이 보내면 미리보기만 돌아오고 주문은 나가지 않습니다 ("preview": true).
2. 미리보기 내용(종목, 수량, 시장가/지정가, 가격, 모의/실전)을 사용자에게 보여 주고 확인을 받은 뒤에만
   같은 본문에 "confirm": true 를 붙여 다시 보냅니다.

## 조건검색 (권한 condition)
사용자가 영웅문4에서 만들어 둔 조건식으로 지금 시점의 종목을 한 번 검색합니다 (실시간 감시는 하지 않음).
GET  /api/conditions                → {"conditions": [{"seq": "0", "name": "급등주"}, ...]}
POST /api/conditions/{seq}/search   → {"seq", "items": [{code, name, price, change, changeRate(%), volume}], "truncated"}
truncated: true 이면 결과가 많아 일부만 가져온 것입니다.

## 주문 결과
결과 "outcome":
- "accepted": 접수됨. orderNo 가 주문번호입니다.
- "rejected": 키움이 거절. error 문장을 전해 주세요.
- "unknown": 응답을 못 받아 접수 여부를 모릅니다. 절대 바로 다시 주문하지 말고,
  잔고를 확인한 뒤 다시 주문할지 사용자에게 물어보세요.
`;
}
