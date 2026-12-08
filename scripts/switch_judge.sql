-- switch_judge.sh가 부른다. 변수: mode(worker|a), tag
-- 실제 전환은 DB 함수(db/13_model_switch.sql)가 한다. 관리자 화면(API)도 같은 함수를 쓴다
--   worker [tag] → tcm.activate_model(tag)  : 그 태그의 4개 분야를 승인·전환 (모두 게이트 통과여야 함)
--   a            → tcm.rollback_model()     : 4개 분야 모두 직전 운영 모델로
\set ON_ERROR_STOP 1
SET client_min_messages = warning;
SELECT user_id AS admin_id FROM tcm.app_user WHERE role = 'admin' AND is_active ORDER BY user_id LIMIT 1 \gset
SELECT :'mode' = 'worker' AS to_worker \gset
\if :to_worker
  SELECT * FROM tcm.activate_model(:'tag', :admin_id);
\else
  SELECT * FROM tcm.rollback_model(:admin_id);
\endif
