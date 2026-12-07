#!/usr/bin/env bash
# 데이터팀 v2 모델(ColdGuard_Final.pkl)을 모델 저장소에 두고 레지스트리에 기준선으로 등록한다
# 사용: bash scripts/register_baseline.sh <pkl 경로>
#   예: bash scripts/register_baseline.sh ~/Downloads/db_export-2/ColdGuard_Final.pkl
# - pkl은 models/v2/ 로 복사된다 (models/는 git에 올라가지 않는다)
# - pkl을 열지(unpickle) 않는다. 파일 지문(sha256)만 계산한다
set -euo pipefail
cd "$(dirname "$0")/.."

SRC="${1:-}"
if [ -z "$SRC" ] || [ ! -f "$SRC" ]; then
  echo "pkl 파일 경로를 넣어 주세요: bash scripts/register_baseline.sh ~/Downloads/db_export-2/ColdGuard_Final.pkl" >&2
  exit 1
fi

DEST_DIR="models/v2"
DEST="$DEST_DIR/ColdGuard_Final.pkl"
mkdir -p "$DEST_DIR"
cp "$SRC" "$DEST"

if command -v sha256sum >/dev/null; then SHA=$(sha256sum "$DEST" | cut -d' ' -f1)
else SHA=$(shasum -a 256 "$DEST" | cut -d' ' -f1); fi
echo "모델 파일: $DEST"
echo "sha256   : $SHA"

# 컨테이너 안 경로 (모델 저장소 볼륨이 /srv/coldguard/models 에 붙는다)
CONTAINER_PATH="/srv/coldguard/models/v2/ColdGuard_Final.pkl"

docker compose exec -T db sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' _ \
  -v rules="$(cat demo/db_export/rules.json)" \
  -v metrics="$(cat demo/db_export/metrics.json)" \
  -v path="$CONTAINER_PATH" \
  -v sha="$SHA" \
  < scripts/register_baseline.sql
