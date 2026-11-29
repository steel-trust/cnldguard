-- [기준정보] FK 없이 값 목록만 둔다. 새 분야·역할은 행만 추가하면 된다
CREATE TABLE tcm.dataset (
    data_id       SMALLINT PRIMARY KEY,
    name          VARCHAR(50) NOT NULL,
    role          VARCHAR(10) NOT NULL CHECK (role IN ('train', 'valid', 'test')),
    expected_rows INTEGER
);
INSERT INTO tcm.dataset VALUES
    (3, 'TCM 파일 3', 'train', 20003), (4, 'TCM 파일 4', 'train', 20001),
    (5, 'TCM 파일 5', 'valid', 20005), (6, 'TCM 파일 6', 'test', NULL);

CREATE TABLE tcm.domain (
    domain     VARCHAR(20) PRIMARY KEY,
    name       VARCHAR(30) NOT NULL,
    grain      VARCHAR(10) NOT NULL CHECK (grain IN ('roll', 'stand', 'coil')),   -- 경보를 묶는 단위
    has_rul    BOOLEAN NOT NULL DEFAULT false
);
INSERT INTO tcm.domain VALUES
    ('workroll',   '작업롤', 'roll',  true),
    ('bearing',    '베어링', 'stand', false),
    ('electrical', '전기',   'stand', false),
    ('reduction',  '압하',   'coil',  false);

CREATE TABLE tcm.product (
    product_id      SMALLINT PRIMARY KEY,
    thickness_entry DOUBLE PRECISION NOT NULL,
    thickness_exit  DOUBLE PRECISION NOT NULL,
    width           DOUBLE PRECISION NOT NULL,
    ys_entry        DOUBLE PRECISION NOT NULL,
    ys_exit         DOUBLE PRECISION NOT NULL,
    UNIQUE (thickness_entry, thickness_exit, width, ys_entry, ys_exit)
);

CREATE TABLE tcm.role (
    role        VARCHAR(20) PRIMARY KEY,
    name        VARCHAR(30) NOT NULL,
    permissions TEXT[] NOT NULL DEFAULT '{}'      -- 화면·기능 권한 코드 목록 (API가 읽음)
        CHECK (permissions <@ ARRAY['monitor','alarm.ack','alarm.act','approval.decide','maintenance.write',
               'maintenance.assign','handover.write','report.view','analysis.view','user.manage','replay.control',
               'system.view','camera.view','camera.manage','alarm.test','roll.write']::TEXT[])   -- 오타 권한 차단
);
INSERT INTO tcm.role VALUES
    ('operator', '운전자',       '{monitor,alarm.ack,alarm.act,handover.write,camera.view}'),
    ('engineer', '분야 담당',    '{monitor,alarm.act,maintenance.write,roll.write,camera.view}'),
    ('lead',     '분야 반장',    '{monitor,alarm.act,approval.decide,maintenance.assign,handover.write,report.view,camera.view}'),
    ('manager',  '공장 관리자',  '{monitor,report.view,analysis.view,camera.view}'),
    ('admin',    '시스템 관리자','{monitor,user.manage,replay.control,system.view,camera.manage,alarm.test}'),
    ('viewer',   '조회',         '{monitor}');
