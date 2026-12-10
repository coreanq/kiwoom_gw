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
   - **루트 `/`, `/api`, `/invite`, `/guide` 는 Access 에 넣지 않습니다** (Muse 와 초대받은 사람이 로그인 없이 써야 함)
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

## 데이터
- `~/kiwoom-gw/data/users.json`: 사용자, 권한, 토큰 해시, 키 지문
- `~/kiwoom-gw/data/orders.jsonl`: 주문 기록
- 둘 다 권한 600 으로 만들어집니다. 키움 키·토큰 원문은 어디에도 저장되지 않습니다.
- 백업 (Cloud Shell 에서): `bash ~/kiwoom_vm.sh 'tar czf - -C ~/kiwoom-gw data' > ~/kiwoom-gw-data-$(date +%F).tgz`

## 업데이트
1. PC: `bash deploy/pack.sh`
2. Cloud Shell: `rm ~/kiwoom-gw.tgz` → 새 `release/kiwoom-gw.tgz` 업로드 → `bash ~/cloudshell-deploy.sh`

확인에 실패하면 직전 묶음으로 자동으로 되돌립니다.
