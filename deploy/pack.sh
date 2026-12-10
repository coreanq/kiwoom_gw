#!/bin/bash
# PC 에서 (Git Bash): bash deploy/pack.sh
# 깨끗하게 빌드하고 시험한 뒤 release/kiwoom-gw.tgz 를 만든다. 이 파일을 Cloud Shell 에 올려 배포한다.
# 묶음에는 실행에 필요한 것만 넣는다: dist, assets(공개 이미지), package.json, package-lock.json, scripts/smoke.mjs,
# deploy/ecosystem.config.cjs.example, deploy/vm-install.sh, VERSION. 운영 데이터·설정·키는 넣지 않는다.
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf dist
npm run typecheck
npm test
npm run build

REV=$(git rev-parse --short HEAD)
DIRTY=""
[ -n "$(git status --porcelain)" ] && DIRTY="-dirty"

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/scripts" "$STAGE/deploy"
cp -r dist assets "$STAGE/"
cp package.json package-lock.json "$STAGE/"
cp scripts/smoke.mjs "$STAGE/scripts/"
cp deploy/ecosystem.config.cjs.example "$STAGE/deploy/"
tr -d '\r' < deploy/vm-install.sh > "$STAGE/deploy/vm-install.sh"
echo "kiwoom-gw $REV$DIRTY $(date '+%Y-%m-%d %H:%M')" > "$STAGE/VERSION"

mkdir -p release
tar czf release/kiwoom-gw.tgz -C "$STAGE" .

if tar tzf release/kiwoom-gw.tgz | grep -E '(^|/)(data/|users\.json|orders\.jsonl|ecosystem\.config\.cjs$|\.env|id_|.*\.pem$|.*\.key$)'; then
  echo "중단: 묶음에 들어가면 안 되는 파일이 있습니다 (위 목록)"; rm -f release/kiwoom-gw.tgz; exit 1
fi

echo "--- 만든 묶음: release/kiwoom-gw.tgz ($(du -k release/kiwoom-gw.tgz | cut -f1) KB)"
echo "--- 버전: $(cat "$STAGE/VERSION")"
[ -n "$DIRTY" ] && echo "--- 주의: 커밋하지 않은 변경이 들어 있습니다"
tar tzf release/kiwoom-gw.tgz | grep -v '/$' | sed 's#^\./#    #' | sort
