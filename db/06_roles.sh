#!/bin/sh
# DB 계정 2개: API용(화면에 필요한 만큼), 카메라 감지기용(상태 기록만). 삭제 권한은 어디에도 없다
set -e
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
     -v api_pw="$API_DB_PASSWORD" -v cam_pw="$CAM_DB_PASSWORD" <<'SQL'
CREATE ROLE coldguard_api LOGIN PASSWORD :'api_pw';
CREATE ROLE coldguard_cam LOGIN PASSWORD :'cam_pw';
GRANT CONNECT ON DATABASE coldguard TO coldguard_api, coldguard_cam;
GRANT USAGE ON SCHEMA tcm TO coldguard_api, coldguard_cam;

-- API: 읽기 전용
GRANT SELECT ON tcm.dataset, tcm.domain, tcm.product, tcm.role, tcm.coil, tcm.roll, tcm.coil_stand,
                tcm.rule, tcm.model_run, tcm.judgment, tcm.report, tcm.camera_status TO coldguard_api;
-- API: 브라우저 CV가 낸 카메라 가동 판정 기록 (상태가 바뀔 때만)
GRANT INSERT ON tcm.camera_status TO coldguard_api;
-- API: 경보 생성(재생 중) + 상태·최신 판정·TEST 숨김
GRANT SELECT, INSERT ON tcm.alarm TO coldguard_api;
GRANT UPDATE (status, latest_judgment_id, deleted_at, updated_at) ON tcm.alarm TO coldguard_api;
-- API: 쌓기만 하는 기록
GRANT SELECT, INSERT ON tcm.action, tcm.approval, tcm.maintenance_log TO coldguard_api;
-- API: 작업지시 등록 + 진행 상태·결과
GRANT SELECT, INSERT ON tcm.maintenance TO coldguard_api;
GRANT UPDATE (status, priority, due_date, memo, result, updated_by, updated_at) ON tcm.maintenance TO coldguard_api;
-- API: 인수인계 보관·복원
GRANT SELECT, INSERT ON tcm.handover TO coldguard_api;
GRANT UPDATE (deleted_at) ON tcm.handover TO coldguard_api;
-- API: 계정 관리(관리자 화면) — 역할·분야 지정, 비밀번호·활성 여부
GRANT SELECT, INSERT ON tcm.app_user, tcm.user_scope TO coldguard_api;
GRANT UPDATE (role, password_hash, is_active, must_change_password) ON tcm.app_user TO coldguard_api;
GRANT DELETE ON tcm.user_scope TO coldguard_api;            -- 담당 분야 변경용 (이력 표 아님)
-- API: 카메라 설정(관리자)
GRANT SELECT ON tcm.camera TO coldguard_api;
GRANT UPDATE (roi, params, is_active) ON tcm.camera TO coldguard_api;

-- 감지기: 카메라 목록 읽기 + 상태 기록만
GRANT SELECT ON tcm.camera TO coldguard_cam;
GRANT SELECT, INSERT ON tcm.camera_status TO coldguard_cam;
SQL
