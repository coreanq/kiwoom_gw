#!/bin/bash
# VM 에서 실행되는 설치 스크립트. 보통 Cloud Shell 의 cloudshell-deploy.sh 가 부른다.
#   bash ~/kiwoom-gw/releases/incoming/deploy/vm-install.sh   새 묶음 설치 후 다시 시작 (cloudshell-deploy.sh 가 부름)
#   bash ~/kiwoom-gw/deploy/vm-install.sh restart             설정(deploy/ecosystem.config.cjs)만 고친 뒤 다시 시작
# data/ 와 deploy/ecosystem.config.cjs 는 지우거나 덮어쓰지 않는다. 설정 파일은 처음 배포 때 한 번만 만든다.
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
set -euo pipefail

APP=$HOME/kiwoom-gw
REL=$APP/releases
NEW=$REL/incoming
CFG=$APP/deploy/ecosystem.config.cjs
NAME=kiwoom-gw
URL=http://127.0.0.1:8787
MODE=${1:-install}

say() { echo "  $*"; }

pm2_status() {
  pm2 jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const p = JSON.parse(s).find((x) => x.name === "kiwoom-gw");
        console.log(p ? `${p.pm2_env.status} (재시작 ${p.pm2_env.restart_time}회, 메모리 ${Math.round(p.monit.memory / 1048576)}MB)` : "none");
      } catch { console.log("unknown"); }
    });'
}

# 처음 배포 때만 설정 파일을 만든다. 관리 페이지 값(ACCESS_*, ADMIN_EMAILS)은 비워 둔다 (비어 있으면 관리 페이지가 닫힘).
make_config() {  # $1 = 예시 파일
  [ -f "$CFG" ] && return 0
  if ! [[ "${PUBLIC_ORIGIN:-}" =~ ^https://[A-Za-z0-9.-]+$ ]] || ! [[ "${SERVER_IP:-}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
    say "중단: 첫 배포에는 PUBLIC_ORIGIN(https://주소) 와 SERVER_IP(VM 공인 IP) 가 필요합니다. 아무것도 바꾸지 않았습니다."
    return 1
  fi
  mkdir -p "$APP/deploy"
  ( umask 077
    sed -e "s#PUBLIC_ORIGIN: '.*'#PUBLIC_ORIGIN: '$PUBLIC_ORIGIN'#" \
        -e "s#SERVER_IP: '.*'#SERVER_IP: '$SERVER_IP'#" \
        -e "s#ACCESS_TEAM_DOMAIN: '.*'#ACCESS_TEAM_DOMAIN: ''#" \
        -e "s#ACCESS_AUD: '.*'#ACCESS_AUD: ''#" \
        -e "s#ADMIN_EMAILS: '.*'#ADMIN_EMAILS: ''#" \
        "$1" > "$CFG" )
  say "설정 파일을 만들었습니다: $CFG (관리 페이지 값은 비워 둠)"
}

check_config() {
  [ -f "$CFG" ] || { say "중단: 설정 파일 $CFG 가 없습니다"; return 1; }
  if grep -n '<' "$CFG"; then say "중단: $CFG 에 <...> 자리표시가 남아 있습니다 (위 줄)"; return 1; fi
}

install_from() {  # $1 = 풀어 놓은 묶음 폴더
  # 의존성은 풀어 놓은 폴더에서 먼저 설치한다. 실패하면 운영 폴더는 그대로 남는다.
  (cd "$1" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  # 바꿔 넣기. 직전 것은 *.old 로 남겨 두고 다음 설치 때 지운다 (돌고 있는 프로세스가 쓰던 파일).
  rm -rf "$APP/dist.old" "$APP/node_modules.old"
  [ -d "$APP/dist" ] && mv "$APP/dist" "$APP/dist.old"
  [ -d "$APP/node_modules" ] && mv "$APP/node_modules" "$APP/node_modules.old"
  mv "$1/dist" "$APP/dist"
  mv "$1/node_modules" "$APP/node_modules"
  cp "$1/package.json" "$1/package-lock.json" "$1/VERSION" "$APP/"
  mkdir -p "$APP/scripts" "$APP/deploy"
  cp "$1/scripts/smoke.mjs" "$APP/scripts/"
  cp "$1/deploy/ecosystem.config.cjs.example" "$1/deploy/vm-install.sh" "$APP/deploy/"
  # 공개 이미지 (예전 묶음에는 없을 수 있다: 되돌리기 때도 멈추지 않게)
  rm -rf "$APP/assets"
  if [ -d "$1/assets" ]; then cp -r "$1/assets" "$APP/assets"; fi
}

start_app() {
  if pm2 describe "$NAME" >/dev/null 2>&1; then
    pm2 reload "$CFG" --update-env >/dev/null
  else
    pm2 start "$CFG" >/dev/null
  fi
}

# 다시 켜질 때 쓸 목록. 설정 파일의 비밀 값도 들어가므로 이 계정만 읽게 한다
save_list() {
  pm2 save >/dev/null
  chmod 600 "$HOME/.pm2/dump.pm2"* || true
}

healthy() {
  local i root me admin addr
  for i in $(seq 1 20); do
    curl -fsS --max-time 3 "$URL/health" 2>/dev/null | grep -q '"ok":true' && break
    [ "$i" = 20 ] && { say "/health 응답 없음"; return 1; }
    sleep 1
  done
  root=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$URL/")
  me=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$URL/api/me")
  admin=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$URL/admin")
  addr=$(ss -ltnH 'sport = :8787' | awk '{print $4}' | sort -u | tr '\n' ' ')
  say "응답: / $root, /api/me(토큰 없음) $me, /admin(로그인 없음) $admin"
  say "듣는 주소: $addr"
  sleep 3
  say "pm2: $(pm2_status)"
  [ "$root" = 200 ] && [ "$me" = 401 ] && [ "$admin" = 403 ] && [ "$addr" = "127.0.0.1:8787 " ] && pm2_status | grep -q '^online'
}

case "$MODE" in
  restart)
    check_config
    start_app
    if ! healthy; then say "다시 시작 후 확인 실패. 최근 로그:"; pm2 logs "$NAME" --lines 30 --nostream || true; exit 1; fi
    save_list
    say "다시 시작 완료: $(cat "$APP/VERSION")"
    ;;
  install)
    [ -d "$NEW/dist" ] || { say "중단: $NEW 에 풀어 놓은 묶음이 없습니다"; exit 1; }
    say "새 버전: $(cat "$NEW/VERSION")"
    [ -f "$APP/VERSION" ] && say "지금 버전: $(cat "$APP/VERSION")"
    mkdir -p "$REL"
    make_config "$NEW/deploy/ecosystem.config.cjs.example"
    check_config
    install_from "$NEW"
    start_app
    if healthy; then
      [ -f "$REL/current.tgz" ] && mv "$REL/current.tgz" "$REL/previous.tgz"
      mv "$REL/incoming.tgz" "$REL/current.tgz"
      save_list
      say "배포 완료: $(cat "$APP/VERSION")"
    else
      say "새 버전 확인 실패. 최근 로그:"
      pm2 logs "$NAME" --lines 30 --nostream || true
      if [ -f "$REL/current.tgz" ]; then
        say "이전 버전으로 되돌립니다"
        rm -rf "$REL/rollback" && mkdir "$REL/rollback" && tar xzf "$REL/current.tgz" -C "$REL/rollback"
        install_from "$REL/rollback"
        rm -rf "$REL/rollback"
        start_app
        if healthy; then say "되돌림 완료: $(cat "$APP/VERSION")"; else say "되돌린 버전도 확인 실패"; fi
      else
        say "첫 배포라 되돌릴 버전이 없어 중계 서버를 멈춥니다"
        pm2 stop "$NAME" >/dev/null 2>&1 || true
      fi
      exit 1
    fi
    ;;
  *)
    echo "사용: vm-install.sh [install|restart]"; exit 2 ;;
esac

say "부팅 때 자동 시작(pm2-$USER): $(systemctl is-enabled "pm2-$USER" 2>/dev/null || echo '설정 안 됨')"
say "VM 메모리: $(free -m | awk 'NR==2{print "전체 "$2"MB, 사용 가능 "$7"MB"}')"
