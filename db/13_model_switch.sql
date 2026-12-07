-- [MLOps] 모델 묶음 전환: 승인(activate)·되돌리기(rollback)를 한 트랜잭션으로
-- 모델 4개(압하·작업롤·베어링·전기)는 한 파일(model.pkl)로 함께 움직이므로, 버전 태그(v2, v3, v4 …) 단위로 바꾼다
--   1) 분야마다 promote_version (관리자 확인·잠금·승인 기록은 09의 함수가 맡음)
--   2) 그 분야의 운영 실행(model_run)을 새 모델 규칙으로 바꿈
--        worker 규칙(B안 판정기) → 새 실행을 만들고 판정기가 처음부터 채움 (기준선 상태도 처음부터)
--        그 밖의 규칙(A안, 판정 미리 적재) → 판정이 적재된 가장 최근 실행을 다시 켬
--   3) 경보는 새 실행 기준으로 다시 만든다 (replay_state.fed_row = 0, 이미 만든 경보는 feed_alarms가 건너뜀)
-- API(coldguard_api)는 이 두 함수만 실행할 수 있다. 실행·기준선 표를 직접 고칠 권한은 없다
-- 기존 DB에 추가할 때: scripts/apply_bworker_db.sh (이 파일도 함께 적용)

-- 규칙 이름의 마지막 조각 = 버전 태그 (reduction-rf-v3 → v3)
CREATE OR REPLACE FUNCTION tcm.version_tag(p_rule VARCHAR) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$ SELECT substring(p_rule FROM '[^-]+$') $$;

-- 내부용: 한 분야의 운영 실행을 규칙 p_rule로 바꾼다
CREATE OR REPLACE FUNCTION tcm._switch_run(p_domain VARCHAR, p_rule VARCHAR, p_data SMALLINT)
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = tcm, pg_temp AS $$
DECLARE is_worker BOOLEAN; rid BIGINT;
BEGIN
    SELECT coalesce(params->>'engine', '') = 'worker' INTO is_worker FROM tcm.rule WHERE rule_version = p_rule;
    IF is_worker THEN
        UPDATE tcm.model_run SET is_active = false WHERE data_id = p_data AND domain = p_domain AND is_active;
        INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
        VALUES (p_rule, p_domain, p_data, true, 'B안 판정기 (' || tcm.version_tag(p_rule) || ')')
        RETURNING run_id INTO rid;
    ELSE
        SELECT m.run_id INTO rid FROM tcm.model_run m
         WHERE m.rule_version = p_rule AND m.data_id = p_data
           AND EXISTS (SELECT 1 FROM tcm.judgment j WHERE j.run_id = m.run_id)
         ORDER BY m.run_id DESC LIMIT 1;
        IF rid IS NULL THEN
            RAISE EXCEPTION '% 규칙의 판정이 적재된 실행이 없습니다 (A안 모델은 판정을 먼저 적재해야 함)', p_rule
                  USING ERRCODE = 'no_data_found';
        END IF;
        UPDATE tcm.model_run SET is_active = false WHERE data_id = p_data AND domain = p_domain AND is_active AND run_id <> rid;
        UPDATE tcm.model_run SET is_active = true WHERE run_id = rid AND NOT is_active;
    END IF;
    RETURN rid;
END $$;

-- 승인: 태그 p_tag의 4개 분야를 운영으로 (모두 게이트 통과여야 함)
CREATE OR REPLACE FUNCTION tcm.activate_model(p_tag TEXT, p_user_id BIGINT, p_data SMALLINT DEFAULT 5)
RETURNS TABLE (domain VARCHAR, rule_version VARCHAR, version_id BIGINT, run_id BIGINT, engine TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = tcm, pg_temp AS $$
DECLARE r RECORD; n INT; ok INT; any_worker BOOLEAN := false;
BEGIN
    IF p_data = 6 THEN
        RAISE EXCEPTION '파일 6은 QA 전용입니다' USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*), count(*) FILTER (WHERE v.status IN ('candidate', 'retired'))
      INTO n, ok
      FROM tcm.model_version v WHERE tcm.version_tag(v.rule_version) = p_tag;
    IF n = 0 THEN
        RAISE EXCEPTION '버전 %이(가) 없습니다', p_tag USING ERRCODE = 'no_data_found';
    END IF;
    IF n <> 4 OR ok <> 4 THEN
        RAISE EXCEPTION '버전 %: 4개 분야가 모두 승인 가능 상태여야 합니다 (게이트 탈락·이미 운영 중 포함, %/%개)', p_tag, ok, n
              USING ERRCODE = 'check_violation';
    END IF;
    FOR r IN SELECT v.version_id AS vid, v.domain AS d, v.rule_version AS rv,
                    coalesce(ru.params->>'engine', 'a') AS eng
               FROM tcm.model_version v JOIN tcm.rule ru ON ru.rule_version = v.rule_version
              WHERE tcm.version_tag(v.rule_version) = p_tag ORDER BY v.domain
    LOOP
        PERFORM tcm.promote_version(r.vid, p_user_id);          -- 관리자 확인·잠금·승인 기록
        domain := r.d; rule_version := r.rv; version_id := r.vid; engine := r.eng;
        run_id := tcm._switch_run(r.d, r.rv, p_data);
        any_worker := any_worker OR r.eng = 'worker';
        RETURN NEXT;
    END LOOP;
    IF any_worker THEN                                           -- 새 판정 실행은 기준선도 처음부터
        UPDATE tcm.feature_baseline SET is_current = false, updated_at = now() WHERE data_id = p_data AND is_current;
    END IF;
    UPDATE tcm.replay_state SET fed_row = 0 WHERE data_id = p_data;
END $$;

-- 되돌리기: 4개 분야 모두 직전 운영 모델로
CREATE OR REPLACE FUNCTION tcm.rollback_model(p_user_id BIGINT, p_data SMALLINT DEFAULT 5)
RETURNS TABLE (domain VARCHAR, rule_version VARCHAR, version_id BIGINT, run_id BIGINT, engine TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = tcm, pg_temp AS $$
DECLARE d VARCHAR; v tcm.model_version; eng TEXT; any_worker BOOLEAN := false;
BEGIN
    FOREACH d IN ARRAY ARRAY['bearing', 'electrical', 'reduction', 'workroll'] LOOP
        v := tcm.rollback_domain(d, p_user_id);                  -- 관리자 확인·잠금·승인 기록, 이전 버전 없으면 오류
        SELECT coalesce(params->>'engine', 'a') INTO eng FROM tcm.rule ru WHERE ru.rule_version = v.rule_version;
        domain := d; rule_version := v.rule_version; version_id := v.version_id; engine := eng;
        run_id := tcm._switch_run(d, v.rule_version, p_data);
        any_worker := any_worker OR eng = 'worker';
        RETURN NEXT;
    END LOOP;
    IF any_worker THEN
        UPDATE tcm.feature_baseline SET is_current = false, updated_at = now() WHERE data_id = p_data AND is_current;
    END IF;
    UPDATE tcm.replay_state SET fed_row = 0 WHERE data_id = p_data;
END $$;

REVOKE ALL ON FUNCTION tcm._switch_run(VARCHAR, VARCHAR, SMALLINT),
                       tcm.activate_model(TEXT, BIGINT, SMALLINT),
                       tcm.rollback_model(BIGINT, SMALLINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tcm.activate_model(TEXT, BIGINT, SMALLINT),
                          tcm.rollback_model(BIGINT, SMALLINT) TO coldguard_api;
