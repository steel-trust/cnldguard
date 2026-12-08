-- [B안] 서버 판정기(worker): 재생 위치 공유 · 피처 기준선 상태
-- 흐름: API가 재생 위치를 replay_state에 쓴다 → worker가 그 위치까지 코일을 순서대로 판정해 judgment에 넣고
--       feed_alarms로 경보를 만든 뒤 기준선 상태를 feature_baseline에 저장한다 (한 트랜잭션)
-- 기존 DB에 추가할 때: scripts/apply_bworker_db.sh (볼륨 삭제 없이 이 파일과 12번만 적용)

-- ① 재생 위치 (데이터셋마다 1행). row_num = 화면에 보이는 마지막 행, fed_row = 경보를 만든 마지막 행
CREATE TABLE tcm.replay_state (
    data_id    SMALLINT PRIMARY KEY REFERENCES tcm.dataset ON DELETE RESTRICT
               CONSTRAINT chk_replay_no6 CHECK (data_id <> 6),               -- 파일 6은 QA 전용
    row_num    INTEGER     NOT NULL CHECK (row_num >= 0),
    fed_row    INTEGER     NOT NULL DEFAULT 0 CHECK (fed_row >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ② 피처 기준선 상태 (데이터팀 fs_v3의 stats JSON)
--    같은 모델 파일(sha256)·피처 세트·데이터셋마다 한 줄기. 기준선 버전이 바뀌면 새 행을 쌓고 이전 행은 current = false
--    last_row = 이 줄기로 판정을 끝낸 마지막 행 (-1 = 아직 없음)
CREATE TABLE tcm.feature_baseline (
    baseline_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    data_id          SMALLINT    NOT NULL REFERENCES tcm.dataset ON DELETE RESTRICT
                     CONSTRAINT chk_baseline_no6 CHECK (data_id <> 6),
    feature_set      VARCHAR(30) NOT NULL,                                -- 예: fs_v3
    model_sha256     CHAR(64)    NOT NULL CHECK (model_sha256 ~ '^[0-9a-f]{64}$'),
    baseline_version VARCHAR(60) NOT NULL,                                -- 예: tcm_feat_adaptive_v3.b0 (fs_v3가 끝 숫자를 올림)
    last_row         INTEGER     NOT NULL CHECK (last_row >= -1),
    stats            JSONB       NOT NULL,
    events           JSONB       NOT NULL DEFAULT '[]',                   -- 이 버전을 만든 기준선 추가·갱신 기록
    is_current       BOOLEAN     NOT NULL DEFAULT true,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_baseline_current ON tcm.feature_baseline (data_id, feature_set, model_sha256) WHERE is_current;

-- 판정 조회가 재생 위치로 자주 걸러지므로 (실행, 행) 인덱스
CREATE INDEX IF NOT EXISTS ix_judgment_run_row ON tcm.judgment (run_id, row_num);

-- API: 재생 위치 쓰기, 기준선 상태 읽기 (화면 표시용)
GRANT SELECT, INSERT ON tcm.replay_state TO coldguard_api;
GRANT UPDATE (row_num, updated_at) ON tcm.replay_state TO coldguard_api;
GRANT SELECT ON tcm.feature_baseline TO coldguard_api;
