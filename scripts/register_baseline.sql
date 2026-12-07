-- 데이터팀 v2 모델 4개를 레지스트리 기준선으로 등록하고 운영(active)으로 올린다
-- register_baseline.sh가 부른다. 변수: rules(json), metrics(json), path, sha
-- 이미 등록된 규칙 버전은 건너뛴다 (여러 번 실행해도 같음)
\set ON_ERROR_STOP 1
SET client_min_messages = warning;

SELECT user_id AS admin_id FROM tcm.app_user WHERE role = 'admin' AND is_active ORDER BY user_id LIMIT 1 \gset

BEGIN;

-- 1. 후보 등록: 규칙·파라미터는 rules.json, 지표는 metrics.json(같은 테스트셋 DS5)
INSERT INTO tcm.model_version (rule_version, domain, artifact_path, sha256, train_data, test_data, params, metrics, gate)
SELECT r->>'rule_version', r->>'domain', :'path', :'sha', '{3,4}', 5,
       coalesce(r->'params', '{}'),
       coalesce((:'metrics'::jsonb) -> (r->>'domain'), '{}'),
       jsonb_build_object('passed', true, 'baseline', true,
                          'note', '데이터팀 v2 기준선 (db_export). 이후 후보는 이 지표와 비교한다')
  FROM jsonb_array_elements(:'rules'::jsonb) r
 WHERE NOT EXISTS (SELECT 1 FROM tcm.model_version v WHERE v.rule_version = r->>'rule_version');

-- 2. 운영 모델이 아직 없는 분야만 기준선을 승격 (관리자 이름으로, 승인 기록이 남는다)
SELECT v.domain, p.status
  FROM tcm.model_version v
 CROSS JOIN LATERAL tcm.promote_version(v.version_id, :admin_id) p
 WHERE v.status = 'candidate' AND (v.gate->>'baseline')::boolean
   AND NOT EXISTS (SELECT 1 FROM tcm.model_version a WHERE a.domain = v.domain AND a.status = 'active');

COMMIT;

-- 3. 확인
SELECT domain AS 분야, rule_version AS 규칙, status AS 상태, left(sha256, 12) AS sha256_앞12,
       round((metrics->>'recall')::numeric, 3) AS recall,
       round((metrics->>'false_alarm_per_1000_normal')::numeric, 2) AS 오경보_1000당
  FROM tcm.model_version ORDER BY domain, version_id;
