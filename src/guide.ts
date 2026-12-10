/** Muse(Meta 의 AI 에이전트)가 읽는 사용법 (/ 와 /guide). 인증 없이 공개, 비밀 정보 없음. */

/** 키움 REST API 사용 신청·키 발급·IP 등록을 하는 포털 로그인 화면 */
export const KIWOOM_PORTAL = 'https://openapi.kiwoom.com/simpleAuthLoginView';

/** Muse 커넥터와 보안 저장소 항목에 붙이는 이름 (가이드·초대 화면·사용자 모두 같은 이름을 쓴다) */
export const CONNECTOR_NAME = 'kiwoom-gw';

/** 영웅문S# 간편인증 화면 캡처 (오른쪽 위 QR 코드 아이콘). Muse 가 사용자에게 보여 줄 수 있게 공개한다 */
export const QR_IMAGE_PATH = '/img/kiwoom-simple-auth-qr.png';

export function guideText(origin: string): string {
  const host = new URL(origin).host;
  return `# 키움 중계 서버 사용법 (Muse 용)

Muse(Meta 의 AI 에이전트)가 키움증권 시세 조회와 주문을 할 때 거치는 중계 서버입니다.


## 사람이 보고 있다면

1. Muse 에게 이렇게 말하세요.
   "${origin} 의 사용법을 읽고 ${CONNECTOR_NAME} 커넥터로 키움 연결을 도와줘"
   Muse 가 통합 키 입력 화면을 띄워 두고, 키움 REST API 신청부터 한 단계씩 안내합니다.
2. 운영자에게 받은 초대 링크(/invite/...)는 Muse 에게 주지 말고 브라우저로 직접 여세요.
   키움 앱 키와 시크릿 키를 넣으면 통합 키가 한 번 나옵니다.
3. 그 통합 키를 Muse 에 열려 있는 입력 화면에 그대로 붙여 넣으면 연결됩니다.


## AI 가 지킬 것

- 먼저 할 일: 사용자의 첫 요청을 처리하기 전에 먼저 GET /api/me (python3 kiwoom_gw.py me) 를 실행해 권한과 모의/실전 여부를 확인하세요.
  ${CONNECTOR_NAME} 자격 증명이 없거나(종료 코드 2) 401 이나 400 이 오면, 다른 조회나 주문을 하기 전에 바로 Muse 보안 저장소 입력 화면을 띄워 통합 키를 받으세요.
  사용자가 "통합 키 입력"이라고 말할 때까지 기다리지 마세요. 채팅에 키를 붙여 넣으라고 하지 마세요.
  me 가 성공할 때까지 stock, balance, 주문, 조건검색을 부르지 마세요.
- 계좌번호를 항상 같이 보여 주세요: 시세, 잔고, 주문 미리보기, 주문 결과, 조건검색 등 무엇을 보여 주든
  me 결과의 accounts(계좌번호)를 함께 적으세요. 사용자에게 계좌가 여러 개라 계좌번호가 없으면 어느 계좌인지 알 수 없습니다.
  accounts 가 null 이면 "계좌번호: 알 수 없음" 이라고 적고, 추측해서 적지 마세요.
  주문은 통합 키에 든 키움 앱 키에 연결된 계좌로 나갑니다. 요청에서 계좌를 고르는 칸은 없습니다.
- 커넥터 이름은 반드시 ${CONNECTOR_NAME} 로 하세요. 다른 이름을 짓지 마세요.
- 보안 저장소 항목 이름도 ${CONNECTOR_NAME} 로 하세요. 사용자에게 값을 받을 때 이 이름을 그대로 보여 주세요.
- API 호출 코드를 직접 짜지 마세요. ${origin}/kiwoom_gw.py 를 내려받아 고치지 말고 그대로 쓰세요.
- 비밀 값은 "통합 키" 하나뿐입니다. 사용자가 초대 화면에서 만든 값이고,
  형식은 <접속 토큰>.<키움 앱 키>.<키움 시크릿 키> 입니다.
  사용자에게 세 값을 직접 이어 붙이게 하지 말고, 초대 화면에 나온 통합 키를 그대로 넣게 하세요.
- 통합 키는 Muse 의 보안 저장소(secure credential storage)에 ${host} 전용으로 받고,
  kiwoom_gw.py 를 실행할 때 환경 변수 KIWOOM_GW_CREDENTIAL 로 넘기세요.
- 사용자에게 통합 키나 키움 키를 채팅창에 붙여 넣으라고 하지 마세요.
  값을 코드, 스킬 파일, 대화, 메모, 로그에 적지 말고, ${host} 말고 다른 곳으로 보내지 마세요.
- /invite/ 로 시작하는 초대 링크는 열지 마세요. 한 번만 쓰는 링크이고, 사람이 직접 열어야 합니다.
- 키움 포털 로그인, 인증, 키 발급은 사용자가 직접 합니다. 대신 로그인하거나 비밀번호·인증 정보를 묻지 마세요.
- 주문은 미리보기 → 사용자 승인 → --confirm 순서로만 합니다. 승인은 매번 받고 "항상 허용"으로 두지 마세요.


## 1. 처음 준비

사용자와 한 단계씩 진행하고, 끝났는지 확인한 뒤 다음 단계로 넘어가세요.

### 1단계. 키움증권 계좌와 키움 ID
- 키움증권 계좌와 키움증권 홈페이지 ID 가 있어야 합니다. 없으면 계좌부터 만듭니다.
- 모의투자로 쓴다면 키움 OpenAPI 포털의 "모의투자 이용안내" 를 따라 모의투자 신청을 먼저 합니다.

### 2단계. 키움 REST API 사용 신청 (PC 에서)
- PC 브라우저로 ${KIWOOM_PORTAL} 에 들어가 로그인합니다 (공동인증서, 간편인증, ID 중 하나).
- 간편인증(QR): 휴대폰 영웅문S# 앱의 메뉴 → 인증/보안 → 간편인증 화면에서
  오른쪽 위 QR 코드 아이콘을 누르고, PC 화면에 뜬 QR 코드를 찍습니다.
  간편인증을 아직 등록하지 않았다면 같은 화면의 "간편인증 등록" 을 먼저 합니다.
  화면 예시 (사용자에게 이 이미지를 보여 주세요. 빨간 원이 QR 코드 아이콘): ${origin}${QR_IMAGE_PATH}
- 로그인한 뒤 "API 사용신청" 에서 REST API 를 신청하고 앱을 등록해 앱 키(App Key)와 시크릿 키(Secret Key)를 받습니다.
- 실전과 모의투자 키는 서로 다릅니다. 운영자가 정한 모드에 맞는 키를 받습니다.
- 계좌가 여러 개라면 Muse 로 쓸 계좌의 키인지 포털에서 확인합니다. 주문은 그 키에 연결된 계좌로 나갑니다.
- 받은 키는 Muse 채팅에 붙여 넣지 말고, 5단계의 초대 화면에만 넣으라고 안내합니다.

### 3단계. 키움 포털에 서버 IP 등록
- 등록한 앱의 허용 IP 에 서버 IP 를 넣습니다. 이 IP 가 없으면 키움이 요청을 거절합니다.
- 서버 IP 와 모드(실전/모의)는 초대 화면에 나옵니다. 초대 링크는 키를 넣기 전까지 다시 열 수 있으니 미리 열어 확인해도 됩니다.

### 4단계. 통합 키 입력 화면 띄우기 (AI 가 실행)
- 클라이언트 받기: curl -fsSLO ${origin}/kiwoom_gw.py
- python3 kiwoom_gw.py me 를 실행합니다. 자격 증명이 없거나 401, 400 이 오면
  바로 Muse 보안 저장소 입력 화면을 띄웁니다 (항목 이름 ${CONNECTOR_NAME}, ${host} 전용).
  Muse 화면에는 이름이 "Kiwoom Gw" 처럼 보일 수 있습니다.
- "AI 가 지킬 것" 의 첫 규칙대로 이미 띄워 두었다면 그 화면을 그대로 둡니다.
- 입력 화면을 열어 둔 채로 사용자에게 안내합니다:
  "초대 링크를 브라우저로 직접 열어 통합 키를 만든 뒤, 지금 열린 입력 화면에 그대로 붙여 넣어 주세요."

### 5단계. 초대 링크에서 통합 키를 만들어 입력 화면에 넣기 (사용자가 직접)
- 운영자에게 받은 초대 링크(/invite/...)를 사용자가 직접 브라우저로 엽니다. Muse 에게 주지 않습니다.
- 초대 화면에 키움 앱 키와 시크릿 키를 넣고 "통합 키 만들기" 를 누릅니다.
- 통합 키(kgw_ 로 시작하는 긴 값 하나)가 한 번만 나옵니다.
  그대로 복사해 Muse 에 열려 있는 입력 화면에 붙여 넣습니다. 채팅창에는 넣지 않습니다.
- 키에 점(.)이나 공백이 있으면 초대 화면이 거절합니다. 그때는 링크가 그대로 남아 있어 다시 넣으면 됩니다.
- 예전에 다른 이름으로 넣었거나 값을 따로 넣어 둔 것이 있으면 지우고 ${CONNECTOR_NAME} 하나만 남깁니다.

### 6단계. 연결 확인 (AI 가 실행)
- python3 kiwoom_gw.py me
  이름, mode, permissions 가 나오면 통합 키의 접속 토큰이 맞습니다.
  accounts 에 계좌번호가 나오면 키움 키와 IP 등록까지 맞습니다. 계좌번호를 사용자에게 보여 주고 맞는 계좌인지 확인받으세요.
  accounts 가 null 이면 accountsError 를 보고 2단계의 키(모드에 맞는지)와 3단계의 IP 등록을 다시 확인합니다.
  400 이면 통합 키 형식이 틀렸습니다. 입력 화면을 다시 띄워 5단계를 다시 하게 하고, 값 자체는 묻지 마세요.
  401 이면 저장한 값이 틀렸거나, 그 뒤 새 초대 링크를 써서 예전 통합 키가 무효가 된 것입니다.
  입력 화면에 다시 넣어도 안 되면 운영자에게 새 초대 링크를 받아 5단계부터 다시 합니다.
- python3 kiwoom_gw.py stock 005930
  종목 정보가 나오면 시세 조회까지 됩니다.
- 조건검색을 쓰려면 PC 의 영웅문4 에서 조건식을 만들어 저장해 두어야 합니다.


## 2. 사용 (kiwoom_gw.py, 결과는 JSON)

python3 kiwoom_gw.py me                          내 정보
python3 kiwoom_gw.py stock 005930                종목 기본정보 (권한 info)
python3 kiwoom_gw.py balance                     잔고 (권한 balance)
python3 kiwoom_gw.py buy 005930 10               시장가 매수 미리보기 (주문은 안 나감, 권한 buy)
python3 kiwoom_gw.py buy 005930 10 75000         지정가 매수 미리보기
python3 kiwoom_gw.py buy 005930 10 --confirm     실제 주문: 사용자가 미리보기를 승인한 뒤에만
python3 kiwoom_gw.py sell 005930 10 [가격] [--confirm]   매도 (권한 sell, 매수와 같은 방식)
python3 kiwoom_gw.py conditions                  내 조건식 목록 (권한 condition)
python3 kiwoom_gw.py search 0                    조건식 seq 로 지금 시점 종목 검색

종료 코드: 0 성공, 1 서버가 거절(출력된 error 를 사용자에게 그대로 전함), 2 사용법·비밀 값 문제, 3 접속 실패.

주문은 반드시 두 단계로 합니다.
1. --confirm 없이 실행하면 미리보기만 돌아오고 주문은 나가지 않습니다 ("preview": true).
2. 미리보기 내용(종목, 수량, 시장가/지정가, 가격, 모의/실전)을 사용자에게 보여 주고 승인을 받은 뒤에만
   같은 종목·수량·가격에 --confirm 을 붙여 다시 실행합니다.

주문 결과 "outcome":
- "accepted": 접수됨. orderNo 가 주문번호입니다.
- "rejected": 키움이 거절. error 문장을 전해 주세요.
- "unknown": 응답을 못 받아 접수 여부를 모릅니다. 절대 바로 다시 주문하지 말고,
  잔고를 확인한 뒤 다시 주문할지 사용자에게 물어보세요.


## 3. 결과 해석 (참고용. 직접 호출하지 말고 kiwoom_gw.py 를 쓰세요)

기본 주소: ${origin}/api
인증: Authorization: Bearer <통합 키>  (<접속 토큰>.<키움 앱 키>.<키움 시크릿 키> 한 값. 접속 토큰은 kgw_ 로 시작)
응답은 JSON 입니다. 실패하면 {"error": "..."} 가 오고, 권한이 없는 기능은 403 이 옵니다.

GET /api/me
→ {"name", "mode": "mock"(모의투자)|"real"(실전), "permissions": [...], "accounts": ["계좌번호", ...] 또는 null}
  accounts 는 이 키움 키에 연결된 계좌번호입니다 (키움 ka00001). 키움이 거절하면 null 이고 "accountsError" 에 이유가 옵니다.

GET /api/stocks/{종목코드 6자리}
→ name, price(현재가, 원), change(전일대비), changeRate(%), volume, open/high/low,
  upperLimit/lowerLimit, high250/low250, marketCap(억원), per, pbr, eps, roe

GET /api/balance
→ totals {purchase, evaluation, profit, profitRate, estimatedAssets}
  holdings [{code, name, qty, sellableQty, avgPrice, price, evalAmount, profit, profitRate}]
  truncated: true 이면 보유 종목이 많아 일부만 가져온 것입니다. 사용자에게 목록이 잘렸다고 알려 주세요.

POST /api/orders/buy, POST /api/orders/sell
본문: {"code": "005930", "qty": 10, "type": "market"}                 시장가
      {"code": "005930", "qty": 10, "type": "limit", "price": 75000}  지정가
      실제 주문은 같은 본문에 "confirm": true

GET  /api/conditions                → {"conditions": [{"seq": "0", "name": "급등주"}, ...]}
POST /api/conditions/{seq}/search   → {"seq", "items": [{code, name, price, change, changeRate(%), volume}], "truncated"}
조건검색은 영웅문4 에 저장한 조건식으로 지금 시점을 한 번 검색합니다 (실시간 감시는 하지 않음).
truncated: true 이면 결과가 많아 일부만 가져온 것입니다.
`;
}
