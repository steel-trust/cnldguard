-- [계정 관리] 관리자 화면에서 작업자 아이디를 바꿀 수 있게 API 계정에 username 수정 권한을 준다
-- 새 DB는 06_roles.sh에 이미 들어 있어 이 파일은 같은 권한을 한 번 더 줄 뿐이다 (여러 번 실행해도 안전)
-- 이미 쓰고 있는 DB(볼륨)에 적용: bash scripts/apply_user_admin_db.sh
GRANT UPDATE (username, role, password_hash, is_active, must_change_password) ON tcm.app_user TO coldguard_api;
