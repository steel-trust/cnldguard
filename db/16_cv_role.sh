#!/bin/sh
# 표면 판정기(cv-worker) 계정: 재생 위치·코일·모델 읽기 + 표면 판정·표면 경보·진행 위치 쓰기만
set -e
if [ -z "$CV_DB_PASSWORD" ]; then
  echo "경고: CV_DB_PASSWORD가 비어 있어 coldguard_cv를 로그인 불가로 만듭니다. .env에 값을 넣고 scripts/apply_surface_db.sh를 다시 실행하세요" >&2
  LOGIN=NOLOGIN
else
  LOGIN=LOGIN
fi
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v c_pw="$CV_DB_PASSWORD" -v login="$LOGIN" <<'SQL'
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coldguard_cv') AS need_role \gset
\if :need_role
CREATE ROLE coldguard_cv NOLOGIN;
\endif
ALTER ROLE coldguard_cv :login PASSWORD :'c_pw';
GRANT CONNECT ON DATABASE coldguard TO coldguard_cv;
GRANT USAGE ON SCHEMA tcm TO coldguard_cv;
GRANT SELECT ON tcm.dataset, tcm.domain, tcm.coil, tcm.coil_stand, tcm.camera,
                tcm.rule, tcm.model_run, tcm.model_version, tcm.replay_state, tcm.judgment TO coldguard_cv;
GRANT INSERT ON tcm.judgment TO coldguard_cv;                 -- 표면만 (trg_judgment_cv_guard)
GRANT SELECT, INSERT ON tcm.alarm TO coldguard_cv;            -- feed_surface_alarms
GRANT UPDATE (latest_judgment_id) ON tcm.alarm TO coldguard_cv;
GRANT SELECT, INSERT ON tcm.surface_state TO coldguard_cv;
GRANT UPDATE (judged_row, updated_at) ON tcm.surface_state TO coldguard_cv;
SQL
