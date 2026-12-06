#!/usr/bin/env bash
# 이미 쓰고 있는 DB(볼륨)에 MLOps 표·계정을 추가한다. 볼륨은 지우지 않는다.
# 새로 만드는 DB는 db/09·10이 자동으로 실행되므로 이 스크립트가 필요 없다.
# 사용: bash scripts/apply_mlops_db.sh   (.env에 ML_DB_PASSWORD 먼저 추가)
set -euo pipefail
cd "$(dirname "$0")/.."

echo "1) db 이미지 다시 만들기 (09·10 파일 포함) + 새 환경변수로 db 컨테이너 재시작 — 데이터는 그대로"
docker compose up -d --build db

echo "2) db 준비 대기"
for _ in $(seq 1 30); do
  docker compose exec -T db sh -c 'pg_isready -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' && break
  sleep 2
done

echo "3) MLOps 표 (이미 있으면 건너뜀)"
EXISTS=$(docker compose exec -T db sh -c \
  'psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT to_regclass('"'"'tcm.model_version'"'"') IS NOT NULL"')
if [ "$EXISTS" = "t" ]; then
  echo "   tcm.model_version이 이미 있습니다. 건너뜁니다."
else
  docker compose exec -T db sh -c \
    'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /docker-entrypoint-initdb.d/09_mlops.sql'
  echo "   추가 완료"
fi

echo "4) MLOps 계정 coldguard_ml (있으면 비밀번호만 갱신)"
docker compose exec -T db sh /docker-entrypoint-initdb.d/10_mlops_roles.sh >/dev/null
echo "   완료"

echo "5) 확인"
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
SELECT c.relname AS 표, has_table_privilege('"'"'coldguard_api'"'"', c.oid, '"'"'SELECT'"'"') AS api_읽기,
       has_table_privilege('"'"'coldguard_ml'"'"', c.oid, '"'"'INSERT'"'"') AS ml_쓰기
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = '"'"'tcm'"'"' AND c.relname IN ('"'"'model_version'"'"','"'"'drift_check'"'"','"'"'retrain_job'"'"')
 ORDER BY 1;"'
