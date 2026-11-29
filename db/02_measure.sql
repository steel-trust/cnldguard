-- [측정] 모든 표는 숫자 ID 하나를 PK로, 원래 키는 UNIQUE로 둔다
CREATE TABLE tcm.coil (
    coil_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    data_id    SMALLINT NOT NULL REFERENCES tcm.dataset ON DELETE RESTRICT,
    row_num    INTEGER  NOT NULL CHECK (row_num >= 0),
    product_id SMALLINT NOT NULL REFERENCES tcm.product ON DELETE RESTRICT,
    tension_0  DOUBLE PRECISION NOT NULL,
    UNIQUE (data_id, row_num)
);

-- 롤 = 한 스탠드에 한 번 장착된 작업롤. 장착 시점 정보만(미래 정보 없음)
CREATE TABLE tcm.roll (
    roll_id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    data_id       SMALLINT NOT NULL,
    stand         SMALLINT NOT NULL CHECK (stand BETWEEN 1 AND 5),
    roll_campaign INTEGER  NOT NULL CHECK (roll_campaign >= 1),
    first_row_num INTEGER  NOT NULL,
    UNIQUE (data_id, stand, roll_campaign)
);

CREATE TABLE tcm.coil_stand (
    coil_stand_id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    coil_id             BIGINT   NOT NULL REFERENCES tcm.coil ON DELETE RESTRICT,
    stand               SMALLINT NOT NULL CHECK (stand BETWEEN 1 AND 5),
    roll_id             BIGINT   NOT NULL REFERENCES tcm.roll ON DELETE RESTRICT,
    roll_campaign       INTEGER  NOT NULL,
    coils_since_install INTEGER  NOT NULL CHECK (coils_since_install >= 1),
    work_roll_diam      DOUBLE PRECISION NOT NULL,
    work_roll_mileage   DOUBLE PRECISION NOT NULL CHECK (work_roll_mileage BETWEEN 0 AND 120),
    reduction           DOUBLE PRECISION NOT NULL CHECK (reduction BETWEEN 0 AND 1),
    tension_exit        DOUBLE PRECISION NOT NULL,
    roll_speed          DOUBLE PRECISION NOT NULL,
    force               DOUBLE PRECISION NOT NULL,
    torque              DOUBLE PRECISION NOT NULL,
    gap                 DOUBLE PRECISION NOT NULL,
    motor_power         DOUBLE PRECISION NOT NULL,
    UNIQUE (coil_id, stand),
    UNIQUE (roll_id, coils_since_install),                       -- 롤 안 순번은 하나씩
    CONSTRAINT campaign_zero_is_first CHECK (work_roll_mileage <> 0 OR coils_since_install = 1),
    CONSTRAINT campaign_first_is_zero CHECK (coils_since_install <> 1 OR work_roll_mileage = 0 OR roll_campaign = 1)
);
