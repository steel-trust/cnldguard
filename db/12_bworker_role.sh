#!/bin/sh
# B안 판정기 계정: 측정값 읽기 + 판정·경보 쓰기 + 기준선 상태 쓰기만. 삭제·승격·사용자 권한은 없다
set -e
if [ -z "$WORKER_DB_PASSWORD" ]; then
  echo "경고: WORKER_DB_PASSWORD가 비어 있어 coldguard_worker를 로그인 불가로 만듭니다. .env에 값을 넣고 scripts/apply_bworker_db.sh를 다시 실행하세요" >&2
  LOGIN=NOLOGIN
else
  LOGIN=LOGIN
fi
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v w_pw="$WORKER_DB_PASSWORD" -v login="$LOGIN" <<'SQL'
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coldguard_worker') AS need_role \gset
\if :need_role
CREATE ROLE coldguard_worker NOLOGIN;
\endif
ALTER ROLE coldguard_worker :login PASSWORD :'w_pw';
GRANT CONNECT ON DATABASE coldguard TO coldguard_worker;
GRANT USAGE ON SCHEMA tcm TO coldguard_worker;

-- 읽기: 측정값, 운영 중인 규칙·실행·모델 버전, 재생 위치
GRANT SELECT ON tcm.dataset, tcm.domain, tcm.product, tcm.coil, tcm.roll, tcm.coil_stand,
                tcm.rule, tcm.model_run, tcm.model_version, tcm.replay_state, tcm.judgment TO coldguard_worker;
-- 쓰기: 판정 (쌓기만)
GRANT INSERT ON tcm.judgment TO coldguard_worker;
-- 쓰기: 경보 만들기 (tcm.feed_alarms가 하는 일. API 계정과 같은 범위)
GRANT SELECT, INSERT ON tcm.alarm TO coldguard_worker;
GRANT UPDATE (latest_judgment_id) ON tcm.alarm TO coldguard_worker;
-- 쓰기: 경보를 만든 위치
GRANT UPDATE (fed_row) ON tcm.replay_state TO coldguard_worker;
-- 쓰기: 입력 드리프트(PSI) 기록 — 재학습 DAG가 읽는다
GRANT SELECT, INSERT ON tcm.drift_check TO coldguard_worker;
-- 쓰기: 기준선 상태
GRANT SELECT, INSERT ON tcm.feature_baseline TO coldguard_worker;
GRANT UPDATE (last_row, stats, is_current, updated_at) ON tcm.feature_baseline TO coldguard_worker;
SQL
