-- load_tcm.sql — stg.raw(한 데이터셋) → product · coil · roll · coil_stand
-- 실행: psql -v data_id=5 < scripts/load_tcm.sql   (load_tcm.sh가 대신 실행)
-- 롤 규칙: 마일리지 0인 코일 = 새 롤의 첫 코일 (파일 첫 코일은 항상 새 롤)
\set ON_ERROR_STOP on

-- 0) 이미 들어간 데이터셋이면 멈춘다 (중복 적재 방지)
SELECT count(*) > 0 AS already FROM tcm.coil WHERE data_id = :data_id \gset
\if :already
  \echo '데이터셋 ' :data_id ' 은 이미 적재되어 있습니다. 다시 넣으려면 DB를 비우고 시작하세요.'
  DROP TABLE stg.raw;
  \quit
\endif

BEGIN;

-- 1) 줄 번호 붙이기 (파일 순서 = 시간 순서, 0부터)
CREATE TEMP TABLE r ON COMMIT DROP AS
SELECT (row_number() OVER (ORDER BY ctid) - 1)::int AS row_num, * FROM stg.raw;

-- 2) 제품: 속성 5개가 같으면 같은 제품. 새 제품만 번호를 이어서 붙인다
INSERT INTO tcm.product (product_id, thickness_entry, thickness_exit, width, ys_entry, ys_exit)
SELECT (SELECT coalesce(max(product_id), 0) FROM tcm.product) + row_number() OVER (ORDER BY p.first_row),
       p.thickness_entry, p.thickness_exit, p.width, p.ys_entry, p.ys_exit
FROM (SELECT thickness_entry, thickness_exit, width, ys_entry, ys_exit, min(row_num) AS first_row
      FROM r GROUP BY 1, 2, 3, 4, 5) p
WHERE NOT EXISTS (SELECT 1 FROM tcm.product q
                  WHERE (q.thickness_entry, q.thickness_exit, q.width, q.ys_entry, q.ys_exit)
                      = (p.thickness_entry, p.thickness_exit, p.width, p.ys_entry, p.ys_exit));

-- 3) 코일
INSERT INTO tcm.coil (data_id, row_num, product_id, tension_0)
SELECT :data_id, r.row_num, p.product_id, r.tension_0
FROM r JOIN tcm.product p USING (thickness_entry, thickness_exit, width, ys_entry, ys_exit)
ORDER BY r.row_num;

-- 4) 스탠드별로 펼치고 롤 번호·장착 후 순번 계산
CREATE TEMP TABLE cs ON COMMIT DROP AS
SELECT r.row_num, s.stand,
       (ARRAY[r.work_roll_diam_1, r.work_roll_diam_2, r.work_roll_diam_3, r.work_roll_diam_4, r.work_roll_diam_5])[s.stand] AS work_roll_diam,
       (ARRAY[r.work_roll_mileage_1, r.work_roll_mileage_2, r.work_roll_mileage_3, r.work_roll_mileage_4, r.work_roll_mileage_5])[s.stand] AS work_roll_mileage,
       (ARRAY[r.reduction_1, r.reduction_2, r.reduction_3, r.reduction_4, r.reduction_5])[s.stand] AS reduction,
       (ARRAY[r.tension_1, r.tension_2, r.tension_3, r.tension_4, r.tension_5])[s.stand] AS tension_exit,
       (ARRAY[r.roll_speed_1, r.roll_speed_2, r.roll_speed_3, r.roll_speed_4, r.roll_speed_5])[s.stand] AS roll_speed,
       (ARRAY[r.force_1, r.force_2, r.force_3, r.force_4, r.force_5])[s.stand] AS force,
       (ARRAY[r.torque_1, r.torque_2, r.torque_3, r.torque_4, r.torque_5])[s.stand] AS torque,
       (ARRAY[r.gap_1, r.gap_2, r.gap_3, r.gap_4, r.gap_5])[s.stand] AS gap,
       (ARRAY[r.motor_power_1, r.motor_power_2, r.motor_power_3, r.motor_power_4, r.motor_power_5])[s.stand] AS motor_power
FROM r CROSS JOIN generate_series(1, 5) AS s(stand);

CREATE TEMP TABLE cs2 ON COMMIT DROP AS
SELECT *, sum(CASE WHEN work_roll_mileage = 0 OR row_num = 0 THEN 1 ELSE 0 END)
            OVER (PARTITION BY stand ORDER BY row_num) AS roll_campaign
FROM cs;

-- 5) 롤 (장착 시점 정보만)
INSERT INTO tcm.roll (data_id, stand, roll_campaign, first_row_num)
SELECT :data_id, stand, roll_campaign, min(row_num)
FROM cs2 GROUP BY stand, roll_campaign ORDER BY stand, roll_campaign;

-- 6) 스탠드 측정값 (트리거가 롤·스탠드·파일이 맞는지 한 줄씩 검사)
INSERT INTO tcm.coil_stand (coil_id, stand, roll_id, roll_campaign, coils_since_install,
       work_roll_diam, work_roll_mileage, reduction, tension_exit, roll_speed, force, torque, gap, motor_power)
SELECT c.coil_id, x.stand, rl.roll_id, x.roll_campaign,
       row_number() OVER (PARTITION BY x.stand, x.roll_campaign ORDER BY x.row_num),
       x.work_roll_diam, x.work_roll_mileage, x.reduction, x.tension_exit, x.roll_speed,
       x.force, x.torque, x.gap, x.motor_power
FROM cs2 x
JOIN tcm.coil c ON c.data_id = :data_id AND c.row_num = x.row_num
JOIN tcm.roll rl ON rl.data_id = :data_id AND rl.stand = x.stand AND rl.roll_campaign = x.roll_campaign
ORDER BY x.stand, x.row_num;

-- 7) 검증: 하나라도 틀리면 전부 취소
CREATE TEMP TABLE v ON COMMIT DROP AS
SELECT '코일 수 = 예상 행 수' AS 항목,
       (SELECT count(*) FROM tcm.coil WHERE data_id = :data_id)::text AS 값,
       (SELECT count(*) FROM tcm.coil WHERE data_id = :data_id)
         = (SELECT expected_rows FROM tcm.dataset WHERE data_id = :data_id) AS ok
UNION ALL
SELECT '스탠드 측정값 = 코일 × 5',
       (SELECT count(*) FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id) WHERE c.data_id = :data_id)::text,
       (SELECT count(*) FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id) WHERE c.data_id = :data_id)
         = 5 * (SELECT count(*) FROM tcm.coil WHERE data_id = :data_id)
UNION ALL
SELECT '스탠드 ' || s || ' 롤 수 = 마일리지 0 코일 수',
       (SELECT count(*) FROM tcm.roll WHERE data_id = :data_id AND stand = s) || ' / ' ||
       (SELECT count(*) FROM cs WHERE stand = s AND work_roll_mileage = 0),
       (SELECT count(*) FROM tcm.roll WHERE data_id = :data_id AND stand = s)
         = (SELECT count(*) FROM cs WHERE stand = s AND (work_roll_mileage = 0 OR row_num = 0))
FROM generate_series(1, 5) s
UNION ALL
SELECT '새 롤 첫 코일 마일리지 = 0 (파일 첫 롤 제외)',
       (SELECT count(*) FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id)
         WHERE c.data_id = :data_id AND cs.coils_since_install = 1 AND cs.roll_campaign > 1 AND cs.work_roll_mileage <> 0)::text || '건 위반',
       NOT EXISTS (SELECT 1 FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id)
         WHERE c.data_id = :data_id AND cs.coils_since_install = 1 AND cs.roll_campaign > 1 AND cs.work_roll_mileage <> 0)
UNION ALL
SELECT '제품 종류 수 (이 데이터셋)',
       (SELECT count(DISTINCT product_id) FROM tcm.coil WHERE data_id = :data_id)::text, true;

SELECT 항목, 값, CASE WHEN ok THEN '통과' ELSE '실패' END AS 결과 FROM v;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM v WHERE NOT ok) THEN
    RAISE EXCEPTION '검증 실패 — 적재를 모두 취소합니다';
  END IF;
END $$;

COMMIT;
DROP TABLE stg.raw;   -- 임시 표는 비운다 (원본 CSV는 서버에 남기지 않음)
\echo '적재 완료: 데이터셋 ' :data_id
