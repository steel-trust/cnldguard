-- register_worker_model.sh가 부른다. 변수: tag, path, base(기준값 파일 이름), code_commit, meta(ml/evaluate.py 결과 JSON)
-- 분야마다 규칙 1개 + 모델 버전 1개. 게이트 통과면 candidate, 탈락이면 rejected
\set ON_ERROR_STOP 1
SET client_min_messages = warning;
BEGIN;
CREATE TEMP TABLE _meta ON COMMIT DROP AS SELECT :'meta'::jsonb AS j;

WITH spec(domain, model, model_key, stand_rule) AS (VALUES
    ('reduction',  'rf',       'reduction', NULL),
    ('workroll',   'rf',       'workroll',  'wr_force_cal 최댓값'),
    ('bearing',    'catboost', 'bearing',   'br_torque_cal 최댓값'),
    ('electrical', 'lr',       'electric',  'el_power_ratio 최댓값'))
INSERT INTO tcm.rule (rule_version, domain, method, model_name, description, params)
SELECT s.domain || '-' || s.model || '-' || :'tag', s.domain, 'ml', upper(s.model),
       'B안 판정기: 이상 확률 >= ' || (m.j->'thresholds'->>s.model_key) || '이면 inspect',
       jsonb_build_object('engine', 'worker', 'feature_set', m.j->>'feature_set', 'model_key', s.model_key,
                          'threshold', (m.j->'thresholds'->>s.model_key)::float8, 'stand_rule', s.stand_rule,
                          'new_product', 'hold', 'baseline_file', :'base', 'train', 'DS3, DS4', 'source', 'external')
FROM spec s, _meta m;

INSERT INTO tcm.model_version (rule_version, domain, status, artifact_path, sha256, train_data, test_data,
                               code_commit, mlflow_run_id, params, metrics, gate)
SELECT r.rule_version, r.domain,
       CASE WHEN (m.j->'gate'->r.domain->>'passed')::boolean THEN 'candidate' ELSE 'rejected' END,
       :'path', m.j->>'sha256',
       ARRAY(SELECT jsonb_array_elements_text(m.j->'train_data')::smallint),
       (m.j->>'test_data')::smallint, :'code_commit', m.j->>'mlflow_run_id', r.params,
       m.j->'metrics'->r.domain, m.j->'gate'->r.domain
FROM tcm.rule r, _meta m
WHERE tcm.version_tag(r.rule_version) = :'tag' AND r.params->>'engine' = 'worker';
COMMIT;

SELECT domain AS 분야, rule_version AS 규칙, status AS 상태, gate->>'passed' AS 게이트,
       round((metrics->>'recall')::numeric, 3) AS 재현율, metrics->>'hold' AS 보류
FROM tcm.model_version WHERE tcm.version_tag(rule_version) = :'tag' ORDER BY domain;
\echo '4개 분야가 모두 candidate면 승인할 수 있습니다: 모델 관리 화면 또는 bash scripts/switch_judge.sh worker <태그>'
