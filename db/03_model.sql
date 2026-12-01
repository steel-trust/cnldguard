-- [모델] 규칙(분야·방법) → 실행 → 판정 → 성능
CREATE TABLE tcm.rule (
    rule_version VARCHAR(30) PRIMARY KEY,                 -- 예: workroll-ml-v1, bearing-cusum-v1
    domain       VARCHAR(20) NOT NULL REFERENCES tcm.domain ON DELETE RESTRICT,
    method       VARCHAR(20) NOT NULL CHECK (method IN ('fixed_limit', 'cusum', 'ewma', 'ml')),
    model_name   VARCHAR(50),
    description  TEXT,
    params       JSONB NOT NULL DEFAULT '{}',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 재판정은 새 실행으로 쌓는다. 데이터셋·분야마다 활성 실행 1개
CREATE TABLE tcm.model_run (
    run_id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    rule_version VARCHAR(30) NOT NULL REFERENCES tcm.rule ON DELETE RESTRICT,
    domain       VARCHAR(20) NOT NULL,
    data_id      SMALLINT    NOT NULL REFERENCES tcm.dataset ON DELETE RESTRICT,
    is_active    BOOLEAN     NOT NULL DEFAULT false,
    note         TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_run_active ON tcm.model_run (data_id, domain) WHERE is_active;

-- 판정: 작업롤·베어링·전기는 스탠드 단위, 압하는 코일 단위(stand 비움)
CREATE TABLE tcm.judgment (
    judgment_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id         BIGINT   NOT NULL REFERENCES tcm.model_run ON DELETE RESTRICT,
    domain         VARCHAR(20) NOT NULL,
    coil_id        BIGINT   NOT NULL REFERENCES tcm.coil ON DELETE RESTRICT,
    data_id        SMALLINT NOT NULL,                     -- 조회용 사본
    row_num        INTEGER  NOT NULL,                     -- 조회용 사본 (재생 위치 비교)
    stand          SMALLINT CHECK (stand BETWEEN 1 AND 5),
    roll_id        BIGINT,                                -- 작업롤만
    score          REAL,                                  -- 분야별 핵심 점수 (잔차 z, bearing_score 등)
    prob           REAL CHECK (prob BETWEEN 0 AND 1),
    pred_value     REAL,
    actual_value   REAL,
    decision       VARCHAR(10) NOT NULL CHECK (decision IN ('normal', 'watch', 'inspect', 'hold')),   -- hold = 판정 보류 (신규 제품·계산 불가)
    cause_hint     VARCHAR(20),
    product_is_new BOOLEAN NOT NULL DEFAULT false,
    features       JSONB NOT NULL DEFAULT '{}',           -- 분야별 파생변수 (DB 구조 변경 없이 추가)
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT (run_id, coil_id, stand),
    CHECK ((domain = 'reduction') = (stand IS NULL)),
    CHECK ((domain = 'workroll') = (roll_id IS NOT NULL))
);

CREATE TABLE tcm.report (
    report_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id     BIGINT NOT NULL UNIQUE REFERENCES tcm.model_run ON DELETE RESTRICT,
    metrics    JSONB  NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
