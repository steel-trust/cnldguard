-- register_worker_model.sh가 부른다. 변수: tag, sha, path, base(기준값 파일 이름), code_commit
-- 분야마다 규칙 1개 + 모델 버전(candidate) 1개. 이미 있으면 건너뛴다
\set ON_ERROR_STOP 1
SET client_min_messages = warning;
BEGIN;

WITH spec(domain, model, model_key, threshold, stand_rule) AS (VALUES
    ('reduction',  'rf',       'reduction', 0.5,                NULL),
    ('workroll',   'rf',       'workroll',  0.7428571428571429, 'wr_force_cal 최댓값'),
    ('bearing',    'catboost', 'bearing',   0.917357,           'br_torque_cal 최댓값'),
    ('electrical', 'lr',       'electric',  0.5,                'el_power_ratio 최댓값'))
INSERT INTO tcm.rule (rule_version, domain, method, model_name, description, params)
SELECT s.domain || '-' || s.model || '-' || :'tag', s.domain, 'ml', upper(s.model),
       'B안 판정기: 이상 확률 >= ' || s.threshold || '이면 inspect',
       jsonb_build_object('engine', 'worker', 'feature_set', 'fs_v3', 'model_key', s.model_key,
                          'threshold', s.threshold, 'stand_rule', s.stand_rule, 'new_product', 'hold',
                          'baseline_file', :'base', 'train', 'DS3, DS4')
FROM spec s
ON CONFLICT (rule_version) DO NOTHING;

INSERT INTO tcm.model_version (rule_version, domain, artifact_path, sha256, train_data, test_data,
                               code_commit, params, metrics, gate)
SELECT r.rule_version, r.domain, :'path', :'sha', '{3,4}', 5, :'code_commit', r.params, '{}',
       jsonb_build_object('passed', true, 'manual', true,
                          'note', '게이트 자동 평가 전 수동 등록. 승인 전 성능 확인 필요')
FROM tcm.rule r
WHERE r.rule_version LIKE '%-' || :'tag' AND r.params->>'engine' = 'worker'
  AND NOT EXISTS (SELECT 1 FROM tcm.model_version v WHERE v.rule_version = r.rule_version);

COMMIT;

SELECT domain AS 분야, rule_version AS 규칙, status AS 상태, left(sha256, 12) AS sha256_앞12
FROM tcm.model_version ORDER BY domain, version_id;
