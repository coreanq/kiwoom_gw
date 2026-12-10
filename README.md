# kiwoom_gw — 키움 중계 서버

Muse(Meta 의 AI 에이전트)에서 여러 사람이 **각자 자기 키움 키**로 시세·잔고·매수·매도·조건검색을 하게 해 주는 중계 서버입니다.
고정 IP 가 있는 Oracle VM 에서 돌고, Cloudflare Tunnel 주소(`kiwoom-gw.<도메인>`)로 들어옵니다.

- 사용자 등록·권한·초대 링크·주문 기록: `/admin` (Cloudflare Access 로그인)
- 사용자는 일회용 초대 링크(`/invite/...`)를 직접 열어 키움 앱 키와 시크릿 키를 넣고, 화면에 한 번 나오는 **통합 키**(`접속 토큰.앱 키.시크릿 키`)를 Muse 의 보안 저장소에 넣습니다. 접속 토큰을 따로 다룰 일은 없습니다.
- Muse 용 사용법: 루트 주소 `/` (같은 내용이 `/guide` 에도 있음). 키움 REST API 신청부터 연결 확인까지 Muse 가 사용자에게 단계별로 안내하게 쓰여 있습니다.
- 영웅문S# 간편인증 화면 캡처: `/img/kiwoom-simple-auth-qr.png` (초대 화면과 사용법에서 씀, 파일은 `assets/`)
- 미리 만든 파이썬 클라이언트: `/kiwoom_gw.py` (Muse 가 API 호출 코드를 직접 짜지 않고 이 파일을 그대로 씁니다).
- API: `/api/me`, `/api/stocks/{code}`, `/api/balance`, `/api/orders/buy|sell`, `/api/conditions`, `/api/conditions/{seq}/search`

서버는 키움 키를 저장하지 않습니다. 초대 화면에서 통합 키를 만들 때 한 번 거치고(저장·기록 없음), 그 뒤로는 비밀 값이 요청마다 `Authorization: Bearer <접속 토큰>.<키움 앱 키>.<키움 시크릿 키>` 한 값으로만 옵니다 (Muse 는 요청 하나에 비밀 값을 하나만 실을 수 있음). 키움 토큰은 메모리에만 둡니다.

## 개발
```bash
npm ci
npm test        # node:test (Node 22.18+ / 24 에서 .ts 를 바로 실행)
npm run typecheck
npm run build   # dist/ (VM 에서는 Node 18.18 이상)
```

## 문서
- 설계: [docs/superpowers/specs/2026-12-09-kiwoom-gw-design.md](docs/superpowers/specs/2026-12-09-kiwoom-gw-design.md)
- 배포: [docs/deploy.md](docs/deploy.md)
