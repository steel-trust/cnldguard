#!/usr/bin/env bash
# 데이터팀 모델(pkl) + 기준값 JSON을 등록한다. 재학습 DAG와 같은 평가·게이트를 거친다
# 사용: bash scripts/register_worker_model.sh <pkl> <기준값 json> <태그>
#   예: bash scripts/register_worker_model.sh ~/Downloads/ColdGuard_Final_ver03b.pkl ~/Downloads/ver_03_feature_baseline.json v5
# 순서
#   1. 파일을 models/<태그>/ 로 복사 (git 밖). 이미 있는 태그는 거부 (기존 모델 덮어쓰기 금지)
#   2. 비교 기준: 분야마다 지표가 있는 가장 최근 운영 이력 (DB에서 읽음)
#   3. 평가: Airflow 이미지(sklearn·CatBoost·MLflow)에서 ml/evaluate.py → 파일 5, 판정기와 같은 방식, MLflow 기록
#      라벨 있는 파일 5는 .env의 TRAIN_DATA_DIR 폴더(맥 로컬)에만 있어야 한다 → 서버에서는 실행되지 않음 (의도)
#   4. 분야마다 게이트 통과면 candidate, 탈락이면 rejected로 등록. 운영 반영은 관리자 승인(화면 또는 switch_judge.sh)
set -euo pipefail
cd "$(dirname "$0")/.."
PKL="${1:-}"; BASE="${2:-}"; TAG="${3:-}"; FSET="${4:-}"   # 4번째(선택): 피처 세트 이름 (예: fs_v4b, fs_v2)
# 환경변수 GATE_BASE=<json>: 게이트 비교 기준을 DB 대신 이 파일로 (기준 재정비용)
if [ ! -f "$PKL" ] || [ ! -f "$BASE" ] || [ -z "$TAG" ]; then
  echo "사용: bash scripts/register_worker_model.sh <pkl> <기준값 json> <태그(v5 등)>" >&2; exit 1
fi
case "$TAG" in *[!a-z0-9_]*) echo "태그는 영소문자·숫자·_만: $TAG" >&2; exit 1;; esac
# DB에 전환·태그 함수(db/13)가 있어야 등록할 수 있다 → 평가(몇 분) 전에 먼저 확인
HAS=$(docker compose exec -T db sh -c 'psql -tAq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT to_regproc('"'"'tcm.version_tag'"'"') IS NOT NULL"' || echo f)
if [ "$HAS" != "t" ]; then
  echo "DB에 모델 전환 함수가 없습니다. 먼저 실행하세요: bash scripts/apply_bworker_db.sh" >&2; exit 1
fi
if [ -e "models/$TAG" ]; then
  echo "models/$TAG 가 이미 있습니다. 다른 태그를 쓰세요 (기존 모델 덮어쓰기 금지)" >&2; exit 1
fi
mkdir -p "models/$TAG"
cp "$PKL" "models/$TAG/model.pkl"
BNAME="$(basename "$BASE")"
cp "$BASE" "models/$TAG/$BNAME"
if command -v sha256sum >/dev/null; then SHA=$(sha256sum "models/$TAG/model.pkl" | cut -d' ' -f1)
else SHA=$(shasum -a 256 "models/$TAG/model.pkl" | cut -d' ' -f1); fi
echo "모델 파일: models/$TAG/model.pkl  sha256: $SHA"

if [ -n "${GATE_BASE:-}" ]; then
  # 비교 기준을 직접 지정 (예: 기준 재정비 때 공정하게 다시 채점한 v2 지표). 근거는 문서에 남긴다
  echo "▶ 비교 기준 지표: $GATE_BASE (DB 대신 지정)"
  cp "$GATE_BASE" "models/$TAG/base.json"
else
echo "▶ 비교 기준 지표 읽기"
docker compose exec -T db sh -c 'psql -tAq -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "models/$TAG/base.json" <<'SQL'
SELECT coalesce(json_object_agg(domain, metrics), '{}') FROM (
  SELECT DISTINCT ON (domain) domain, metrics FROM tcm.model_version
   WHERE status IN ('active', 'retired') AND metrics ? 'recall'
   ORDER BY domain, (status = 'active') DESC, updated_at DESC) x;
SQL
fi
cat "models/$TAG/base.json"

echo "▶ 평가 (파일 5, 판정기와 같은 방식). 몇 분 걸립니다"
docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/evaluate.py \
  --model "/srv/coldguard/models/$TAG/model.pkl" --sha256 "$SHA" \
  --stats "/srv/coldguard/models/$TAG/$BNAME" \
  --eval 5=/srv/coldguard/train/tcm5_dataset_5.csv \
  --base "/srv/coldguard/models/$TAG/base.json" \
  --out "/srv/coldguard/models/$TAG/metrics.json" --name "$TAG" ${FSET:+--feature-set "$FSET"}

echo "▶ 등록"
docker compose exec -T db sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' _ \
  -v tag="$TAG" -v path="/srv/coldguard/models/$TAG/model.pkl" -v base="$BNAME" \
  -v code_commit="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" \
  -v meta="$(cat "models/$TAG/metrics.json")" \
  < scripts/register_worker_model.sql
