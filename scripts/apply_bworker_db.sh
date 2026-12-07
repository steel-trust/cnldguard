#!/usr/bin/env bash
# B안 판정기용 DB 변경을 이미 돌고 있는 DB에 적용한다 (볼륨 삭제 없음, 여러 번 실행해도 같음)
# 사용: bash scripts/apply_bworker_db.sh   (.env에 WORKER_DB_PASSWORD가 있어야 판정기가 로그인할 수 있다)
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose up -d --build db
until docker compose exec -T db sh -c 'pg_isready -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; do sleep 1; done

HAS=$(docker compose exec -T db sh -c 'psql -tAq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT to_regclass('"'"'tcm.replay_state'"'"') IS NOT NULL"')
if [ "$HAS" = "t" ]; then
  echo "11_bworker.sql: 이미 적용됨"
else
  docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < db/11_bworker.sql
  echo "11_bworker.sql: 적용"
fi
docker compose exec -T db sh /docker-entrypoint-initdb.d/12_bworker_role.sh
echo "12_bworker_role.sh: 적용 (coldguard_worker)"
docker compose exec -T db sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dp tcm.replay_state" -c "\dp tcm.feature_baseline"'
