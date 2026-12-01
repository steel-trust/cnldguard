-- 테스트용 작은 세계: 코일 71개(행 90~160), 스탠드 5개, 분야 4개의 판정
-- 테스트 DB에서만 쓴다 (시연·운영 DB에는 만들지 않음)
--
-- 점검(inspect) 판정 위치 (나머지는 모두 normal)
--   행 101, 102 : 베어링 S2        → 경보 1개 (stand:2, 최신 판정이 102로 갱신)
--   행 103      : 작업롤 S3        → 경보 1개 (roll:<S3 롤>)
--   행 104      : 압하             → 경보 1개 (coil:104)
--   행 105      : 압하             → 경보 1개 (coil:105)
--   행 106      : 전기 S1          → 경보 1개 (stand:1)
--   행 150      : 베어링 S4        → 재생 위치가 150 이상일 때만 보여야 함 (미래 차단 확인용)
CREATE SCHEMA IF NOT EXISTS test;

CREATE OR REPLACE FUNCTION test.make_world(p_data_id SMALLINT, p_first INTEGER DEFAULT 90, p_last INTEGER DEFAULT 160)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    s SMALLINT; r INTEGER; c BIGINT; d TEXT; v TEXT; run BIGINT;
    rolls BIGINT[] := '{}'; runs JSONB := '{}';
    insp BOOLEAN;
BEGIN
    INSERT INTO tcm.product VALUES (1, 2.5, 0.5, 1200, 300, 600) ON CONFLICT DO NOTHING;

    FOR s IN 1..5 LOOP
        INSERT INTO tcm.roll (data_id, stand, roll_campaign, first_row_num)
        VALUES (p_data_id, s, 1, p_first) RETURNING roll_id INTO c;
        rolls := rolls || c;
    END LOOP;

    FOREACH d IN ARRAY ARRAY['workroll', 'bearing', 'electrical', 'reduction'] LOOP
        v := d || '-test-d' || p_data_id;
        INSERT INTO tcm.rule (rule_version, domain, method, model_name, params)
        VALUES (v, d, 'ml', 'TestModel', '{"threshold": 0.5}');
        INSERT INTO tcm.model_run (rule_version, domain, data_id, is_active, note)
        VALUES (v, d, p_data_id, true, 'pytest') RETURNING run_id INTO run;
        runs := runs || jsonb_build_object(d, run);
    END LOOP;

    FOR r IN p_first..p_last LOOP
        INSERT INTO tcm.coil (data_id, row_num, product_id, tension_0)
        VALUES (p_data_id, r, 1, 50000) RETURNING coil_id INTO c;

        FOR s IN 1..5 LOOP
            INSERT INTO tcm.coil_stand (coil_id, stand, roll_id, roll_campaign, coils_since_install,
                                        work_roll_diam, work_roll_mileage, reduction, tension_exit,
                                        roll_speed, force, torque, gap, motor_power)
            VALUES (c, s, rolls[s], 1, r - p_first + 1, 560, (r - p_first) * 0.5, 0.2, 100000 + s,
                    5 + s, 1e7, 1e5, 1.0, 3000);
        END LOOP;

        insp := r IN (104, 105);
        INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, score, prob, decision)
        VALUES ((runs->>'reduction')::bigint, 'reduction', c, NULL,
                CASE WHEN insp THEN 5 ELSE 0 END, CASE WHEN insp THEN 0.9 ELSE 0.1 END,
                CASE WHEN insp THEN 'inspect' ELSE 'normal' END);

        FOR s IN 1..5 LOOP
            FOREACH d IN ARRAY ARRAY['workroll', 'bearing', 'electrical'] LOOP
                insp := (d = 'bearing'    AND s = 2 AND r IN (101, 102))
                     OR (d = 'workroll'   AND s = 3 AND r = 103)
                     OR (d = 'electrical' AND s = 1 AND r = 106)
                     OR (d = 'bearing'    AND s = 4 AND r = 150);
                INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, roll_id, score, prob, decision)
                VALUES ((runs->>d)::bigint, d, c, s, CASE WHEN d = 'workroll' THEN rolls[s] END,
                        CASE WHEN insp THEN 5 ELSE 0 END, CASE WHEN insp THEN 0.9 ELSE 0.1 END,
                        CASE WHEN insp THEN 'inspect' ELSE 'normal' END);
            END LOOP;
        END LOOP;
    END LOOP;
END $$;
