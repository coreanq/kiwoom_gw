# Oracle VM 배포

중계 서버는 VM 의 `127.0.0.1:8787` 에서만 듣고, 외부에서는 Cloudflare Tunnel 로만 들어옵니다.
VM 에는 인터넷에서 들어오는 포트가 없습니다. SSH(22번)도 VM 서브넷 안(Bastion)에서만 열려 있어서,
VM 작업은 **OCI Cloud Shell → Bastion → VM** 으로만 합니다.

| 어디서 | 하는 일 | 파일 |
|---|---|---|
| PC | 시험·빌드 후 묶음 만들기 | `deploy/pack.sh` → `release/kiwoom-gw.tgz` |
| Cloud Shell | 묶음을 VM 으로 보내고 설치 시작 | `deploy/cloudshell-deploy.sh` |
| VM | 설치, 다시 시작, 확인, 실패하면 이전 버전으로 되돌리기 | `deploy/vm-install.sh` (묶음 안에 들어 있음) |

## 1. VM 접속 (Cloud Shell)
OCI 콘솔 오른쪽 위의 Cloud Shell 을 엽니다. Cloud Shell 에는 다음이 있습니다.
- `~/.ssh/id_kiwoom_gw_cloudshell`: VM 에 등록된 Cloud Shell 전용 RSA 키. 개인키는 Cloud Shell 밖으로 꺼내지 않습니다.
  Cloud Shell 은 FIPS 모드라 ed25519 키를 쓰지 못합니다.
- `~/kiwoom_vm.sh`: Bastion 에 포트 전달 세션을 열고(3시간 동안 다시 씀) VM 에 접속합니다.

```bash
bash ~/kiwoom_vm.sh                                  # VM 셸 열기
bash ~/kiwoom_vm.sh '. ~/.nvm/nvm.sh; pm2 ls'        # 명령 하나 실행 (이때는 nvm 을 직접 불러야 node·pm2 가 잡힘)
```

`~/kiwoom_vm.sh` 를 다시 만들어야 하면 아래 내용으로 만듭니다 (`<...>` 는 OCI 콘솔에서 확인).
```bash
#!/bin/bash
set -euo pipefail
BASTION_ID='<Bastion OCID>'
BH='host.bastion.<리전>.oci.oraclecloud.com'
VM_PRIV='<VM 사설 IP>'
C=~/.ssh/id_kiwoom_gw_cloudshell
SID=$(oci bastion session list --bastion-id "$BASTION_ID" --display-name kiwoomgwpf --session-lifecycle-state ACTIVE --all --query 'data[0].id' --raw-output 2>/dev/null || true)
if [ -z "$SID" ] || [ "$SID" = "null" ]; then
  SID=$(oci bastion session create-port-forwarding --bastion-id "$BASTION_ID" --ssh-public-key-file "$C.pub" \
    --target-private-ip "$VM_PRIV" --target-port 22 --session-ttl 10800 --display-name kiwoomgwpf --query 'data.id' --raw-output)
  until [ "$(oci bastion session get --session-id "$SID" --query 'data."lifecycle-state"' --raw-output)" = "ACTIVE" ]; do sleep 6; done
  sleep 5
fi
exec ssh -i "$C" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \
  -o "ProxyCommand=ssh -i $C -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -W %h:%p -p 22 $SID@$BH" \
  "ubuntu@$VM_PRIV" "$@"
```

### Cloud Shell 키를 잃었을 때
Cloud Shell 홈 폴더는 오래(약 6개월) 쓰지 않으면 지워질 수 있습니다. 그러면 키도 사라지므로 이렇게 다시 등록합니다.
1. OCI 콘솔 → 인스턴스 → Oracle Cloud Agent 에서 **Bastion 플러그인**을 켭니다.
2. Cloud Shell 에서 새 RSA 키(`ssh-keygen -t rsa -b 4096 -f ~/.ssh/id_kiwoom_gw_cloudshell`)와 **임시** RSA 키를 따로 만듭니다.
3. 임시 키로 Bastion 에 **관리형 SSH 세션**을 열고, 그 세션으로 VM 에 들어가 새 키의 공개키를 `~/.ssh/authorized_keys` 에 한 줄 추가합니다.
   관리형 세션은 플러그인이 세션 키를 VM 에 잠깐 넣었다가 세션이 끝나면 지웁니다. 그래서 오래 쓸 키로는 관리형 세션을 열지 않습니다.
4. 세션을 지우고 Bastion 플러그인을 다시 끕니다. 위의 `~/kiwoom_vm.sh` 로 접속되는지 확인합니다.

## 2. 묶음 만들기 (PC)
```bash
bash deploy/pack.sh      # Git Bash 에서. 타입 검사, 시험, 빌드 후 release/kiwoom-gw.tgz 를 만듭니다
```
묶음의 `VERSION` 에 커밋 번호가 찍힙니다. 커밋하지 않은 변경이 있으면 `-dirty` 가 붙습니다.

## 3. 배포 (Cloud Shell)
1. Cloud Shell 메뉴의 **Upload** 로 `release/kiwoom-gw.tgz` 를 올립니다.
   처음에는 `deploy/cloudshell-deploy.sh` 도 올립니다 (Cloud Shell 홈에 남으니 다음부터는 묶음만).
   예전 묶음이 있으면 먼저 `rm ~/kiwoom-gw.tgz` 로 지운 뒤 올립니다.
2. 처음 한 번은 주소와 VM 공인 IP 를 함께 줍니다. 설정 파일(`deploy/ecosystem.config.cjs`)을 이 값으로 만들고, 관리 페이지 값은 비워 둡니다.
   ```bash
   PUBLIC_ORIGIN=https://kiwoom-gw.<도메인> SERVER_IP=<VM 공인 IP> bash ~/cloudshell-deploy.sh
   ```
   그 뒤에는 `bash ~/cloudshell-deploy.sh` 만 실행합니다.
3. 스크립트가 하는 일:
   - 묶음을 VM 으로 보내고, 받은 파일의 sha256 이 같은지 확인합니다.
   - VM 에서 `npm ci --omit=dev` 를 하고 pm2 로 다시 시작합니다.
   - 다음을 확인합니다:
     - `/health` 가 응답함
     - `/` 가 200 을 줌
     - 토큰 없는 `/api/me` 가 401 을 줌
     - 로그인 없는 `/admin` 이 403 을 줌
     - `127.0.0.1:8787` 에서만 듣고 있음
   - 확인에 실패하면 직전 묶음으로 되돌립니다.
   - 마지막에 pm2 부팅 자동 시작 여부와 VM 메모리를 보여 줍니다.
4. 결과에서 "부팅 때 자동 시작" 이 `enabled` 가 아니면, VM 셸에서 `pm2 startup` 을 실행하고 출력된 `sudo ...` 명령을 그대로 실행합니다.

VM 폴더:
```
~/kiwoom-gw/
  dist/ assets/ node_modules/ package.json package-lock.json scripts/ VERSION   배포 때마다 바뀜
  deploy/ecosystem.config.cjs   설정. 처음 배포 때 만들어지고, 그 뒤 배포는 건드리지 않음
  data/                         운영 데이터. 배포가 건드리지 않음
  releases/current.tgz          지금 묶음 (previous.tgz 는 직전 묶음)
```

## 4. 터널에 주소 추가 (Cloudflare 대시보드)
1. 먼저 Cloudflare 감사 로그(Manage Account → Audit Log)에서 모르는 변경이 없는지 봅니다
   (설계 문서의 "터널 유지 결정" 참고).
2. VM 의 cloudflared 는 토큰 방식이라 주소는 VM 파일이 아니라 대시보드에서 추가합니다:
   Zero Trust → Networks → Tunnels → VM 의 터널 → Public Hostname → Add
   - 호스트: `kiwoom-gw.<도메인>`
   - 서비스: `http://127.0.0.1:8787` (`localhost` 는 IPv6 `::1` 로 갈 수 있는데, 중계 서버는 IPv4 127.0.0.1 에서만 들음)

   그 터널에 이미 있는 다른 주소는 그대로 둡니다.
3. 확인: `curl -s https://kiwoom-gw.<도메인>/health` → `{"ok":true}`

## 5. 관리 페이지를 Cloudflare Access 로 잠그기
1. Zero Trust 에서 Access 애플리케이션(Self-hosted)을 만듭니다.
   - 도메인 `kiwoom-gw.<도메인>`, 경로 `admin`
   - 정책: Allow, 포함 조건 = 운영자 이메일
   - **루트 `/`, `/api`, `/l`, `/invite`, `/guide`, `/stock_openapi_gw.py`, `/img`, `/health`, `/apply`, `/recover`, `/privacy` 는 Access 에 넣지 않습니다** (AI 에이전트와 신청자·초대받은 사람이 로그인 없이 써야 함)
2. VM 의 설정 파일에 값을 넣고 다시 시작합니다.
   ```bash
   bash ~/kiwoom_vm.sh
   nano ~/kiwoom-gw/deploy/ecosystem.config.cjs   # ACCESS_TEAM_DOMAIN(<팀>.cloudflareaccess.com), ACCESS_AUD(AUD 태그), ADMIN_EMAILS
   bash ~/kiwoom-gw/deploy/vm-install.sh restart  # 설정 파일을 다시 읽어 시작하고 확인
   ```
   이름으로 `pm2 restart kiwoom-gw` 를 하면 바뀐 설정을 읽지 않을 수 있으니 위 명령을 씁니다.

확인:
- 브라우저로 `https://kiwoom-gw.<도메인>/admin` → Cloudflare 로그인 후 관리 화면.
- 시크릿 창에서 `https://kiwoom-gw.<도메인>/admin/users` 등 하위 경로도 로그인 화면이 나와야 합니다.
  (Access 경로 설정이 하위 경로를 덮지 못해도, 중계 서버가 JWT 를 다시 검사하므로 403 으로 막힙니다.)
- `curl -s https://kiwoom-gw.<도메인>/` 는 로그인 없이 사용법이 나와야 합니다.

## 6. 첫 사용자로 확인 (키움증권 모의투자)
`scripts/smoke.mjs` 는 키움증권 전용입니다 (키움 앱 키·시크릿 키로 요청합니다). 토스증권 사용자는 아래 "토스를 켜는 빌드" 의 확인 목록대로 확인합니다.
1. 관리 화면에서 사용자 추가 (키움증권, 모의투자, 권한 체크) → 초대 링크 만들기 → 링크 열어 토큰 받기.
2. 그 사용자의 키움 **모의투자** 앱 키에 VM 공인 IP(`SERVER_IP`) 등록.
3. Cloud Shell 에서 `bash ~/kiwoom_vm.sh` 로 VM 셸을 열고:
```bash
cd ~/kiwoom-gw
(
read -rsp 'GW_TOKEN: ' GW_TOKEN; echo; export GW_TOKEN
read -rsp 'KIWOOM_APP_KEY: ' KIWOOM_APP_KEY; echo; export KIWOOM_APP_KEY
read -rsp 'KIWOOM_SECRET_KEY: ' KIWOOM_SECRET_KEY; echo; export KIWOOM_SECRET_KEY
node scripts/smoke.mjs                 # 조회 + 주문 미리보기 (주문 안 나감)
node scripts/smoke.mjs --mock-order    # 모의투자 계정이면 1주 시장가 매수까지
)
```
괄호까지 함께 붙여 넣습니다: 키가 이 셸에 남지 않아, 나중에 실행하는 pm2 가 키를 제 목록 파일에 적지 않습니다.

## 7. 첫 배포 (공개 신청이 들어간 빌드)
이 빌드부터 모든 사용자는 고지 동의 기록이 있어야 `/api` 를 쓰고, 키움 키 하나는 사용자 한 명에게만 묶입니다.
예전 사용자는 옮기지 않습니다 (동의 기록이 없어 `/api` 가 403 으로 거절됩니다). 그래서 **이 빌드를 처음 배포한 직후 `data/users.json` 을 지우고**, 운영자 본인 계정도 다시 만듭니다.
지우지 않고 두면, 예전 빌드에서 이미 같은 키를 묶은 사용자들은 (동의만 하면) 그대로 쓰게 됩니다. 키 하나에 사용자 한 명 규칙은 키를 처음 묶을 때만 보기 때문입니다. 이것도 지우는 이유입니다.

배포 순서:
1. 새 빌드를 올리기 전에 **데이터를 반드시 백업**합니다 (아래 "데이터"). 배포가 되돌아갈 때 이 백업이 필요합니다.
2. 새 설정 항목은 VM 의 `deploy/ecosystem.config.cjs` 에 직접 넣습니다. 이 파일은 배포가 건드리지 않습니다 (`deploy/ecosystem.config.cjs.example` 의 새 항목과 아래 8절 참고. 공개 신청을 열 때까지 비워 두어도 서버는 뜹니다).
3. `data/users.json` 이 아직 있는 채로 먼저 배포합니다 (`bash ~/cloudshell-deploy.sh`). 새 빌드는 예전 파일을 읽고, 그 사용자들은 동의 기록이 없어 403 을 받을 뿐입니다.
   다만 새 빌드는 처음 읽을 때 파일을 새 모양으로 바꿔 씁니다 (쓰지 않은 예전 초대는 새 링크 목록으로 옮겨, 예전 빌드는 그 초대를 찾지 못합니다). 그래서 확인에 실패해 직전 묶음으로 되돌아가면 1번의 백업으로 `data/users.json` 을 되돌립니다.
4. 배포가 끝나면 `data/users.json` 을 지우고 다시 시작합니다 (명령 하나). 도는 서버가 메모리의 사용자를 파일에 다시 써 넣지 못하게 먼저 멈춥니다.
   ```bash
   bash ~/kiwoom_vm.sh '. ~/.nvm/nvm.sh; pm2 stop kiwoom-gw && rm -f ~/kiwoom-gw/data/users.json && pm2 restart kiwoom-gw'
   ```
5. 운영자 본인 계정을 다시 만듭니다: `/admin` 에서 사용자 추가 → 초대 링크 만들기 → 링크를 브라우저로 직접 열어 키움 키를 넣고 고지에 동의 → 나온 통합 키를 AI 에이전트(Muse, Grok Bot 등)에 다시 넣습니다. 예전 통합 키는 더 쓸 수 없습니다.

## 8. 공개 신청 열기 (운영자 설정)
공개 신청(`/apply`)은 아래 조건이 모두 갖춰지고 운영자가 스위치를 켠 뒤에만 열립니다. 순서대로 하세요.
**비밀값(API 토큰, 시크릿 키)은 VM 의 pm2 설정(`deploy/ecosystem.config.cjs`)에만 넣고, 그 값을 저장소나 채팅, 이 문서에 적지 않습니다.**

1. **보내는 도메인 등록**: Cloudflare 대시보드의 Email Sending 에서 메일을 보낼 도메인(`<도메인>`)을 추가합니다.
   화면에 나오는 SPF, DKIM DNS 레코드를 도메인에 넣고(도메인 DNS 가 Cloudflare 에 있으면 버튼 하나로 들어갑니다) 검증이 끝날 때까지 기다립니다. 화면 이름은 바뀔 수 있습니다.
2. **API 토큰**: Email Sending 권한만 가진 API 토큰을 만들고, 계정 ID 와 함께 pm2 설정에 넣습니다:
   `EMAIL_ACCOUNT_ID`, `EMAIL_API_TOKEN`, `EMAIL_FROM` (예: `no-reply@<도메인>`, 1번에서 등록한 도메인의 주소).
3. **Turnstile**: Cloudflare 대시보드에서 위젯을 만들고, 호스트 이름에 이 서버의 호스트(`kiwoom-gw.<도메인>`)를 넣습니다.
   사이트 키와 시크릿 키를 `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` 에 넣습니다.
4. **문의처**: `OPERATOR_CONTACT` 에 사용자가 문의할 주소(예: `support@<도메인>`)를 넣습니다. 이 주소는 `/privacy` 에 보이고 보내는 메일의 답장 주소가 됩니다.
   Cloudflare Email Routing 으로 그 주소가 실제로 메일을 받게 하세요 (받을 주소를 등록하고 확인 메일을 눌러 인증). 답장이 이 주소로 오니 받을 수 없으면 신청자가 막힙니다.
5. **다시 시작**: `bash ~/kiwoom-gw/deploy/vm-install.sh restart` 로 설정을 다시 읽어 시작합니다. 그다음 `/admin` 의 "신청 받기" 표에서 키움증권 줄에 "빠진 것: 스위치" 만 남아 있어야 합니다.
   다른 항목(메일 발송 설정, Turnstile 설정, OPERATOR_CONTACT)이 보이면 값을 다시 확인합니다.
6. **스위치 켜기**: `/admin` 에서 "신청 받기 켜기" 를 누릅니다.

공개 주소를 알리기 전에 확인할 것 (스위치가 꺼져 있으면 `/apply` 는 닫혀 있으니 6번 직후에 합니다. 하나라도 이상하면 "신청 받기 끄기"):
- 실제 브라우저로 `https://kiwoom-gw.<도메인>/apply` 를 열어 Turnstile 위젯이 그려지는지 봅니다 (이 화면만 Turnstile 용 CSP 예외가 있어서, 안 그려지면 CSP 나 호스트 이름 설정을 의심합니다).
- `src/notice.ts` 의 책임 고지와 개인정보 문구를 읽고, 문의처와 보유 기간이 실제 운영과 맞는지 봅니다.
- 본인 메일 주소로 시험 신청을 보내 봅니다: 확인 메일이 오고, 링크로 확인하면 `/admin` 의 신청 목록에 나타나는지, 승인하면 초대 메일이 오는지 봅니다. 시험이 끝나면 그 신청을 거절하거나, 사용자가 생겼다면 삭제합니다.
- `/privacy` 가 로그인 없이 열리고 문의처 주소가 보이는지, 그 주소로 보낸 메일이 도착하는지 봅니다.

## 키 다툼 (운영자)
증권사 키 하나는 사용자 한 명에게만 묶입니다 (키움증권은 앱 키, 토스증권은 client_id 로 봅니다). 다른 사용자에게 이미 묶인 키로 처음 요청하면, 증권사가 그 키를 확인한 뒤
"이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요." (토스증권은 "이 토스증권 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요.") 와 함께 403 으로 거절하고, 아무도 멈추지 않습니다 (초대·재발급 링크 화면도 같은 문구로 거절합니다).
본인 키라는 문의가 오면 누가 맞는지 확인한 뒤, 잘못 가진 사용자를 **삭제**하거나 **정지한 뒤 키 묶음 해제**합니다. 그러면 진짜 주인의 다음 요청에서 키가 묶입니다.
**키 묶음 해제만 하면** 잘못 가진 사용자의 다음 요청이 그 키를 다시 묶습니다 (키 묶음 해제는 본인이 키를 바꿨을 때 쓰는 기능입니다).
계좌는 검사하지 않습니다. 한 계좌에서 키를 두 개 발급받아 두 사람이 등록하면 알아채지 못합니다.
토스증권은 키 하나에 접근 토큰 하나만 살아 있어, 같은 키를 다른 프로그램에서도 쓰면 서로 접속이 끊깁니다. 토스증권 사용자가 접속이 자꾸 끊긴다고 하면 그 키를 다른 곳에서 쓰고 있지 않은지 먼저 묻습니다.

## 데이터
- `~/kiwoom-gw/data/users.json`: 사용자(증권사 포함), 권한, 토큰 해시, 키 지문, 동의 기록, 신청과 링크, 신청 스위치
- `~/kiwoom-gw/data/orders.jsonl`: 주문 기록 (메일 주소 포함). 서버가 시작할 때와 하루마다 1년 지난 줄을 지웁니다
- `~/kiwoom-gw/data/mail.json`: 메일 발송 횟수 (예산 계산용)
- `~/kiwoom-gw/data/stock-names.json`: 종목코드와 종목명. 사용자의 현재가·종목 검색·잔고 응답에 있던 것을 적어 둔 것이고, 주문 기록의 종목명에 씁니다. 사용자 정보는 없고, 지워도 다시 쌓입니다
- 모두 권한 600 으로 만들어집니다. 증권사 키·토큰 원문과 계좌번호 원문은 어디에도 저장되지 않습니다 (토스증권 접근 토큰과 계좌 목록은 메모리에만 둡니다).
- 백업 (Cloud Shell 에서): `bash ~/kiwoom_vm.sh 'tar czf - -C ~/kiwoom-gw data' > ~/kiwoom-gw-data-$(date +%F).tgz`
- 비밀값(메일 API 토큰, Turnstile 시크릿 키)은 `data` 백업에 들어 있지 않습니다 (pm2 설정에 있음). 설정 파일도 따로 보관하세요.

## 업데이트
1. **백업**: 업데이트 전에 `data/users.json` 과 `data` 의 다른 파일(`orders.jsonl`, `mail.json`)을 위 "데이터" 의 명령으로 백업합니다.
2. PC: `bash deploy/pack.sh`
3. 새 설정 항목이 생긴 빌드면 배포하기 전에 VM 의 `deploy/ecosystem.config.cjs` 를 운영자가 직접 고칩니다 (위 7절). 토스를 켜는 빌드는 아무것도 넣지 않으면 토스증권이 켜져 `/` 와 `/guide` 가 모든 사용자에게 두 증권사 사용법을 보여 줍니다 (저장된 키움 통합 키는 그대로 쓰고, 운영자가 토스증권 사용자를 만들거나 토스 신청을 열기 전에는 토스증권 사용자가 생기지 않습니다). 아직 키움증권만 쓰려면 이때 `TOSS_ENABLED: '0'` 을 넣습니다 (아래 "토스를 켜는 빌드").
4. Cloud Shell: `rm ~/kiwoom-gw.tgz` → 새 `release/kiwoom-gw.tgz` 업로드 → `bash ~/cloudshell-deploy.sh`

확인에 실패하면 직전 묶음으로 자동으로 되돌립니다. 되돌린 뒤 데이터도 되돌려야 하면 1번의 백업으로 복원합니다.

### 증권사 필드가 생긴 빌드
이 빌드부터 `data/users.json` 의 사용자와 신청마다 `broker`(증권사)가 붙습니다. 처음 시작할 때 서버가 스스로 써 넣고, 예전 사용자는 모두 `kiwoom` 이 됩니다. 따로 할 일은 없습니다.
이전 빌드로 되돌려도 키움 사용자는 그대로 쓸 수 있습니다 (이전 빌드는 사용자의 이 필드를 읽을 때 버리고, 신청에 남은 것은 쓰지 않습니다). `data/orders.jsonl` 의 새 줄에도 `broker` 가 붙는데, 이전 빌드는 이 값을 쓰지 않습니다.

### 토스를 켜는 빌드
이 빌드부터 중계 서버가 토스증권을 등록합니다. **설정하지 않으면 토스증권이 켜집니다.** 시작 로그에 등록한 증권사 이름이 나옵니다 (`등록한 증권사: 키움증권, 토스증권`).

| 이름 | 내용 |
|---|---|
| `TOSS_ENABLED` | 없거나 비었거나 `1` 이면 토스증권을 켜고, `0` 이면 끕니다 |
| `TOSS_REST` | 토스증권 Open API 주소. 비우면 `https://openapi.tossinvest.com` |

`TOSS_ENABLED` 에 그 밖의 값(`false`, `off` 등)을 넣으면 서버가 시작하지 않아 배포 확인에 실패하고 직전 묶음으로 되돌아갑니다. 직전 묶음도 이 설정을 읽는 빌드면 그 묶음도 시작하지 않으니, 값을 고쳐 다시 배포합니다. `vm-install.sh restart` 로 설정만 다시 읽을 때는 되돌리지 않고 로그만 보여 주니, 값을 고쳐 다시 실행합니다.
값은 운영자가 VM 의 `deploy/ecosystem.config.cjs` 에 직접 넣습니다 (배포는 이 파일을 건드리지 않아, 예전 설정 파일에는 이 두 줄이 없고 그래서 토스증권이 켜집니다).

토스증권이 켜지면 키움증권 사용자에게는 이렇게 됩니다.
- `/` 와 `/guide` 는 모든 사용자에게 두 증권사 사용법을 보여 줍니다. 모든 키움증권 사용자의 에이전트가 이 사용법을 읽습니다.
- 저장된 키움 통합 키는 그대로 씁니다. 사용법이 에이전트에게 저장된 통합 키가 있으면 증권사를 묻지 말라고 하므로, 이미 연결된 에이전트는 증권사를 묻지 않습니다.
- 운영자가 `/admin` 에서 토스증권 사용자를 추가하거나("사용자 추가 (토스증권)"), 사용자를 토스증권으로 바꾸거나("증권사 바꾸기"), 토스 신청을 열기 전("토스 신청 받기 켜기", 기본 꺼짐)에는 토스증권 사용자가 생기지 않습니다. 토스 신청이 꺼져 있으면 신청서의 "신청할 증권사" 에 토스증권이 "지금은 신청을 받지 않습니다" 로 나오고 고를 수 없습니다 (키움증권 신청서).
- 화면의 제목은 "중계 서버" 가 됩니다 (토스증권을 끄면 예전처럼 "키움 중계 서버"). 신청서는 맨 위의 "신청할 증권사" 에서, 키 넣는 화면·계좌 고르기·고지 확인·신청 접수·통합 키 화면은 맨 위의 표시("증권사: 키움증권")로 어느 증권사의 화면인지 보여 줍니다. 메일은 그 사용자의 증권사 이름을 씁니다 ("키움 중계 서버", "토스 중계 서버").
- 관리 화면의 사용자는 증권사별 구역으로 나뉘고, 사용자는 증권사마다 표 하나에 한 줄씩 나옵니다. 그 줄의 "주문 기록 N건" 을 누르면 그 사용자의 주문 기록만 봅니다. 초대 링크와 정지는 줄의 관리 칸에 있고, 동의·재발급 메일, 키 묶음 해제, 삭제, "증권사 바꾸기" 는 "더 보기" 에 접혀 있습니다. 신청 받기와 신청 목록도 표입니다.

이 모두를 미루려면 배포 전에 VM 의 pm2 설정에 `TOSS_ENABLED: '0'` 을 넣으면 됩니다. 그러면 사용법과 신청서는 키움증권만의 것이고, `/recover`, `/privacy`, `/admin` 의 제목은 "키움 중계 서버" 그대로입니다. 관리 화면의 "신청 받기" 표에는 토스증권 줄과 그 설명이 그대로 나오고 토스증권 줄은 "받지 않음" 이고 그 이유에 "토스증권 연결 없음" 이 들어가지만, "토스 신청 받기 켜기" 버튼과 "사용자 추가 (토스증권)" 칸은 없습니다 (토스 신청 스위치를 켜 둔 채 끈 서버에는 "토스 신청 받기 끄기" 버튼만 나옵니다). 이미 토스증권 사용자가 있는 서버에서 끄면 그 사용자의 `/api` 요청은 "이 계정의 증권사는 이 서버에서 쓸 수 없습니다" (403) 로 막히고 토스증권으로는 아무것도 보내지 않습니다.
나중에 토스증권을 켜려면 VM 의 `deploy/ecosystem.config.cjs` 에서 `TOSS_ENABLED: '1'` 로 바꾸고 `bash ~/kiwoom-gw/deploy/vm-install.sh restart` 로 설정을 다시 읽어 시작합니다 (위 5절처럼, 이름으로 `pm2 restart kiwoom-gw` 를 하면 바뀐 설정을 읽지 않을 수 있습니다). 그다음 같은 VM 셸에서 `pm2 logs kiwoom-gw --lines 30 --nostream` 으로 시작 로그를 보고, 가장 최근의 `[kiwoom-gw] 등록한 증권사: …` 줄이 `등록한 증권사: 키움증권, 토스증권` 인지 확인합니다 (`키움증권` 만 있으면 토스증권은 아직 꺼져 있습니다).

토스 신청과 다른 사람의 토스증권 사용은 운영자가 판단합니다.
- 토스증권 공개 신청은 기본으로 닫혀 있습니다. 토스증권 Open API 이용 정책에 "제 3자에게 배포하는 행위는 엄격히 금지" 한다는 내용이 있기 때문입니다.
- "토스 신청 받기 켜기" 를 누르거나, 다른 사람을 토스증권 사용자로 추가하거나("사용자 추가 (토스증권)"), 다른 사람을 토스증권으로 바꾸기 전에, 그것이 이 정책에 맞는지 운영자가 직접 판단해야 합니다. 이 문서는 그것이 허용된다고 말하지 않습니다.
- 토스 신청은 공개 신청이 열려 있고(위 8절), 토스증권이 켜져 있고, "토스 신청 받기 켜기" 를 눌렀을 때만 열립니다. 꺼도 이미 들어온 토스증권 신청은 승인할 수 있습니다.

토스증권 사용자를 처음 연결할 때 (운영자 본인 계정으로):
- `/admin` 의 "사용자 추가 (토스증권)" 칸에서 확인에 쓸 토스증권 사용자를 새로 만듭니다. 권한은 종목정보와 잔고만 미리 체크되어 있으니 매수와 매도도 체크합니다 (빠지면 아래 4번, 5번의 주문이 403 으로 막힙니다). 운영자 본인의 키움증권 사용자는 증권사 바꾸기로 바꾸지 않습니다. 만든 사용자 줄의 "초대 링크 만들기" 로 초대 링크를 만듭니다.
- 토스증권 WTS 의 설정 > Open API 에서 client_id 와 client_secret 을 받고, 같은 메뉴의 허용 IP 관리 에 이 서버의 IP(`SERVER_IP`)를 넣습니다. 국내 주식 주문에는 투자자지시 거래소 통합(SOR) 설정이 필요합니다.
- 키는 초대 화면에만 넣고 채팅이나 이 문서에 적지 않습니다. 나온 통합 키는 AI 에이전트의 보안 입력 화면에 넣습니다.
- **토스증권에는 모의투자가 없어 아래 주문은 실제 돈으로 나갑니다.** 미리보기를 보고 승인한 것만 나갑니다.

통합 키를 넣은 에이전트에게 아래를 차례로 실행하게 합니다 (`python3 stock_openapi_gw.py <명령>`).
1. `me`: brokerName 이 토스증권, mode 가 real 이고 accounts 에 계좌번호가 나오는지 봅니다.
2. `stock 005930`: 시세가 나오는지 봅니다.
3. `balance`: 잔고가 나오는지 봅니다.
4. 1주 지정가 매수를 바로 체결되지 않을 가격(현재가보다 충분히 낮지만 그날 가격 제한 폭 안의 값)으로 넣고, `orders` 에 보이면 `cancel` 로 취소합니다. 취소 결과에 새 주문번호(orderNo)와 원래 주문번호(originalOrderNo)가 함께 오고, 원래 주문번호의 `order-status` 가 canceled 인지 봅니다.
5. 장중에 1주 체결: 장이 열린 시간에 1주 시장가 매수가 filled 로 답하고 `fills` 에 나오는지 봅니다 (장이 닫혔을 때 넣은 시장가 주문은 곧바로 체결되지 않아 이 확인이 되지 않습니다. 산 1주는 원하면 같은 방식으로 팝니다).

아직 실제 토스증권에서 확인하지 않은 것도 이때 봅니다.
- 주말이나 휴일에 `index 001` 이 어떤 값을 주는지 (open, high, low, change).
- 주문번호(orderNo)가 어떤 모양인지, 그 값 그대로 `order-status` 와 `cancel` 에 쓸 수 있는지.
- 정정이 받아들여진 뒤 새 주문번호의 체결 조회(`order-status`, `fills`)가 원래 주문의 체결을 다시 세지 않는지 (정정은 체결이 없는 주문만 받지만, 정정 요청과 거의 같은 때 체결이 나는 경우).
- 다른 계좌의 주문번호로 `order-status` 를 부르면 notFound 가 나오는지.
- **일부만 체결되고 나머지가 아직 대기 중인 주문이 `order-status` 에서 "partial" 에 remainingQty 0 으로 나오지 않는지. 다른 사람이 이 서버로 토스증권을 쓰기 전에 꼭 봅니다.** 일부만 체결되는 지정가 주문을 넣고, 나머지가 아직 대기 중일 때 `order-status` 와 토스증권 앱을 견줍니다. 앱에서는 아직 대기 중인데 remainingQty 가 0 이면, 중계 서버가 대기 중인 주문을 일부만 체결되고 끝난 주문으로 보여 주는 것입니다 (사용법은 이런 주문에 cancel 을 권하지 말고, 체결되지 않은 수량을 새로 주문하기 전에 토스증권 앱에서 확인받으라고 합니다).
- 정정(modify)의 수량(토스에 보내는 `quantity`)이 정정 후 주문 전체 수량인지, 새로 남길 수량인지. 중계 서버는 체결이 없는 주문만 정정하니, 체결이 없는 주문(위 4번처럼 바로 체결되지 않을 가격의 지정가 주문)을 수량을 바꿔 정정하고, 새 주문번호(orderNo)의 `order-status` 와 토스증권 앱에서 주문 수량이 정정할 때 넣은 수량인지 봅니다. 본 뒤에는 새 주문번호로 취소합니다.
- 토스가 취소·정정 요청을 거부했을 때 남는 기록(CANCEL_REJECTED, REPLACE_REJECTED)에 체결이 적혀 오는지. 중계 서버는 이 기록을 `order-status` 에서 `rejected`, `filledQty: null` 로 보여 주고 `fills` 에 세지 않습니다. 그런 기록이 생기면 토스증권 앱에서 그 요청과 원래 주문의 체결을 보고, 원래 주문번호의 `order-status` 와 `fills` 가 앱과 같은 체결을 보여 주는지 봅니다.

키움증권 계정으로도 장중에 한 번 봅니다 (토스증권 값을 키움증권의 뜻에 맞춰 두었는데, 키움증권의 뜻을 실제로 확인하지 않았습니다). 운영자 본인의 키움증권 사용자를 넣은 에이전트로 봅니다.
- 키움증권: 분봉의 time 이 봉이 시작한 시각인지. 장이 열린 뒤 30분 안에 `chart 005930 minute 1` 을 불러, time(YYYYMMDDHHMMSS)의 시각 부분이 090000 인 봉이 있는지(봉이 시작한 시각), 9시 뒤 첫 봉이 090100 인지(봉이 끝난 시각) 봅니다. 중계 서버는 토스증권 종목 1분봉을 60초 앞당겨 봉이 시작한 시각으로 줍니다.
- 키움증권: `balance` 의 손익(profit)이 수수료·세금을 뺀 값인지. 보유 종목이 있는 계좌에서 `balance` 를 불러 totals 의 profit 이 evaluation - purchase 와 같은지(빼기 전 값), 그보다 작은지(뺀 값) 봅니다. 중계 서버는 토스증권 손익을 수수료·세금을 뺀 값으로 줍니다.

되돌리기: 확인에 실패해 이 빌드 전의 묶음으로 되돌아가도 키움증권 사용자는 그대로 씁니다. 이전 빌드에 토스증권이 없으면 토스증권 사용자는 `broker` 가 `toss` 인 채로 남고, `/api` 요청은 키를 보기 전에 "이 계정의 증권사는 이 서버에서 쓸 수 없습니다" (403) 로 막힙니다. 토스증권으로 나가는 주문도 없습니다.
이전 빌드는 토스 신청 스위치(`tossApplyOpen`)를 지우므로, 다시 이 빌드를 올리면 토스 신청은 꺼진 채로 시작합니다. 토스증권 사용자의 통합 키와 키 지문은 남아 있어 다시 올리면 그대로 씁니다.
토스증권 사용자가 생긴 뒤에는 "증권사 필드가 생긴 빌드" 보다 예전 빌드로 손으로 되돌리지 않습니다: 그런 빌드는 사용자를 읽을 때 `broker` 를 버려, 파일을 다시 쓰면 토스증권 사용자가 키움증권 사용자로 바뀌고 이 빌드를 다시 올려도 돌아오지 않습니다 (`vm-install.sh` 는 직전 묶음 하나로만 되돌리니 괜찮습니다).
