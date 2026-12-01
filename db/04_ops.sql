-- [운영] 계정(역할 + 분야) · 경보 · 조치 · 승인 · 정비 · 인수인계 · 카메라
CREATE TABLE tcm.app_user (
    user_id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    username             VARCHAR(50)  NOT NULL UNIQUE,
    password_hash        VARCHAR(255) NOT NULL,
    role                 VARCHAR(20)  NOT NULL REFERENCES tcm.role ON DELETE RESTRICT,
    is_active            BOOLEAN      NOT NULL DEFAULT true,
    must_change_password BOOLEAN      NOT NULL DEFAULT false,
    created_at           TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- 담당 분야 (여러 개 가능, 'all'은 전 분야)
CREATE TABLE tcm.user_scope (
    user_id BIGINT      NOT NULL REFERENCES tcm.app_user ON DELETE RESTRICT,
    domain  VARCHAR(20) NOT NULL,
    PRIMARY KEY (user_id, domain)
);

-- 경보: 분야마다 묶는 단위(group_key)가 다르다. 작업롤=롤, 베어링·전기=스탠드, 압하=코일 1개 (단발 이상)
CREATE TABLE tcm.alarm (
    alarm_id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id             BIGINT,
    domain             VARCHAR(20) NOT NULL,
    data_id            SMALLINT    NOT NULL,
    stand              SMALLINT CHECK (stand BETWEEN 1 AND 5),
    group_key          VARCHAR(40) NOT NULL,              -- 예: roll:123, stand:3, coil:1200 (트리거가 형식 검사)
    occurrence         SMALLINT    NOT NULL DEFAULT 1 CHECK (occurrence >= 1),
    first_judgment_id  BIGINT REFERENCES tcm.judgment ON DELETE RESTRICT,
    latest_judgment_id BIGINT,
    status             VARCHAR(20) NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open', 'acknowledged', 'in_progress', 'done')),
    is_test            BOOLEAN NOT NULL DEFAULT false,
    deleted_at         TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (is_test OR (run_id IS NOT NULL AND first_judgment_id IS NOT NULL)),
    CHECK (deleted_at IS NULL OR is_test)
);
CREATE UNIQUE INDEX uq_alarm_open  ON tcm.alarm (run_id, domain, group_key) WHERE status <> 'done' AND NOT is_test;
CREATE UNIQUE INDEX uq_alarm_occur ON tcm.alarm (run_id, domain, group_key, occurrence) WHERE NOT is_test;

CREATE TABLE tcm.action (
    action_id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    alarm_id          BIGINT NOT NULL REFERENCES tcm.alarm    ON DELETE RESTRICT,
    user_id           BIGINT NOT NULL REFERENCES tcm.app_user ON DELETE RESTRICT,
    basis_judgment_id BIGINT REFERENCES tcm.judgment ON DELETE RESTRICT,   -- 조치 당시 근거 판정
    action_type       VARCHAR(20) NOT NULL
                      CHECK (action_type IN ('acknowledge', 'inspect_start', 'false_alarm', 'replace_request', 'resolve')),
    reason            VARCHAR(200),
    memo              VARCHAR(500),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (action_type <> 'false_alarm' OR reason IS NOT NULL),   -- 오판 사유는 모델 개선 근거
    CHECK (action_type <> 'resolve'     OR memo   IS NOT NULL)    -- 무엇을 조치했는지
);
-- 교체 요청은 반려 뒤 다시 할 수 있어야 하므로 중복 방지에서 뺀다 (대기 중 요청 1건은 트리거가 지킴)
CREATE UNIQUE INDEX uq_action_once ON tcm.action (alarm_id, action_type) WHERE action_type <> 'replace_request';

CREATE TABLE tcm.approval (
    approval_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    action_id   BIGINT NOT NULL UNIQUE REFERENCES tcm.action ON DELETE RESTRICT,
    approver_id BIGINT NOT NULL,
    result      VARCHAR(10) NOT NULL CHECK (result IN ('approved', 'rejected')),
    reason      VARCHAR(200),
    decided_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE tcm.maintenance (
    maintenance_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    domain         VARCHAR(20) NOT NULL REFERENCES tcm.domain ON DELETE RESTRICT,
    stand          SMALLINT CHECK (stand BETWEEN 1 AND 5),
    roll_id        BIGINT,
    alarm_id       BIGINT,
    work_type      VARCHAR(20) NOT NULL
                   CHECK (work_type IN ('preventive', 'routine', 'planned', 'anomaly', 'roll_replace')),
    priority       VARCHAR(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high', 'planned')),
    status         VARCHAR(20) NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done')),
    due_date       DATE,
    memo           VARCHAR(500),
    result         VARCHAR(500),
    is_test        BOOLEAN NOT NULL DEFAULT false,
    created_by     BIGINT NOT NULL REFERENCES tcm.app_user ON DELETE RESTRICT,
    updated_by     BIGINT REFERENCES tcm.app_user ON DELETE RESTRICT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (status <> 'done' OR result IS NOT NULL)
);
CREATE UNIQUE INDEX uq_maint_open_type  ON tcm.maintenance (domain, stand, work_type) NULLS NOT DISTINCT WHERE status <> 'done' AND NOT is_test;
CREATE UNIQUE INDEX uq_maint_open_alarm ON tcm.maintenance (alarm_id) WHERE status <> 'done' AND alarm_id IS NOT NULL;

CREATE TABLE tcm.maintenance_log (
    log_id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    maintenance_id BIGINT NOT NULL REFERENCES tcm.maintenance ON DELETE RESTRICT,
    from_status    VARCHAR(20),
    to_status      VARCHAR(20) NOT NULL,
    changed_by     BIGINT,
    changed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE tcm.handover (
    handover_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shift       VARCHAR(10) NOT NULL CHECK (shift IN ('day', 'night', 'other')),
    note        VARCHAR(1000),
    snapshot    JSONB NOT NULL DEFAULT '{}',
    created_by  BIGINT NOT NULL REFERENCES tcm.app_user ON DELETE RESTRICT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at  TIMESTAMPTZ
);

-- 카메라 (모의 영상) · 가동 상태는 바뀔 때만 1줄
CREATE TABLE tcm.camera (
    camera_id   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    stand       SMALLINT CHECK (stand BETWEEN 1 AND 5),
    name        VARCHAR(50) NOT NULL,
    stream_path VARCHAR(50) NOT NULL UNIQUE,         -- mediamtx 경로 (예: s3)
    roi         JSONB NOT NULL DEFAULT '{}',         -- 감지 영역 (설비 부분만)
    params      JSONB NOT NULL DEFAULT '{}',         -- 감지 임계값
    is_active   BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE tcm.camera_status (
    status_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    camera_id    BIGINT NOT NULL REFERENCES tcm.camera ON DELETE RESTRICT,
    status       VARCHAR(10) NOT NULL CHECK (status IN ('running', 'stopped', 'no_signal')),
    motion_ratio REAL,
    changed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ix_judgment_asof   ON tcm.judgment (run_id, data_id, row_num);
CREATE INDEX ix_judgment_group  ON tcm.judgment (run_id, stand, roll_id, row_num);
CREATE INDEX ix_judgment_coil   ON tcm.judgment (coil_id);                 -- 코일 상세: 한 코일의 4분야 판정
CREATE INDEX ix_cs_series       ON tcm.coil_stand (stand, coil_id);
CREATE INDEX ix_alarm_status    ON tcm.alarm (domain, status);
CREATE INDEX ix_action_alarm    ON tcm.action (alarm_id);
CREATE INDEX ix_mlog_maint      ON tcm.maintenance_log (maintenance_id);
CREATE INDEX ix_camstatus_cam   ON tcm.camera_status (camera_id, changed_at DESC);
