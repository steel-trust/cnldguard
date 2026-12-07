-- switch_judge.sh가 부른다. 변수: mode(worker|a), tag
\set ON_ERROR_STOP 1
SET client_min_messages = warning;
SELECT user_id AS admin_id FROM tcm.app_user WHERE role = 'admin' AND is_active ORDER BY user_id LIMIT 1 \gset
SELECT :'mode' = 'worker' AS to_worker \gset

BEGIN;
\if :to_worker
  -- 0. 모델 4개는 한 파일이라 함께만 올린다: 태그의 4개 분야가 모두 게이트 통과(candidate/retired)여야 함
  SELECT count(*) = 4 AS all_ok FROM tcm.model_version v JOIN tcm.rule r USING (rule_version)
   WHERE v.rule_version LIKE '%-' || :'tag' AND r.params->>'engine' = 'worker' AND v.status IN ('candidate', 'retired') \gset
  \if :all_ok
  \else
    \echo '태그의 4개 분야가 모두 게이트를 통과하지 않았습니다 (rejected 포함). 전환하지 않습니다'
    ROLLBACK;
    \quit
  \endif
  -- 1. 승인: 태그 후보를 운영으로 (기존 운영 모델은 retired, 승인 기록이 남는다)
  SELECT v.domain, p.status
    FROM tcm.model_version v
   CROSS JOIN LATERAL tcm.promote_version(v.version_id, :admin_id) p
   WHERE v.rule_version LIKE '%-' || :'tag' AND v.status IN ('candidate', 'retired');
  -- 2. 실행 전환: 분야별 운영 실행을 끄고 새 worker 실행을 켠다 (판정은 판정기가 채운다)
  UPDATE tcm.model_run m SET is_active = false
   WHERE m.data_id = 5 AND m.is_active
     AND m.domain IN (SELECT domain FROM tcm.rule WHERE rule_version LIKE '%-' || :'tag' AND params->>'engine' = 'worker');
  INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
  SELECT r.rule_version, r.domain, 5, true, 'B안 판정기 (' || :'tag' || ')'
    FROM tcm.rule r WHERE r.rule_version LIKE '%-' || :'tag' AND r.params->>'engine' = 'worker';
  -- 3. 새 실행은 처음부터 판정해야 하므로 기준선 상태도 처음(기준값 JSON)부터 다시 시작한다 (이전 상태는 기록으로 남김)
  UPDATE tcm.feature_baseline SET is_current = false, updated_at = now() WHERE data_id = 5 AND is_current;
\else
  -- 1. 되돌리기: worker 모델이 운영 중인 분야만 직전 모델로
  SELECT v.domain, (tcm.rollback_domain(v.domain, :admin_id)).status
    FROM tcm.model_version v JOIN tcm.rule r USING (rule_version)
   WHERE v.status = 'active' AND r.params->>'engine' = 'worker';
  -- 2. 실행 전환: worker 실행을 끄고, 분야마다 판정이 적재된 가장 최근의 A안 실행을 켠다
  UPDATE tcm.model_run m SET is_active = false
    FROM tcm.rule r
   WHERE r.rule_version = m.rule_version AND m.data_id = 5 AND m.is_active AND r.params->>'engine' = 'worker';
  UPDATE tcm.model_run m SET is_active = true
   WHERE m.run_id IN (
     SELECT DISTINCT ON (m2.domain) m2.run_id
       FROM tcm.model_run m2 JOIN tcm.rule r USING (rule_version)
      WHERE m2.data_id = 5 AND coalesce(r.params->>'engine', '') <> 'worker'
        AND EXISTS (SELECT 1 FROM tcm.judgment j WHERE j.run_id = m2.run_id)
        AND NOT EXISTS (SELECT 1 FROM tcm.model_run x WHERE x.data_id = 5 AND x.domain = m2.domain AND x.is_active)
      ORDER BY m2.domain, m2.run_id DESC);
\endif
-- 경보는 새로 켠 실행 기준으로 다시 만든다 (이미 만든 경보는 feed_alarms가 건너뜀)
UPDATE tcm.replay_state SET fed_row = 0 WHERE data_id = 5;
COMMIT;

SELECT m.domain AS 분야, m.rule_version AS 운영_규칙, coalesce(r.params->>'engine', 'a') AS 판정, m.run_id,
       v.status AS 모델_상태
  FROM tcm.model_run m JOIN tcm.rule r USING (rule_version)
  LEFT JOIN tcm.model_version v USING (rule_version)
 WHERE m.data_id = 5 AND m.is_active ORDER BY m.domain;
