#!/usr/bin/env bash
# (서버) 맥에서 올린 승인 모델을 등록하고 운영으로 전환한다. publish_ct_model.sh가 ssh로 부른다
# 사용: bash scripts/register_published_model.sh <태그>
#   models/<태그>/ 에 model.pkl, meta.json(ml/ct_publish.py 결과), fs_v2_state_b0.json 이 있어야 한다
# 승인은 맥 Airflow에서 사람이 이미 했다 (HITL) → 여기서는 등록 + 전환만. 여러 번 불러도 같음
set -euo pipefail
cd "$(dirname "$0")/.."
TAG="${1:-}"
case "$TAG" in ""|*[!a-z0-9_]*) echo "사용: bash scripts/register_published_model.sh <태그(영소문자·숫자·_)>" >&2; exit 1;; esac
D="models/$TAG"
for f in model.pkl meta.json fs_v2_state_b0.json; do
  [ -f "$D/$f" ] || { echo "$D/$f 가 없습니다" >&2; exit 1; }
done
SHA=$(sha256sum "$D/model.pkl" | cut -d' ' -f1)
WANT=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['sha256'])" "$D/meta.json")
[ "$SHA" = "$WANT" ] || { echo "sha256 불일치: 파일 ${SHA:0:12}… / 승인된 모델 ${WANT:0:12}… → 등록하지 않음" >&2; exit 1; }
echo "모델 확인: $D/model.pkl sha256 ${SHA:0:12}… (Airflow 승인 모델과 같음)"

# 운영 전환 전에 서버 판정기 이미지에서 실제로 열리는지 확인 (학습 환경과 패키지가 달라 못 열면 전환하지 않음 → 운영 모델 유지)
echo "▶ 판정기 환경에서 모델 열기 시험"
if ! docker compose run --rm --no-deps -T worker python -c "import joblib,sys; b=joblib.load(sys.argv[1]); assert 'models' in b and 'stats' in b; print('열기 OK:', sorted(b['models']))" "/srv/coldguard/models/$TAG/model.pkl" </dev/null; then
  echo "판정기 환경에서 모델을 열 수 없습니다 (패키지 차이). 등록·전환하지 않고 운영 모델을 그대로 둡니다" >&2
  exit 3
fi

N=$(docker compose exec -T db sh -c "psql -tAq -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -c \"SELECT count(*) FROM tcm.model_version WHERE tcm.version_tag(rule_version) = '$TAG'\"" </dev/null)
if [ "$N" = "0" ]; then
  echo "▶ 등록 (분야 4개, 게이트 결과는 맥 CT 채점)"
  docker compose exec -T db sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' _ \
    -v tag="$TAG" -v path="/srv/coldguard/models/$TAG/model.pkl" -v base="fs_v2_state_b0.json" \
    -v code_commit="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" \
    -v meta="$(cat "$D/meta.json")" \
    < scripts/register_worker_model.sql
else
  echo "▶ 이미 등록된 태그 ($N개 분야) → 등록 건너뜀"
fi
echo "▶ 운영 전환 (판정기가 새 모델 sha256 확인 후 판정)"
bash scripts/switch_judge.sh worker "$TAG" | grep -v '^다음:' || true
