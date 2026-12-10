-- [표면 검사 B안] 스탠드마다 표면 카메라 1대 (5대, 시뮬레이션). 긁힘이 처음 보인 카메라 = 원인 스탠드
-- 흐름: cv-worker가 재생 위치를 따라 S5 카메라 2장을 판정 → 긁힘 확정이면 S4→S1로 거슬러 원인을 찾음
--       → judgment(domain='surface')에 카메라마다 1행 (원인 = inspect, 그 뒤 = watch, 안 보임 = normal)
--       → tcm.feed_surface_alarms 로 경보 (묶음 stand:<원인 스탠드>)
-- 기존 DB에 추가: scripts/apply_surface_db.sh (볼륨 삭제 없음, 여러 번 실행해도 같음)
-- 테스트: api/tests/test_surface_db.py

-- ① 분야·카메라·데이터셋 (CV 모델은 TCM이 아닌 CR7-DET 공개 데이터로 학습·평가)
INSERT INTO tcm.domain VALUES ('surface', '표면', 'stand', false) ON CONFLICT DO NOTHING;
INSERT INTO tcm.dataset VALUES (7, 'CR7-DET 선형 긁힘 학습 514장', 'train', 514),
                               (8, 'CR7-DET 선형 긁힘 시험 91장', 'test', 91) ON CONFLICT DO NOTHING;
INSERT INTO tcm.camera (stand, name, stream_path, params)
SELECT s, 'S' || s || ' 표면 카메라 (시뮬레이션)', 'surf' || s,
       jsonb_build_object('kind', 'surface', 'video', 'cam_s' || s || '.mp4')
FROM generate_series(1, 5) s
ON CONFLICT (stream_path) DO NOTHING;

-- ② 표면 판정 진행 위치 (실행마다). 모델을 바꾸면 새 실행 → 처음부터
CREATE TABLE IF NOT EXISTS tcm.surface_state (
    run_id     BIGINT PRIMARY KEY REFERENCES tcm.model_run ON DELETE RESTRICT,
    judged_row INTEGER NOT NULL DEFAULT -1 CHECK (judged_row >= -1),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ③ 경보 묶음 검사에 표면 추가 (표면도 스탠드 단위)
CREATE OR REPLACE FUNCTION tcm.same_group(p_alarm tcm.alarm, p_judgment_id BIGINT) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT j.run_id = p_alarm.run_id AND j.domain = p_alarm.domain AND j.data_id = p_alarm.data_id
       AND j.stand IS NOT DISTINCT FROM p_alarm.stand
       AND (j.domain <> 'workroll' OR p_alarm.group_key = 'roll:' || j.roll_id)
       AND (j.domain NOT IN ('bearing', 'electrical', 'surface') OR p_alarm.group_key = 'stand:' || j.stand)
       AND (j.domain <> 'reduction' OR p_alarm.group_key = 'coil:' || j.row_num)
    FROM tcm.judgment j WHERE j.judgment_id = p_judgment_id
$$;

-- ④ 경보 만들기: 설비(코일 판정기)와 표면(cv-worker)을 나눈다 → 두 판정기가 같은 경보 행을 두고 다투지 않음
CREATE OR REPLACE FUNCTION tcm.feed_alarms_part(p_data_id SMALLINT, p_from_row INTEGER, p_to_row INTEGER, p_surface BOOLEAN)
RETURNS TABLE (created INTEGER, updated INTEGER) LANGUAGE plpgsql AS $$
DECLARE j RECORD; k VARCHAR(40); a_id BIGINT; n_new INTEGER := 0; n_upd INTEGER := 0;
BEGIN
    FOR j IN
        SELECT jj.judgment_id, jj.run_id, jj.domain, jj.data_id, jj.stand, jj.roll_id, jj.row_num
        FROM tcm.judgment jj JOIN tcm.model_run m USING (run_id)
        WHERE m.is_active AND jj.data_id = p_data_id AND jj.decision = 'inspect'
          AND (jj.domain = 'surface') = p_surface
          AND jj.row_num > p_from_row AND jj.row_num <= p_to_row
        ORDER BY jj.row_num, jj.judgment_id
    LOOP
        k := CASE j.domain WHEN 'workroll'  THEN 'roll:' || j.roll_id
                           WHEN 'reduction' THEN 'coil:' || j.row_num
                           ELSE 'stand:' || j.stand END;
        CONTINUE WHEN EXISTS (
            SELECT 1 FROM tcm.alarm x
            WHERE x.run_id = j.run_id AND x.domain = j.domain AND x.group_key = k AND NOT x.is_test
              AND coalesce(x.latest_judgment_id, x.first_judgment_id) >= j.judgment_id);

        SELECT x.alarm_id INTO a_id FROM tcm.alarm x
        WHERE x.run_id = j.run_id AND x.domain = j.domain AND x.group_key = k
          AND x.status <> 'done' AND NOT x.is_test
        FOR UPDATE;

        IF FOUND THEN
            UPDATE tcm.alarm SET latest_judgment_id = j.judgment_id WHERE alarm_id = a_id;
            n_upd := n_upd + 1;
        ELSE
            INSERT INTO tcm.alarm (run_id, domain, data_id, stand, group_key, occurrence,
                                   first_judgment_id, latest_judgment_id)
            SELECT j.run_id, j.domain, j.data_id, j.stand, k, coalesce(max(x.occurrence), 0) + 1,
                   j.judgment_id, j.judgment_id
            FROM tcm.alarm x
            WHERE x.run_id = j.run_id AND x.domain = j.domain AND x.group_key = k AND NOT x.is_test;
            n_new := n_new + 1;
        END IF;
    END LOOP;
    RETURN QUERY SELECT n_new, n_upd;
END $$;

-- 설비 경보 (기존 이름·인자 그대로, 표면 제외)
CREATE OR REPLACE FUNCTION tcm.feed_alarms(p_data_id SMALLINT, p_from_row INTEGER, p_to_row INTEGER)
RETURNS TABLE (created INTEGER, updated INTEGER) LANGUAGE sql AS $$
    SELECT * FROM tcm.feed_alarms_part(p_data_id, p_from_row, p_to_row, false)
$$;
-- 표면 경보 (cv-worker 전용)
CREATE OR REPLACE FUNCTION tcm.feed_surface_alarms(p_data_id SMALLINT, p_from_row INTEGER, p_to_row INTEGER)
RETURNS TABLE (created INTEGER, updated INTEGER) LANGUAGE sql AS $$
    SELECT * FROM tcm.feed_alarms_part(p_data_id, p_from_row, p_to_row, true)
$$;

-- ⑤ 표면 판정기 계정은 표면 판정만 쓸 수 있다 (권한은 16_cv_role.sh)
CREATE OR REPLACE FUNCTION tcm.fn_judgment_cv_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_user = 'coldguard_cv' AND NEW.domain <> 'surface' THEN
        RAISE EXCEPTION '표면 판정기는 표면 판정만 쓸 수 있습니다 (%)', NEW.domain USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_judgment_cv_guard ON tcm.judgment;
CREATE TRIGGER trg_judgment_cv_guard BEFORE INSERT ON tcm.judgment FOR EACH ROW EXECUTE FUNCTION tcm.fn_judgment_cv_guard();

-- API: 표면 진행 위치 읽기 (화면 표시)
GRANT SELECT ON tcm.surface_state TO coldguard_api;
