#!/bin/sh
# MLOps 계정: 학습·평가·드리프트 코드(Airflow 작업)가 쓰는 계정. 승격·삭제 권한은 없다
set -e
# 비밀번호가 비어 있으면 로그인할 수 없는 계정으로만 만든다 (DB 초기화 전체가 실패하지 않게)
if [ -z "$ML_DB_PASSWORD" ]; then
  echo "경고: ML_DB_PASSWORD가 비어 있어 coldguard_ml을 로그인 불가로 만듭니다. .env에 값을 넣고 scripts/apply_mlops_db.sh를 다시 실행하세요" >&2
  LOGIN=NOLOGIN
else
  LOGIN=LOGIN
fi
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ml_pw="$ML_DB_PASSWORD" -v login="$LOGIN" <<'SQL'
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coldguard_ml') AS need_role \gset
\if :need_role
CREATE ROLE coldguard_ml NOLOGIN;
\endif
ALTER ROLE coldguard_ml :login PASSWORD :'ml_pw';
GRANT CONNECT ON DATABASE coldguard TO coldguard_ml;
GRANT USAGE ON SCHEMA tcm TO coldguard_ml;

-- 읽기: 학습·드리프트 계산에 필요한 측정값과 판정
GRANT SELECT ON tcm.dataset, tcm.domain, tcm.product, tcm.coil, tcm.roll, tcm.coil_stand,
                tcm.rule, tcm.model_run, tcm.judgment,
                tcm.model_version, tcm.drift_check, tcm.retrain_job TO coldguard_ml;
-- 쓰기: 새 규칙·후보 버전 등록, 드리프트 기록, 재학습 작업 기록
GRANT INSERT ON tcm.rule, tcm.model_version, tcm.drift_check, tcm.retrain_job TO coldguard_ml;
GRANT UPDATE (status, dag_run_id, candidate_version_id, note, finished_at) ON tcm.retrain_job TO coldguard_ml;
-- model_version 상태 변경(승격·롤백)은 API의 tcm.promote_version만 할 수 있다
SQL
