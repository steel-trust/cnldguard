-- ⑪ 판정 → 경보: 재생 위치가 움직일 때 그 구간의 점검(inspect) 판정을 경보로 만든다
--    실시간 운영에서 코일이 들어올 때마다 하는 일과 같은 규칙이다
--    묶음: 작업롤 = 같은 롤, 베어링·전기 = 같은 스탠드, 압하 = 코일 하나
--    같은 묶음에 아직 닫히지 않은 경보가 있으면 새로 만들지 않고 최신 판정만 갱신한다
--    사용: SELECT * FROM tcm.feed_alarms(5, 이전_재생위치, 새_재생위치);   -- (from, to] 구간
CREATE FUNCTION tcm.feed_alarms(p_data_id SMALLINT, p_from_row INTEGER, p_to_row INTEGER)
RETURNS TABLE (created INTEGER, updated INTEGER) LANGUAGE plpgsql AS $$
DECLARE j RECORD; k VARCHAR(40); a_id BIGINT; n_new INTEGER := 0; n_upd INTEGER := 0;
BEGIN
    FOR j IN
        SELECT jj.judgment_id, jj.run_id, jj.domain, jj.data_id, jj.stand, jj.roll_id, jj.row_num
        FROM tcm.judgment jj JOIN tcm.model_run m USING (run_id)
        WHERE m.is_active AND jj.data_id = p_data_id AND jj.decision = 'inspect'
          AND jj.row_num > p_from_row AND jj.row_num <= p_to_row
        ORDER BY jj.row_num, jj.judgment_id
    LOOP
        k := CASE j.domain WHEN 'workroll'  THEN 'roll:' || j.roll_id
                           WHEN 'reduction' THEN 'coil:' || j.row_num
                           ELSE 'stand:' || j.stand END;
        -- 이미 반영한 판정이면 건너뛴다 (같은 구간을 두 번 불러도 안전)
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
