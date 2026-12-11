#!/usr/bin/env bash
# 표면 검사 B안 DB 변경(15·16)을 이미 돌고 있는 DB에 적용 (볼륨 삭제 없음, 여러 번 실행해도 같음)
# 사용: bash scripts/apply_surface_db.sh   (.env에 CV_DB_PASSWORD가 있어야 cv-worker가 로그인할 수 있다)
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose up -d --build db
until docker compose exec -T db sh -c 'pg_isready -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' </dev/null; do sleep 1; done
docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < db/15_surface.sql
echo "15_surface.sql: 적용 (표면 분야·카메라 5대·경보 함수 분리)"
docker compose exec -T db sh /docker-entrypoint-initdb.d/16_cv_role.sh </dev/null
echo "16_cv_role.sh: 적용 (coldguard_cv)"
