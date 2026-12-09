#!/bin/bash
# OCI Cloud Shell 에서 실행. PC 에서 만든 묶음(~/kiwoom-gw.tgz)을 VM 에 보내 설치하고 다시 시작한다.
#   처음 한 번: PUBLIC_ORIGIN=https://kiwoom-gw.<도메인> SERVER_IP=<VM 공인 IP> bash ~/cloudshell-deploy.sh
#   그 뒤:      bash ~/cloudshell-deploy.sh
# VM 접속은 ~/kiwoom_vm.sh (docs/deploy.md 의 "VM 접속") 를 쓴다.
set -euo pipefail

BUNDLE=${BUNDLE:-$HOME/kiwoom-gw.tgz}
VM=$HOME/kiwoom_vm.sh
PUBLIC_ORIGIN=${PUBLIC_ORIGIN:-}
SERVER_IP=${SERVER_IP:-}

[ -f "$VM" ] || { echo "~/kiwoom_vm.sh 가 없습니다 (docs/deploy.md 의 'VM 접속' 참고)"; exit 1; }
[ -f "$BUNDLE" ] || { echo "$BUNDLE 이 없습니다. PC 에서 만든 release/kiwoom-gw.tgz 를 Cloud Shell 에 올려 주세요."; exit 1; }
if [ -n "$PUBLIC_ORIGIN" ] && ! [[ "$PUBLIC_ORIGIN" =~ ^https://[A-Za-z0-9.-]+$ ]]; then echo "PUBLIC_ORIGIN 형식이 맞지 않습니다: https://주소"; exit 1; fi
if [ -n "$SERVER_IP" ] && ! [[ "$SERVER_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then echo "SERVER_IP 형식이 맞지 않습니다"; exit 1; fi

SUM=$(sha256sum "$BUNDLE" | cut -d' ' -f1)
echo "== 묶음: $(tar xzf "$BUNDLE" -O ./VERSION)  (sha256 ${SUM:0:12})"

echo "== 1. VM 으로 보내기"
bash "$VM" 'mkdir -p ~/kiwoom-gw/releases && cat > ~/kiwoom-gw/releases/incoming.tgz' < "$BUNDLE"
echo "  보냄"

echo "== 2. VM 에서 설치하고 다시 시작"
bash "$VM" "cd ~/kiwoom-gw/releases && echo '$SUM  incoming.tgz' | sha256sum -c --quiet && rm -rf incoming && mkdir incoming && tar xzf incoming.tgz -C incoming && echo '  받은 묶음 확인함 (sha256 일치)' || exit 1
rc=0
PUBLIC_ORIGIN='$PUBLIC_ORIGIN' SERVER_IP='$SERVER_IP' bash incoming/deploy/vm-install.sh || rc=\$?
rm -rf incoming incoming.tgz
exit \$rc"

echo "== 끝"
