# Oracle VM 배포

VM 접속 방법은 `kiwoom_stock_info/docs/architecture.md` 와 같습니다 (`ssh -i <SSH 키> <사용자>@<VM_IP>`).
중계 서버는 VM 의 `127.0.0.1:8787` 에서만 듣고, 외부에서는 Cloudflare Tunnel 로만 들어옵니다. 포트를 열지 않습니다.

## 1. 로컬에서 빌드
```bash
npm ci
npm test
npm run build
```

## 2. VM 에 복사
```bash
ssh -i <SSH 키> <사용자>@<VM_IP> "mkdir -p ~/kiwoom-gw"
scp -i <SSH 키> -r dist scripts deploy package.json package-lock.json <사용자>@<VM_IP>:~/kiwoom-gw/
```

## 3. VM 에서 설치·실행
```bash
node -v                      # 18.18 이상이어야 합니다. 낮으면 Node 를 먼저 올리세요.
cd ~/kiwoom-gw
npm ci --omit=dev
cp deploy/ecosystem.config.cjs.example deploy/ecosystem.config.cjs
nano deploy/ecosystem.config.cjs   # PUBLIC_ORIGIN, SERVER_IP, ACCESS_* , ADMIN_EMAILS
pm2 start deploy/ecosystem.config.cjs
pm2 save
pm2 startup     # VM 재부팅 후 자동 시작. 한 번만 하면 되고, 출력된 sudo 명령을 그대로 실행합니다.
                # 같은 VM 의 다른 pm2 앱이 재부팅 뒤에도 살아난다면 이미 되어 있는 것입니다.
curl -s http://127.0.0.1:8787/health   # {"ok":true}
```
`ACCESS_*` 를 아직 모르면 비워 둔 채 시작해도 됩니다. 그동안 관리 페이지는 닫혀 있습니다(403).

## 4. 터널에 주소 추가
VM 에서 이미 쓰는 터널의 Public Hostname 에 하나 더 추가합니다.
- 호스트: `kiwoom-gw.<도메인>`
- 서비스: `http://localhost:8787`

그 터널에 이미 있는 다른 주소는 그대로 둡니다.

## 5. 관리 페이지를 Cloudflare Access 로 잠그기
1. Zero Trust 에서 Access 애플리케이션(Self-hosted)을 만듭니다.
   - 도메인 `kiwoom-gw.<도메인>`, 경로 `admin`
   - 정책: Allow, 포함 조건 = 운영자 이메일
   - **루트 `/`, `/api`, `/invite`, `/guide` 는 Access 에 넣지 않습니다** (피클과 초대받은 사람이 로그인 없이 써야 함)
2. 애플리케이션의 **Application Audience (AUD) 태그**와 팀 도메인(`<팀>.cloudflareaccess.com`)을
   `deploy/ecosystem.config.cjs` 의 `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` 에, 운영자 이메일을 `ADMIN_EMAILS` 에 넣습니다.
3. `pm2 restart kiwoom-gw`

확인:
- 브라우저로 `https://kiwoom-gw.<도메인>/admin` → Cloudflare 로그인 후 관리 화면.
- 시크릿 창에서 `https://kiwoom-gw.<도메인>/admin/users` 등 하위 경로도 로그인 화면이 나와야 합니다.
  (Access 경로 설정이 하위 경로를 덮지 못해도, 중계 서버가 JWT 를 다시 검사하므로 403 으로 막힙니다.)
- `curl -s https://kiwoom-gw.<도메인>/` 는 로그인 없이 사용법이 나와야 합니다.

## 6. 첫 사용자로 확인 (모의투자)
1. 관리 화면에서 사용자 추가 (모의투자, 권한 체크) → 초대 링크 만들기 → 링크 열어 토큰 받기.
2. 그 사용자의 키움 **모의투자** 앱 키에 VM IP(`SERVER_IP`) 등록.
3. VM 에서:
```bash
cd ~/kiwoom-gw
read -rsp 'GW_TOKEN: ' GW_TOKEN; echo; export GW_TOKEN
read -rsp 'KIWOOM_APP_KEY: ' KIWOOM_APP_KEY; echo; export KIWOOM_APP_KEY
read -rsp 'KIWOOM_SECRET_KEY: ' KIWOOM_SECRET_KEY; echo; export KIWOOM_SECRET_KEY
node scripts/smoke.mjs                 # 조회 + 주문 미리보기 (주문 안 나감)
node scripts/smoke.mjs --mock-order    # 모의투자 계정이면 1주 시장가 매수까지
unset GW_TOKEN KIWOOM_APP_KEY KIWOOM_SECRET_KEY
```

## 데이터
- `~/kiwoom-gw/data/users.json`: 사용자, 권한, 토큰 해시, 키 지문
- `~/kiwoom-gw/data/orders.jsonl`: 주문 기록
- 둘 다 권한 600 으로 만들어집니다. 백업해 두세요. 키움 키·토큰 원문은 어디에도 저장되지 않습니다.

## 업데이트
2번(복사) → VM 에서 `npm ci --omit=dev && pm2 restart kiwoom-gw`
