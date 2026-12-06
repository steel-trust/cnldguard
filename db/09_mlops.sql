-- [MLOps] 모델 레지스트리 · 드리프트 기록 · 재학습 작업
-- 원칙: "어떤 모델이 운영 중인지"는 이 표가 유일한 기준이다 (MLflow는 실험 기록만)
-- 기존 DB에 추가할 때: scripts/apply_mlops_db.sh (볼륨 삭제 없이 이 파일과 10번만 적용)

-- ① 모델 버전 (레지스트리)
--   candidate(게이트 통과, 승인 대기) → active(운영) → retired(교체됨) → 롤백 시 다시 active
--   rejected(게이트 탈락)는 기록만 남고 운영에 못 올라간다
CREATE TABLE tcm.model_version (
    version_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    rule_version  VARCHAR(30) NOT NULL UNIQUE REFERENCES tcm.rule ON DELETE RESTRICT,   -- 버전 1개 = 규칙 1개
    domain        VARCHAR(20) NOT NULL REFERENCES tcm.domain ON DELETE RESTRICT,
    status        VARCHAR(10) NOT NULL DEFAULT 'candidate'
                  CHECK (status IN ('candidate', 'active', 'retired', 'rejected')),
    artifact_path TEXT        NOT NULL,                                   -- 서버 볼륨 안 경로 (git 아님)
    sha256        CHAR(64)    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'), -- 로드 전 대조용
    train_data    SMALLINT[]  NOT NULL CONSTRAINT chk_version_train_no6 CHECK (cardinality(train_data) > 0 AND NOT (6 = ANY (train_data))),
    test_data     SMALLINT    NOT NULL REFERENCES tcm.dataset ON DELETE RESTRICT CONSTRAINT chk_version_test_no6 CHECK (test_data <> 6),   -- 파일 6은 QA 전용
    code_commit   VARCHAR(40),
    mlflow_run_id VARCHAR(64),
    params        JSONB       NOT NULL DEFAULT '{}',                      -- 하이퍼파라미터·임계값
    metrics       JSONB       NOT NULL DEFAULT '{}',                      -- 같은 테스트셋 지표
    gate          JSONB       NOT NULL,                                   -- 게이트 결과 {"passed": bool, "against": 기준 버전, ...}
    approved_by   BIGINT      REFERENCES tcm.app_user ON DELETE RESTRICT,
    approved_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_version_gate_bool CHECK (jsonb_typeof(gate->'passed') = 'boolean'),
    CONSTRAINT chk_version_gate_status CHECK ((status = 'rejected') = NOT (gate->>'passed')::boolean),   -- 탈락 ⇔ rejected
    CONSTRAINT chk_version_approved CHECK ((status IN ('active', 'retired')) = (approved_by IS NOT NULL AND approved_at IS NOT NULL))  -- 운영 이력 = 승인 이력
);
-- 분야마다 운영 모델은 1개
CREATE UNIQUE INDEX uq_version_active ON tcm.model_version (domain) WHERE status = 'active';
CREATE INDEX ix_version_domain ON tcm.model_version (domain, status);

-- 저장 전 검사: 규칙과 분야 일치, 새 버전은 candidate/rejected로만, 상태는 정해진 길로만, 기록 칸은 고칠 수 없음
CREATE FUNCTION tcm.fn_model_version_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rule_domain VARCHAR(20);
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT domain INTO rule_domain FROM tcm.rule WHERE rule_version = NEW.rule_version;
        IF rule_domain IS DISTINCT FROM NEW.domain THEN
            RAISE EXCEPTION '규칙 분야(%)와 모델 분야(%)가 다릅니다', rule_domain, NEW.domain USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.status NOT IN ('candidate', 'rejected') THEN
            RAISE EXCEPTION '새 모델 버전은 candidate 또는 rejected로만 등록합니다 (운영 전환은 tcm.promote_version)'
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF (NEW.rule_version, NEW.domain, NEW.artifact_path, NEW.sha256, NEW.train_data, NEW.test_data,
        NEW.code_commit, NEW.mlflow_run_id, NEW.params, NEW.metrics, NEW.gate, NEW.created_at)
       IS DISTINCT FROM
       (OLD.rule_version, OLD.domain, OLD.artifact_path, OLD.sha256, OLD.train_data, OLD.test_data,
        OLD.code_commit, OLD.mlflow_run_id, OLD.params, OLD.metrics, OLD.gate, OLD.created_at) THEN
        RAISE EXCEPTION '모델 버전의 기록 칸은 고칠 수 없습니다. 새 버전으로 등록하세요' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
           (OLD.status = 'candidate' AND NEW.status = 'active')
        OR (OLD.status = 'active'    AND NEW.status = 'retired')
        OR (OLD.status = 'retired'   AND NEW.status = 'active')) THEN
        RAISE EXCEPTION '모델 상태를 %에서 %로 바꿀 수 없습니다', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END $$;
CREATE TRIGGER trg_model_version_check BEFORE INSERT OR UPDATE ON tcm.model_version
    FOR EACH ROW EXECUTE FUNCTION tcm.fn_model_version_check();

-- ② 승격: 관리자만, 한 트랜잭션에서 기존 운영 → retired, 대상 → active
--   API는 표를 직접 고치지 못하고 이 함수만 부른다 (SECURITY DEFINER)
CREATE FUNCTION tcm.promote_version(p_version_id BIGINT, p_user_id BIGINT)
RETURNS tcm.model_version LANGUAGE plpgsql SECURITY DEFINER SET search_path = tcm, pg_temp AS $$
DECLARE v tcm.model_version; u_role VARCHAR(20);
BEGIN
    SELECT role INTO u_role FROM tcm.app_user WHERE user_id = p_user_id AND is_active;
    IF u_role IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION '모델 승격은 관리자만 할 수 있습니다' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO v FROM tcm.model_version WHERE version_id = p_version_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION '없는 모델 버전입니다: %', p_version_id USING ERRCODE = 'no_data_found';
    END IF;
    -- 같은 분야 승격은 한 줄로 세운다 (동시에 두 명이 눌러도 운영 모델은 1개)
    PERFORM pg_advisory_xact_lock(hashtext('tcm.model_version:' || v.domain));
    SELECT * INTO v FROM tcm.model_version WHERE version_id = p_version_id FOR UPDATE;
    IF v.status NOT IN ('candidate', 'retired') THEN
        RAISE EXCEPTION '상태가 %인 버전은 운영으로 올릴 수 없습니다', v.status USING ERRCODE = 'check_violation';
    END IF;
    UPDATE tcm.model_version SET status = 'retired' WHERE domain = v.domain AND status = 'active';
    UPDATE tcm.model_version SET status = 'active', approved_by = p_user_id, approved_at = now()
     WHERE version_id = p_version_id RETURNING * INTO v;
    RETURN v;
END $$;

-- ③ 롤백: 가장 최근에 내려간(retired) 버전을 다시 운영으로
CREATE FUNCTION tcm.rollback_domain(p_domain VARCHAR(20), p_user_id BIGINT)
RETURNS tcm.model_version LANGUAGE plpgsql SECURITY DEFINER SET search_path = tcm, pg_temp AS $$
DECLARE target BIGINT;
BEGIN
    SELECT version_id INTO target FROM tcm.model_version
     WHERE domain = p_domain AND status = 'retired'
     ORDER BY updated_at DESC, version_id DESC LIMIT 1;
    IF target IS NULL THEN
        RAISE EXCEPTION '% 분야에 되돌릴 이전 버전이 없습니다', p_domain USING ERRCODE = 'no_data_found';
    END IF;
    RETURN tcm.promote_version(target, p_user_id);
END $$;
-- 함수는 기본으로 모두(PUBLIC)가 실행할 수 있다 → 막고 API에만 준다 (10_mlops_roles.sh는 ML용)
REVOKE ALL ON FUNCTION tcm.promote_version(BIGINT, BIGINT), tcm.rollback_domain(VARCHAR, BIGINT) FROM PUBLIC;

-- ④ 드리프트 기록: 운영 모델의 학습 분포 대비 피처별 PSI
CREATE TABLE tcm.drift_check (
    check_id     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    version_id   BIGINT      NOT NULL REFERENCES tcm.model_version ON DELETE RESTRICT,   -- 기준 분포를 가진 모델
    data_id      SMALLINT    NOT NULL REFERENCES tcm.dataset ON DELETE RESTRICT CONSTRAINT chk_drift_no6 CHECK (data_id <> 6),
    from_row     INTEGER     NOT NULL,
    to_row       INTEGER     NOT NULL,
    feature      VARCHAR(60) NOT NULL,
    psi          REAL        NOT NULL CHECK (psi >= 0),
    flagged      BOOLEAN     NOT NULL,                     -- 이 피처가 기준을 넘었는지
    is_synthetic BOOLEAN     NOT NULL DEFAULT false,       -- 생성 데이터(시연용 드리프트)면 true → 화면에 "생성 데이터 기준"
    checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (to_row >= from_row),
    UNIQUE (version_id, data_id, from_row, to_row, feature, is_synthetic)
);
CREATE INDEX ix_drift_recent ON tcm.drift_check (version_id, checked_at DESC);

-- ⑤ 재학습 작업: Airflow 실행 1번 = 1행
CREATE TABLE tcm.retrain_job (
    job_id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    domain               VARCHAR(20) NOT NULL REFERENCES tcm.domain ON DELETE RESTRICT,
    trigger_type         VARCHAR(10) NOT NULL CHECK (trigger_type IN ('drift', 'manual')),
    status               VARCHAR(10) NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
    dag_run_id           VARCHAR(250),
    base_version_id      BIGINT REFERENCES tcm.model_version ON DELETE RESTRICT,   -- 비교 기준(당시 운영 모델)
    candidate_version_id BIGINT REFERENCES tcm.model_version ON DELETE RESTRICT,   -- 이번에 만든 버전 (탈락이어도 기록)
    note                 TEXT,
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at          TIMESTAMPTZ,
    CHECK ((status = 'running') = (finished_at IS NULL))
);
-- 같은 분야 재학습은 동시에 1개만
CREATE UNIQUE INDEX uq_job_running ON tcm.retrain_job (domain) WHERE status = 'running';

-- ⑥ API: 읽기 + 승격·롤백 함수 (표 직접 수정 권한은 없음)
GRANT SELECT ON tcm.model_version, tcm.drift_check, tcm.retrain_job TO coldguard_api;
GRANT EXECUTE ON FUNCTION tcm.promote_version(BIGINT, BIGINT), tcm.rollback_domain(VARCHAR, BIGINT) TO coldguard_api;
