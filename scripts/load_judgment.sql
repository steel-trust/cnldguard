-- load_judgment.sh가 분야마다 한 번 부른다. 변수: domain, rule, rules(json), metrics(json)
SET client_min_messages = warning;

-- 0. 확인: 파일 5 적재 여부, 이미 넣은 규칙인지
SELECT count(*) = 20005 AS d5_ok FROM tcm.coil WHERE data_id = 5 \gset
\if :d5_ok
\else
  \echo '  파일 5가 아직 적재되지 않았습니다. 먼저 scripts/load_tcm.sh 5 를 실행하세요.'
  \quit
\endif
SELECT EXISTS (SELECT 1 FROM tcm.model_run WHERE rule_version = :'rule' AND data_id = 5) AS done \gset
\if :done
  \echo '  이미 적재된 규칙 버전입니다. 건너뜁니다.'
  \quit
\endif

BEGIN;

-- 1. 규칙 (rules.json에서 이 규칙만)
INSERT INTO tcm.rule (rule_version, domain, method, model_name, description, params)
SELECT r->>'rule_version', r->>'domain', r->>'method', r->>'model_name', r->>'description', coalesce(r->'params', '{}')
FROM jsonb_array_elements(:'rules'::jsonb) r
WHERE r->>'rule_version' = :'rule'
ON CONFLICT (rule_version) DO NOTHING;

SELECT EXISTS (SELECT 1 FROM tcm.rule WHERE rule_version = :'rule' AND domain = :'domain') AS rule_ok \gset
\if :rule_ok
\else
  \echo '  rules.json에 이 규칙이 없거나 분야가 다릅니다.'
  ROLLBACK;
  \quit
\endif

-- 2. 실행: 같은 파일·분야의 기존 활성 실행은 끄고 새 실행을 켠다
UPDATE tcm.model_run SET is_active = false WHERE data_id = 5 AND domain = :'domain' AND is_active;
INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
VALUES (:'rule', :'domain', 5, true, '데이터팀 db_export 적재') RETURNING run_id \gset

-- 3. 판정: 코일 ID·롤 ID는 DB에서 찾는다. 필수 열 밖의 열은 features(JSON)로 묶는다
INSERT INTO tcm.judgment (run_id, domain, coil_id, data_id, row_num, stand, roll_id,
                          score, prob, decision, product_is_new, features)
SELECT :run_id, :'domain', c.coil_id, c.data_id, c.row_num, s.stand,
       CASE WHEN :'domain' = 'workroll' THEN cs.roll_id END,
       s.score, s.prob, s.decision, s.is_new, f.features
FROM stg.jd j
CROSS JOIN LATERAL (
    SELECT to_jsonb(j) AS doc) d
CROSS JOIN LATERAL (
    SELECT (d.doc->>'row_num')::int                          AS row_num,
           nullif(d.doc->>'stand', '')::smallint             AS stand,
           nullif(d.doc->>'score', '')::real                 AS score,
           nullif(d.doc->>'prob', '')::real                  AS prob,
           d.doc->>'decision'                                AS decision,
           coalesce(nullif(lower(d.doc->>'product_is_new'), '')::boolean, false) AS is_new) s
JOIN tcm.coil c ON c.data_id = 5 AND c.row_num = s.row_num
LEFT JOIN tcm.coil_stand cs ON cs.coil_id = c.coil_id AND cs.stand = s.stand
CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_object_agg(e.key,
               CASE WHEN e.value ~ '^-?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?$' THEN to_jsonb(e.value::numeric)
                    WHEN lower(e.value) IN ('true', 'false') THEN to_jsonb(lower(e.value)::boolean)
                    ELSE to_jsonb(e.value) END)
             FILTER (WHERE e.value IS NOT NULL AND e.value <> ''), '{}') AS features
    FROM jsonb_each_text(d.doc - ARRAY['data_id', 'row_num', 'stand', 'score', 'prob', 'decision', 'product_is_new']) e) f
ORDER BY s.row_num, s.stand;

-- 4. 검증: 행 수가 기대값(압하 20,005 / 나머지 100,025)이고 하나도 빠지지 않았는지
SELECT (SELECT count(*) FROM stg.jd) = CASE WHEN :'domain' = 'reduction' THEN 20005 ELSE 100025 END
   AND (SELECT count(*) FROM stg.jd) = (SELECT count(*) FROM tcm.judgment WHERE run_id = :run_id) AS count_ok \gset
\if :count_ok
\else
  \echo '  행 수가 맞지 않습니다. 전부 취소합니다.'
  ROLLBACK;
  \quit
\endif

-- 5. 성능 요약
INSERT INTO tcm.report (run_id, metrics)
SELECT :run_id, (:'metrics'::jsonb) -> :'domain'
WHERE (:'metrics'::jsonb) ? :'domain';

COMMIT;

SELECT format('  완료: 실행 %s, 판정 %s행 (inspect %s, hold %s)', :run_id, count(*),
              count(*) FILTER (WHERE decision = 'inspect'), count(*) FILTER (WHERE decision = 'hold'))
FROM tcm.judgment WHERE run_id = :run_id \gset msg_
\echo :msg_format
