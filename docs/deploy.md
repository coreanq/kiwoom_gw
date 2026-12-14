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
   - **루트 `/`, `/api`, `/l`, `/invite`, `/guide`, `/apply`, `/recover`, `/privacy` 는 Access 에 넣지 않습니다** (AI 에이전트와 신청자·초대받은 사람이 로그인 없이 써야 함)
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

## 6. 첫 사용자로 확인 (모의투자)
1. 관리 화면에서 사용자 추가 (모의투자, 권한 체크) → 초대 링크 만들기 → 링크 열어 토큰 받기.
2. 그 사용자의 키움 **모의투자** 앱 키에 VM 공인 IP(`SERVER_IP`) 등록.
3. Cloud Shell 에서 `bash ~/kiwoom_vm.sh` 로 VM 셸을 열고:
```bash
cd ~/kiwoom-gw
read -rsp 'GW_TOKEN: ' GW_TOKEN; echo; export GW_TOKEN
read -rsp 'KIWOOM_APP_KEY: ' KIWOOM_APP_KEY; echo; export KIWOOM_APP_KEY
read -rsp 'KIWOOM_SECRET_KEY: ' KIWOOM_SECRET_KEY; echo; export KIWOOM_SECRET_KEY
node scripts/smoke.mjs                 # 조회 + 주문 미리보기 (주문 안 나감)
node scripts/smoke.mjs --mock-order    # 모의투자 계정이면 1주 시장가 매수까지
unset GW_TOKEN KIWOOM_APP_KEY KIWOOM_SECRET_KEY
```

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
5. **다시 시작**: `bash ~/kiwoom-gw/deploy/vm-install.sh restart` 로 설정을 다시 읽어 시작합니다. 그다음 `/admin` 의 "신청 받기" 카드에 "빠진 것: 스위치" 만 남아 있어야 합니다.
   다른 항목(메일 발송 설정, Turnstile 설정, OPERATOR_CONTACT)이 보이면 값을 다시 확인합니다.
6. **스위치 켜기**: `/admin` 에서 "신청 받기 켜기" 를 누릅니다.

공개 주소를 알리기 전에 확인할 것 (스위치가 꺼져 있으면 `/apply` 는 닫혀 있으니 6번 직후에 합니다. 하나라도 이상하면 "신청 받기 끄기"):
- 실제 브라우저로 `https://kiwoom-gw.<도메인>/apply` 를 열어 Turnstile 위젯이 그려지는지 봅니다 (이 화면만 Turnstile 용 CSP 예외가 있어서, 안 그려지면 CSP 나 호스트 이름 설정을 의심합니다).
- `src/notice.ts` 의 책임 고지와 개인정보 문구를 읽고, 문의처와 보유 기간이 실제 운영과 맞는지 봅니다.
- 본인 메일 주소로 시험 신청을 보내 봅니다: 확인 메일이 오고, 링크로 확인하면 `/admin` 의 신청 목록에 나타나는지, 승인하면 초대 메일이 오는지 봅니다. 시험이 끝나면 그 신청을 거절하거나, 사용자가 생겼다면 삭제합니다.
- `/privacy` 가 로그인 없이 열리고 문의처 주소가 보이는지, 그 주소로 보낸 메일이 도착하는지 봅니다.

## 키 다툼 (운영자)
키움 키 하나는 사용자 한 명에게만 묶입니다. 다른 사용자에게 이미 묶인 키로 처음 요청하면, 키움이 그 키를 확인한 뒤
"이 키움 키는 이미 다른 사용자에게 등록되어 있습니다. 본인 키가 맞다면 운영자에게 문의하세요." 와 함께 403 으로 거절하고, 아무도 멈추지 않습니다 (초대·재발급 링크 화면도 같은 문구로 거절합니다).
본인 키라는 문의가 오면 누가 맞는지 확인한 뒤, 잘못 가진 사용자를 **삭제**하거나 **정지한 뒤 키 묶음 해제**합니다. 그러면 진짜 주인의 다음 요청에서 키가 묶입니다.
**키 묶음 해제만 하면** 잘못 가진 사용자의 다음 요청이 그 키를 다시 묶습니다 (키 묶음 해제는 본인이 키를 바꿨을 때 쓰는 기능입니다).
계좌는 검사하지 않습니다. 한 계좌에서 키를 두 개 발급받아 두 사람이 등록하면 알아채지 못합니다.

## 데이터
- `~/kiwoom-gw/data/users.json`: 사용자, 권한, 토큰 해시, 키 지문, 동의 기록, 신청과 링크
- `~/kiwoom-gw/data/orders.jsonl`: 주문 기록 (메일 주소 포함). 서버가 시작할 때와 하루마다 1년 지난 줄을 지웁니다
- `~/kiwoom-gw/data/mail.json`: 메일 발송 횟수 (예산 계산용)
- 모두 권한 600 으로 만들어집니다. 키움 키·토큰 원문과 계좌번호 원문은 어디에도 저장되지 않습니다.
- 백업 (Cloud Shell 에서): `bash ~/kiwoom_vm.sh 'tar czf - -C ~/kiwoom-gw data' > ~/kiwoom-gw-data-$(date +%F).tgz`
- 비밀값(메일 API 토큰, Turnstile 시크릿 키)은 `data` 백업에 들어 있지 않습니다 (pm2 설정에 있음). 설정 파일도 따로 보관하세요.

## 업데이트
1. **백업**: 업데이트 전에 `data/users.json` 과 `data` 의 다른 파일(`orders.jsonl`, `mail.json`)을 위 "데이터" 의 명령으로 백업합니다.
2. PC: `bash deploy/pack.sh`
3. 새 설정 항목이 생긴 빌드면 배포하기 전에 VM 의 `deploy/ecosystem.config.cjs` 를 고칩니다 (위 7절).
4. Cloud Shell: `rm ~/kiwoom-gw.tgz` → 새 `release/kiwoom-gw.tgz` 업로드 → `bash ~/cloudshell-deploy.sh`

확인에 실패하면 직전 묶음으로 자동으로 되돌립니다. 되돌린 뒤 데이터도 되돌려야 하면 1번의 백업으로 복원합니다.

### 증권사 필드가 생긴 빌드
이 빌드부터 `data/users.json` 의 사용자와 신청마다 `broker`(증권사)가 붙습니다. 처음 시작할 때 서버가 스스로 써 넣고, 예전 사용자는 모두 `kiwoom` 이 됩니다. 따로 할 일은 없습니다.
이전 빌드로 되돌려도 키움 사용자는 그대로 쓸 수 있습니다 (이전 빌드는 사용자의 이 필드를 읽을 때 버리고, 신청에 남은 것은 쓰지 않습니다). `data/orders.jsonl` 의 새 줄에도 `broker` 가 붙는데, 이전 빌드는 이 값을 쓰지 않습니다.
