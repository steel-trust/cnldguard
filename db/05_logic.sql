-- [규칙은 트리거와 함수로] FK 대신 여기서 '같은 롤·같은 분야' 정합성과 트랜잭션을 지킨다
-- 규칙을 바꿀 때 표 구조를 건드리지 않고 이 파일만 고치면 된다

-- ① 판정 저장 전: 코일·스탠드·롤이 실제 측정값과 맞는지 확인하고 조회용 칸을 채운다
CREATE FUNCTION tcm.fn_judgment_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cs_roll BIGINT; run_domain VARCHAR(20);
BEGIN
    SELECT data_id, row_num INTO NEW.data_id, NEW.row_num FROM tcm.coil WHERE coil_id = NEW.coil_id;
    SELECT domain INTO run_domain FROM tcm.model_run WHERE run_id = NEW.run_id;
    IF run_domain IS DISTINCT FROM NEW.domain THEN
        RAISE EXCEPTION '판정 분야(%)가 실행 분야(%)와 다릅니다', NEW.domain, run_domain USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.stand IS NOT NULL THEN
        SELECT roll_id INTO cs_roll FROM tcm.coil_stand WHERE coil_id = NEW.coil_id AND stand = NEW.stand;
        IF cs_roll IS NULL THEN
            RAISE EXCEPTION '측정값이 없는 코일·스탠드입니다' USING ERRCODE = 'foreign_key_violation';
        END IF;
        IF NEW.domain = 'workroll' AND NEW.roll_id IS DISTINCT FROM cs_roll THEN
            RAISE EXCEPTION '판정의 롤(%)이 측정값의 롤(%)과 다릅니다', NEW.roll_id, cs_roll USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_judgment_check BEFORE INSERT OR UPDATE ON tcm.judgment FOR EACH ROW EXECUTE FUNCTION tcm.fn_judgment_check();

-- 판정 하나가 경보의 같은 묶음(같은 실행·분야·롤/스탠드)에 속하는지
CREATE FUNCTION tcm.same_group(p_alarm tcm.alarm, p_judgment_id BIGINT) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT j.run_id = p_alarm.run_id AND j.domain = p_alarm.domain AND j.data_id = p_alarm.data_id
       AND j.stand IS NOT DISTINCT FROM p_alarm.stand
       AND (j.domain <> 'workroll' OR p_alarm.group_key = 'roll:' || j.roll_id)
       AND (j.domain NOT IN ('bearing', 'electrical') OR p_alarm.group_key = 'stand:' || j.stand)
       AND (j.domain <> 'reduction' OR p_alarm.group_key = 'coil:' || j.row_num)   -- 압하 = 코일 단위 단발
    FROM tcm.judgment j WHERE j.judgment_id = p_judgment_id
$$;

-- ② 경보 저장 전: 최초·최신 판정이 같은 묶음인지
CREATE FUNCTION tcm.fn_alarm_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT NEW.is_test THEN
        IF NOT coalesce(tcm.same_group(NEW, NEW.first_judgment_id), false)
           OR (NEW.latest_judgment_id IS NOT NULL AND NOT coalesce(tcm.same_group(NEW, NEW.latest_judgment_id), false)) THEN
            RAISE EXCEPTION '경보에 다른 롤·스탠드·실행의 판정을 연결할 수 없습니다' USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' THEN NEW.updated_at := now(); END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_alarm_check BEFORE INSERT OR UPDATE ON tcm.alarm FOR EACH ROW EXECUTE FUNCTION tcm.fn_alarm_check();

-- ③ 조치: 근거 판정이 같은 묶음인지 확인 → 경보 상태 변경 (한 트랜잭션, 순서 위반이면 전부 취소)
CREATE FUNCTION tcm.fn_action_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a tcm.alarm; nxt VARCHAR(20);
BEGIN
    SELECT * INTO a FROM tcm.alarm WHERE alarm_id = NEW.alarm_id FOR UPDATE;      -- 동시 클릭 대비 잠금
    IF NEW.basis_judgment_id IS NOT NULL AND NOT coalesce(tcm.same_group(a, NEW.basis_judgment_id), false) THEN
        RAISE EXCEPTION '조치 근거는 같은 경보 묶음의 판정이어야 합니다' USING ERRCODE = 'check_violation';
    END IF;
    -- 교체 요청: 결정 대기 중인 요청이 있으면 또 못 함 / 조치 완료: 대기 중 요청이 있으면 먼저 결정
    IF NEW.action_type IN ('replace_request', 'resolve') AND EXISTS (
         SELECT 1 FROM tcm.action r LEFT JOIN tcm.approval p USING (action_id)
         WHERE r.alarm_id = NEW.alarm_id AND r.action_type = 'replace_request'
           AND r.action_id <> NEW.action_id AND p.action_id IS NULL) THEN
        RAISE EXCEPTION '결정을 기다리는 교체 요청이 있습니다' USING ERRCODE = 'check_violation';
    END IF;
    nxt := CASE
        WHEN NEW.action_type = 'acknowledge'     AND a.status = 'open'                                  THEN 'acknowledged'
        WHEN NEW.action_type = 'inspect_start'   AND a.status IN ('open', 'acknowledged')               THEN 'in_progress'
        WHEN NEW.action_type = 'replace_request' AND a.status IN ('acknowledged', 'in_progress')        THEN 'in_progress'
        WHEN NEW.action_type = 'resolve'         AND a.status = 'in_progress'                           THEN 'done'
        WHEN NEW.action_type = 'false_alarm'     AND a.status IN ('open', 'acknowledged', 'in_progress') THEN 'done'
    END;
    IF nxt IS NULL THEN
        RAISE EXCEPTION '경보 상태 %에서는 % 조치를 할 수 없습니다', a.status, NEW.action_type USING ERRCODE = 'check_violation';
    END IF;
    UPDATE tcm.alarm SET status = nxt WHERE alarm_id = NEW.alarm_id;
    RETURN NEW;   -- 조치 행 저장이 실패하면(중복 등) 위 상태 변경도 같이 취소된다
END $$;
-- BEFORE로 둔 이유: 조치 행의 FK 검사가 경보 행에 공유 잠금을 먼저 걸면, 두 사람이 동시에 누를 때
-- 둘 다 공유 잠금 → 둘 다 배타 잠금 대기 = 교착(deadlock). 경보를 먼저 배타 잠금해서 한 줄로 세운다
CREATE TRIGGER trg_action_apply BEFORE INSERT ON tcm.action FOR EACH ROW EXECUTE FUNCTION tcm.fn_action_apply();

-- ④ 승인: 교체 요청에만, 요청자 본인 불가, 같은 분야를 맡은 반장만 (전 분야 'all' 포함)
--    승인 단계를 쓰지 않기로 하면 ③에서 replace_request → 'done' 한 줄만 바꾼다
CREATE FUNCTION tcm.fn_approval_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE act tcm.action; a_domain VARCHAR(20); ok boolean;
BEGIN
    SELECT * INTO act FROM tcm.action WHERE action_id = NEW.action_id;
    IF act.action_type <> 'replace_request' THEN
        RAISE EXCEPTION '교체 요청에만 승인·반려할 수 있습니다' USING ERRCODE = 'check_violation';
    END IF;
    IF act.user_id = NEW.approver_id THEN
        RAISE EXCEPTION '요청한 사람은 승인할 수 없습니다' USING ERRCODE = 'check_violation';
    END IF;
    SELECT domain INTO a_domain FROM tcm.alarm WHERE alarm_id = act.alarm_id;
    SELECT EXISTS (SELECT 1 FROM tcm.app_user u JOIN tcm.user_scope s USING (user_id)
                   WHERE u.user_id = NEW.approver_id AND u.is_active AND u.role = 'lead'
                     AND s.domain IN (a_domain, 'all')) INTO ok;
    IF NOT ok THEN
        RAISE EXCEPTION '해당 분야(%)의 반장만 승인할 수 있습니다', a_domain USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.result = 'approved' THEN
        UPDATE tcm.alarm SET status = 'done' WHERE alarm_id = act.alarm_id;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_approval_apply BEFORE INSERT ON tcm.approval FOR EACH ROW EXECUTE FUNCTION tcm.fn_approval_apply();

-- ⑤ 작업지시 상태가 바뀌면 이력 자동 기록 + updated_at
CREATE FUNCTION tcm.fn_maint_log() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO tcm.maintenance_log (maintenance_id, from_status, to_status, changed_by)
        VALUES (NEW.maintenance_id, NULL, NEW.status, NEW.created_by);
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
        INSERT INTO tcm.maintenance_log (maintenance_id, from_status, to_status, changed_by)
        VALUES (NEW.maintenance_id, OLD.status, NEW.status, NEW.updated_by);
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER trg_maint_log AFTER INSERT OR UPDATE ON tcm.maintenance FOR EACH ROW EXECUTE FUNCTION tcm.fn_maint_log();
CREATE FUNCTION tcm.fn_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER trg_maint_touch BEFORE UPDATE ON tcm.maintenance FOR EACH ROW EXECUTE FUNCTION tcm.fn_touch();

-- ⑥ 미래 데이터 차단: 재생 위치(upto_row)까지만 보고 작업롤 상태·RUL 계산
CREATE FUNCTION tcm.roll_status_asof(p_data_id SMALLINT, p_upto_row INTEGER)
RETURNS TABLE (stand SMALLINT, roll_id BIGINT, roll_campaign INTEGER, coils_since_install INTEGER,
               mileage_km DOUBLE PRECISION, km_per_coil DOUBLE PRECISION, rul_coils INTEGER)
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT ON (cs.stand)
           cs.stand, cs.roll_id, cs.roll_campaign, cs.coils_since_install, cs.work_roll_mileage,
           cs.work_roll_mileage / NULLIF(cs.coils_since_install - 1, 0),
           CASE WHEN cs.coils_since_install > 1 AND cs.work_roll_mileage > 0
                THEN floor((120 - cs.work_roll_mileage) / (cs.work_roll_mileage / (cs.coils_since_install - 1)))::int END
    FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id)
    WHERE c.data_id = p_data_id AND c.row_num <= p_upto_row
    ORDER BY cs.stand, c.row_num DESC
$$;

-- ⑦ 판정도 같은 기준: 분야별 활성 실행 + 재생 위치까지만
CREATE FUNCTION tcm.judgments_asof(p_data_id SMALLINT, p_upto_row INTEGER, p_domain VARCHAR DEFAULT NULL)
RETURNS SETOF tcm.judgment LANGUAGE sql STABLE AS $$
    SELECT j.* FROM tcm.judgment j JOIN tcm.model_run m USING (run_id)
    WHERE m.is_active AND j.data_id = p_data_id AND j.row_num <= p_upto_row
      AND (p_domain IS NULL OR j.domain = p_domain)
$$;

-- ⑧ 측정 적재: 측정 행의 롤이 같은 데이터셋·같은 스탠드·같은 롤 번호인지 (적재 스크립트 버그 차단)
CREATE FUNCTION tcm.fn_coil_stand_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r tcm.roll; c tcm.coil;
BEGIN
    SELECT * INTO r FROM tcm.roll WHERE roll_id = NEW.roll_id;
    SELECT * INTO c FROM tcm.coil WHERE coil_id = NEW.coil_id;
    IF r.stand <> NEW.stand OR r.data_id <> c.data_id OR r.roll_campaign <> NEW.roll_campaign OR c.row_num < r.first_row_num THEN
        RAISE EXCEPTION '측정 행(파일 %, 행 %, S%)과 롤(파일 %, S%, 롤 %)이 맞지 않습니다',
            c.data_id, c.row_num, NEW.stand, r.data_id, r.stand, r.roll_campaign USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_coil_stand_check BEFORE INSERT OR UPDATE ON tcm.coil_stand FOR EACH ROW EXECUTE FUNCTION tcm.fn_coil_stand_check();

-- ⑨ 실행 분야 = 규칙 분야
CREATE FUNCTION tcm.fn_run_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.domain IS DISTINCT FROM (SELECT domain FROM tcm.rule WHERE rule_version = NEW.rule_version) THEN
        RAISE EXCEPTION '실행 분야(%)가 규칙(%)의 분야와 다릅니다', NEW.domain, NEW.rule_version USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_run_check BEFORE INSERT OR UPDATE ON tcm.model_run FOR EACH ROW EXECUTE FUNCTION tcm.fn_run_check();

-- ⑩ 담당 분야: 'all' 또는 실제 분야만 (오타면 반장 승인 권한이 조용히 사라짐)
CREATE FUNCTION tcm.fn_scope_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.domain <> 'all' AND NOT EXISTS (SELECT 1 FROM tcm.domain WHERE domain = NEW.domain) THEN
        RAISE EXCEPTION '없는 분야입니다: %', NEW.domain USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_scope_check BEFORE INSERT OR UPDATE ON tcm.user_scope FOR EACH ROW EXECUTE FUNCTION tcm.fn_scope_check();
