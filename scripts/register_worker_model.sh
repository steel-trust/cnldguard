#!/usr/bin/env bash
# 데이터팀 모델(pkl) + 기준값 JSON을 B안 판정기용 후보로 등록한다 (승인 전이라 아직 운영에 안 쓰임)
# 사용: bash scripts/register_worker_model.sh <pkl> <기준값 json> [태그=v3]
#   예: bash scripts/register_worker_model.sh ~/Downloads/ColdGuard_Final_ver03.pkl ~/Downloads/드릴거/ver_03_feature_baseline.json
# - 파일은 models/<태그>/ 로 복사된다 (git 밖). pkl은 열지 않고 sha256만 계산한다
# - 게이트(성능 비교)는 아직 자동화 전이라 'manual'로 표시해 둔다. 운영 전환은 scripts/switch_judge.sh worker
set -euo pipefail
cd "$(dirname "$0")/.."
PKL="${1:-}"; BASE="${2:-}"; TAG="${3:-v3}"
if [ ! -f "$PKL" ] || [ ! -f "$BASE" ]; then
  echo "사용: bash scripts/register_worker_model.sh <pkl> <기준값 json> [태그]" >&2; exit 1
fi
case "$TAG" in *[!a-z0-9_]*|"") echo "태그는 영소문자·숫자만: $TAG" >&2; exit 1;; esac
mkdir -p "models/$TAG"
cp "$PKL" "models/$TAG/model.pkl"
cp "$BASE" "models/$TAG/$(basename "$BASE")"
if command -v sha256sum >/dev/null; then SHA=$(sha256sum "models/$TAG/model.pkl" | cut -d' ' -f1)
else SHA=$(shasum -a 256 "models/$TAG/model.pkl" | cut -d' ' -f1); fi
echo "모델 파일: models/$TAG/model.pkl  sha256: $SHA"
echo "기준값   : models/$TAG/$(basename "$BASE")"

docker compose exec -T db sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' _ \
  -v tag="$TAG" -v sha="$SHA" -v path="/srv/coldguard/models/$TAG/model.pkl" -v base="$(basename "$BASE")" \
  -v code_commit="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" \
  < scripts/register_worker_model.sql
