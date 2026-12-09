#!/usr/bin/env bash
# 이미 쓰고 있는 DB(볼륨)에 '관리자가 작업자 아이디 변경' 권한을 추가한다. 볼륨은 지우지 않는다.
# 새로 만드는 DB는 db/06_roles.sh·14_user_admin.sql이 자동으로 실행되므로 이 스크립트가 필요 없다.
# 사용: bash scripts/apply_user_admin_db.sh
set -euo pipefail
cd "$(dirname "$0")/.."

echo "1) db 이미지 다시 만들기 (14 파일 포함) + db 컨테이너 재시작 — 데이터는 그대로"
docker compose up -d --build db

echo "2) db 준비 대기"
for _ in $(seq 1 30); do
  docker compose exec -T db sh -c 'pg_isready -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' && break
  sleep 2
done

echo "3) API 계정에 아이디(username) 수정 권한 추가"
docker compose exec -T db sh -c \
  'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /docker-entrypoint-initdb.d/14_user_admin.sql'

echo "4) 확인 (t 이면 정상)"
docker compose exec -T db sh -c 'psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
SELECT has_column_privilege('"'"'coldguard_api'"'"', '"'"'tcm.app_user'"'"', '"'"'username'"'"', '"'"'UPDATE'"'"');"'

echo "5) API 다시 시작 (새 코드 반영)"
docker compose up -d --build api
