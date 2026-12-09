# kiwoom_bots — 키움 중계 서버

피클(AI 에이전트 앱)에서 여러 사람이 **각자 자기 키움 키**로 시세·잔고·매수·매도·조건검색을 하게 해 주는 중계 서버입니다.
고정 IP 가 있는 Oracle VM 에서 돌고, Cloudflare Tunnel 주소(`kiwoom-gw.<도메인>`)로 들어옵니다.

- 사용자 등록·권한·초대 링크·주문 기록: `/admin` (Cloudflare Access 로그인)
- 사용자는 일회용 초대 링크(`/invite/...`)로 접속 토큰을 받아 피클에 넣습니다.
- 피클 AI 용 사용법: 루트 주소 `/` (같은 내용이 `/guide` 에도 있음). AI 는 도메인만 알면 여기서 읽습니다.
- API: `/api/me`, `/api/stocks/{code}`, `/api/balance`, `/api/orders/buy|sell`, `/api/conditions`, `/api/conditions/{seq}/search`

서버에는 키움 키가 없습니다. 키는 요청 헤더로만 오고, 토큰은 메모리에만 둡니다.

## 개발
```bash
npm ci
npm test        # node:test (Node 22.18+ / 24 에서 .ts 를 바로 실행)
npm run typecheck
npm run build   # dist/ (VM 에서는 Node 18.18 이상)
```

## 문서
- 설계: [docs/superpowers/specs/2026-12-09-kiwoom-bots-design.md](docs/superpowers/specs/2026-12-09-kiwoom-bots-design.md)
- 배포: [docs/deploy.md](docs/deploy.md)
