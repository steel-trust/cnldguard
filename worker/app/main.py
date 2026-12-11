"""B안 판정기 (worker)

한 바퀴:
  1) 재생 위치(replay_state.row_num)를 읽는다
  2) 운영 중인 실행(model_run.is_active) 중 규칙이 worker 판정(params.engine = 'worker')인 분야를 찾는다
  3) 그 모델 파일의 sha256을 model_version과 대조한 뒤에만 연다 (다르면 멈춤)
  4) 기준선 상태(feature_baseline) 다음 행부터 재생 위치까지, BATCH개씩 순서대로:
       DB 측정값 → fs_v3.process_batch(피처 + 기준선 갱신) → fs_v3.predict_ml → judgment 저장
       → feed_alarms(경보) → 기준선 상태 저장   ← 한 트랜잭션 (중간에 죽어도 반쯤 들어간 묶음이 없음)
  5) worker 판정 분야가 없어도(A안 상태) 경보 만들기(feed_alarms)는 이 프로세스가 맡는다 (API JUDGE_MODE=worker)

순서가 중요하다: 기준선이 앞 코일 결과로 갱신되므로 코일은 반드시 행 순서대로 한 번만 처리한다.
그래서 이 프로세스는 하나만 돈다 (advisory lock). 재생을 뒤로 감아도 이미 판정한 행은 다시 판정하지 않는다.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import signal
import sys
import time
from pathlib import Path

import joblib
import pandas as pd
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

sys.path.insert(0, os.getenv("ML_PATH", "/srv/coldguard/ml"))
import inspect  # noqa: E402
import fs_v3  # noqa: E402  데이터팀 피처 코드 (원본 그대로)
import fs_v4  # noqa: E402  ver_04 (원본 그대로)
import fs_v4c  # noqa: E402  fs_v4 + 작업롤 기준선 교체 직후 코일만
import fs_v4d  # noqa: E402  fs_v4c + 압하·베어링 기준선 먼저
import fs_v4b  # noqa: E402  ver_04 수정본 (12/8)
import fs_v2  # noqa: E402  모델팀 v2 Ridge 고정 기준선 (v10 계열, 12/8 재정비)
import fs_v2n  # noqa: E402  fs_v2 + 새 제품 자동 등록 (12/10 제품 교차검증으로 채택)
import drift  # noqa: E402
from judge_v3 import DOMAINS, MODEL_KEY, SPEC, STAND_MAP, to_judgment_rows, wide_from_db  # noqa: E402

log = logging.getLogger("worker")
DSN = (f"host={os.getenv('DB_HOST', 'db')} dbname={os.getenv('DB_NAME', 'coldguard')} "
       f"user={os.getenv('DB_USER', 'coldguard_worker')} password={os.getenv('DB_PASSWORD', '')}")
DATA_ID = int(os.getenv("REPLAY_DATA_ID", "5"))
REPLAY_START = int(os.getenv("REPLAY_START", "2000"))
BATCH = int(os.getenv("WORKER_BATCH", "100"))          # 데이터팀 run 명령 기본값과 같게
IDLE_SEC = float(os.getenv("WORKER_IDLE_SEC", "0.5"))
DRIFT_WINDOW = int(os.getenv("DRIFT_WINDOW", "500"))   # 재생 구간에서 이만큼 쌓일 때마다 PSI 기록
MODEL_ROOT = Path(os.getenv("MODEL_STORE", "/srv/coldguard/models")).resolve()
LOCK_KEY = 7_2026_12_07
FEATURE_SETS = {"fs_v2": fs_v2, "fs_v2n": fs_v2n, "fs_v3": fs_v3, "fs_v4": fs_v4, "fs_v4b": fs_v4b, "fs_v4c": fs_v4c, "fs_v4d": fs_v4d}                         # 피처가 바뀌면 새 모듈을 추가 (이전 것은 지우지 않음)

_stop = False


def _on_term(*_):
    """SIGTERM(컨테이너 종료)을 받으면 지금 묶음을 끝내고 멈추도록 표시한다"""
    global _stop
    _stop = True


class StopWorker(RuntimeError):
    """설정이 잘못돼 계속 돌면 안 되는 경우 (모델 파일 불일치 등). 다음 바퀴에서 다시 확인한다."""


# ---------- 운영 모델 ----------
def active_worker_runs(conn) -> list[dict]:
    """이 데이터셋에서 운영 중인 worker 판정 실행. 분야마다 최대 1개."""
    return conn.execute("""
        SELECT m.run_id, m.domain, r.rule_version, r.params, v.version_id, v.status AS version_status,
               v.artifact_path, v.sha256
        FROM tcm.model_run m
        JOIN tcm.rule r USING (rule_version)
        LEFT JOIN tcm.model_version v ON v.rule_version = r.rule_version
        WHERE m.data_id = %s AND m.is_active AND r.method = 'ml' AND r.params->>'engine' = 'worker'
        ORDER BY m.domain""", (DATA_ID,)).fetchall()


def sha256_file(p: Path) -> str:
    """파일 sha256 (1MB씩 읽음). 모델을 열기 전에 등록값과 대조할 때 쓴다"""
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class ModelCache:
    """운영 모델 묶음을 한 번만 읽어 두는 캐시. 운영 실행(경로·sha256)이 바뀌면 다시 확인하고 읽는다"""
    def __init__(self):
        """아직 읽은 모델이 없는 상태로 만든다"""
        self.key = None
        self.bundle = None

    def get(self, runs: list[dict]) -> tuple[dict, str, str, dict, Path]:
        """반환: 모델 묶음(dict), sha256, 피처 세트 이름, 분야별 경보선, 기준값 JSON 경로.
        모든 worker 분야가 같은 파일이어야 한다."""
        paths = {(r["artifact_path"], r["sha256"]) for r in runs}
        fsets = {r["params"].get("feature_set") for r in runs}
        if any(r["version_id"] is None for r in runs):
            raise StopWorker("worker 규칙에 모델 버전(model_version)이 없습니다")
        if any(r["version_status"] != "active" for r in runs):
            raise StopWorker("운영 실행의 모델 버전이 active가 아닙니다 (승인 전 모델은 판정에 쓰지 않음)")
        if len(paths) != 1 or len(fsets) != 1:
            raise StopWorker(f"worker 분야들의 모델 파일·피처 세트가 하나가 아닙니다: {paths} {fsets}")
        (path, sha), fset = paths.pop(), fsets.pop()
        if fset not in FEATURE_SETS:
            raise StopWorker(f"모르는 피처 세트: {fset}")
        if self.key != (path, sha):
            p = Path(path).resolve()
            if MODEL_ROOT not in p.parents:
                raise StopWorker(f"모델 저장소 밖의 경로: {path}")
            got = sha256_file(p)
            if got != sha:
                raise StopWorker(f"모델 파일 sha256 불일치 (등록 {sha[:12]}…, 실제 {got[:12]}…). 열지 않습니다")
            self.bundle = joblib.load(p)              # sha256이 맞을 때만 연다
            self.key = (path, sha)
            log.info("모델 로드: %s (%s…)", path, sha[:12])
        thr = {MODEL_KEY[r["domain"]]: float(r["params"]["threshold"]) for r in runs}
        name = runs[0]["params"].get("baseline_file") or self.bundle.get("baseline_file")
        base = (Path(path).resolve().parent / str(name)).resolve()
        if MODEL_ROOT not in base.parents or not base.exists():
            raise StopWorker(f"기준값 JSON이 없습니다: {base}")
        return self.bundle, sha, fset, thr, base


def batch_kwargs(F, bundle: dict, thresholds: dict) -> dict:
    """피처 세트마다 process_batch가 받는 추가 인자가 다르다. 함수 서명을 보고 맞춰 준다."""
    sig = inspect.signature(F.process_batch).parameters
    kw = {}
    if "models" in sig:                         # ver_04: 기준선 후보를 ML 정상으로 고름
        kw.update(models=bundle["models"], thresholds=thresholds)
    if "bundle" in sig:                         # fs_v2: 고정 기준선이 pkl 안에 있음
        kw["bundle"] = bundle
    return kw


# ---------- 기준선 상태 ----------
def load_baseline(conn, fset: str, sha: str, base_path: Path) -> dict:
    """지금 쓰는 정상 기준값(제품·강종별 통계)을 DB에서 잠그고 읽는다. 처음이면 모델 옆 기준값 JSON으로 시작한다"""
    row = conn.execute("""
        SELECT baseline_id, baseline_version, last_row, stats FROM tcm.feature_baseline
        WHERE data_id = %s AND feature_set = %s AND model_sha256 = %s AND is_current
        FOR UPDATE""", (DATA_ID, fset, sha)).fetchone()
    if row:
        return row
    # 처음: 모델 옆에 둔 기준값 JSON에서 시작 (학습 파일 3·4로 만든 것)
    p = base_path
    stats = json.loads(p.read_text())
    ins = conn.execute("""
        INSERT INTO tcm.feature_baseline (data_id, feature_set, model_sha256, baseline_version, last_row, stats)
        VALUES (%s, %s, %s, %s, -1, %s) RETURNING baseline_id, baseline_version, last_row, stats""",
                       (DATA_ID, fset, sha, stats.get("baseline_version", "b0"), Jsonb(stats))).fetchone()
    log.info("기준선 시작: %s (%s)", p.name, ins["baseline_version"])
    return ins


def save_baseline(conn, cur: dict, stats: dict, last_row: int, events: list) -> None:
    """판정 묶음 뒤 정상 기준값을 저장한다. 기준값 버전이 바뀌었으면(새 제품 등록 등) 새 행으로 남기고 이전 행은 내린다"""
    ver = stats.get("baseline_version", cur["baseline_version"])
    if ver != cur["baseline_version"]:
        conn.execute("UPDATE tcm.feature_baseline SET is_current = false, updated_at = now() WHERE baseline_id = %s",
                     (cur["baseline_id"],))
        conn.execute("""
            INSERT INTO tcm.feature_baseline (data_id, feature_set, model_sha256, baseline_version, last_row, stats, events)
            SELECT data_id, feature_set, model_sha256, %s, %s, %s, %s FROM tcm.feature_baseline WHERE baseline_id = %s""",
                     (ver, last_row, Jsonb(stats), Jsonb(events), cur["baseline_id"]))
        log.info("기준선 버전 %s → %s (%d건)", cur["baseline_version"], ver, len(events))
    else:
        conn.execute("UPDATE tcm.feature_baseline SET last_row = %s, stats = %s, updated_at = now() WHERE baseline_id = %s",
                     (last_row, Jsonb(stats), cur["baseline_id"]))


# ---------- 측정값 → 판정 ----------
def fetch_raw(conn, lo: int, hi: int) -> pd.DataFrame:
    """행 (lo, hi] 코일을 원본 CSV 모양으로."""
    coils = conn.execute(f"""
        SELECT c.coil_id, c.data_id, c.row_num, c.tension_0, {", ".join("p." + s for s in SPEC)}
        FROM tcm.coil c JOIN tcm.product p USING (product_id)
        WHERE c.data_id = %s AND c.row_num > %s AND c.row_num <= %s ORDER BY c.row_num""",
                         (DATA_ID, lo, hi)).fetchall()
    stands = conn.execute(f"""
        SELECT cs.coil_id, cs.stand, cs.roll_id, {", ".join("cs." + k for k in STAND_MAP)}
        FROM tcm.coil_stand cs JOIN tcm.coil c USING (coil_id)
        WHERE c.data_id = %s AND c.row_num > %s AND c.row_num <= %s""", (DATA_ID, lo, hi)).fetchall()
    return wide_from_db(coils, stands)


def insert_judgments(conn, rows: list[dict], run_of: dict[str, int]) -> int:
    """판정 행들을 judgment에 넣는다 (운영 실행이 있는 분야만, 같은 코일·스탠드 중복은 건너뜀). 넣은 수를 돌려준다"""
    n = 0
    with conn.cursor() as cur:
        data = [(run_of[r["domain"]], r["domain"], r["coil_id"], r["stand"], r["roll_id"], r["score"], r["prob"],
                 r["decision"], r["product_is_new"], Jsonb(r["features"]))
                for r in rows if r["domain"] in run_of]
        cur.executemany("""
            INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, roll_id, score, prob, decision,
                                      product_is_new, features)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""", data)
        n = len(data)
    return n


def feed(conn, upto: int) -> None:
    """경보 만들기: (fed_row, upto] 구간. 학습 구간(REPLAY_START 이전)은 건너뜀."""
    st = conn.execute("SELECT fed_row FROM tcm.replay_state WHERE data_id = %s FOR UPDATE", (DATA_ID,)).fetchone()
    lo = max(st["fed_row"], REPLAY_START)
    if upto > lo:
        conn.execute("SELECT * FROM tcm.feed_alarms(%s::smallint, %s, %s)", (DATA_ID, lo, upto))
    if upto > st["fed_row"]:
        conn.execute("UPDATE tcm.replay_state SET fed_row = %s WHERE data_id = %s", (upto, DATA_ID))


_drift_ref: dict | None = None


def record_drift(conn, runs: list[dict], lo: int, hi: int) -> None:
    """(lo, hi]에 창 끝이 있으면 그 창의 입력 드리프트(PSI)를 운영 모델 버전마다 기록한다."""
    global _drift_ref
    ends = [e for e in range(lo + 1, hi + 1) if e > REPLAY_START and (e - REPLAY_START) % DRIFT_WINDOW == 0]
    if not ends:
        return
    if _drift_ref is None:                          # 학습 구간 원본값 (DB에서 언제든 다시 계산 가능)
        _drift_ref = drift.reference(fetch_raw(conn, -1, REPLAY_START - 1))
    versions = sorted({r["version_id"] for r in runs})
    for e in ends:
        scores = drift.psi(_drift_ref, fetch_raw(conn, e - DRIFT_WINDOW, e))
        rows = [(v, DATA_ID, e - DRIFT_WINDOW + 1, e, col, val, val > drift.PSI_FLAG)
                for v in versions for col, val in scores.items()]
        with conn.cursor() as cur:
            cur.executemany("""
                INSERT INTO tcm.drift_check (version_id, data_id, from_row, to_row, feature, psi, flagged)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (version_id, data_id, from_row, to_row, feature, is_synthetic) DO NOTHING""", rows)
        n = sum(v > drift.PSI_FLAG for v in scores.values())
        log.info("드리프트 %d~%d행: PSI %.1f 넘는 입력 %d/%d개", e - DRIFT_WINDOW + 1, e, drift.PSI_FLAG, n, len(scores))


def step(conn, cache: ModelCache) -> bool:
    """한 묶음 처리. 일을 했으면 True."""
    st = conn.execute("SELECT row_num FROM tcm.replay_state WHERE data_id = %s", (DATA_ID,)).fetchone()
    if not st:
        return False
    target = st["row_num"]
    runs = active_worker_runs(conn)
    if not runs:                                   # A안 상태: 판정은 미리 적재됨, 경보만 만든다
        with conn.transaction():
            feed(conn, target)
        return False

    bundle, sha, fset, thr, base_path = cache.get(runs)
    F = FEATURE_SETS[fset]
    with conn.transaction():
        base = load_baseline(conn, fset, sha, base_path)
        last = base["last_row"]
        if last >= target:
            feed(conn, target)
            return False
        hi = min(last + BATCH, target)
        raw = fetch_raw(conn, last, hi)
        if raw.empty:
            save_baseline(conn, base, base["stats"], hi, [])
            feed(conn, hi)
            return True
        thresholds = dict(bundle["thresholds"]) | thr   # 경보선은 규칙(rule.params)이 기준
        r = F.process_batch(raw, base["stats"], **batch_kwargs(F, bundle, thresholds))
        feat = r["features"]                        # 키(data_id·row_num·coil_id) + 피처 30개 + 보조 칸
        ml = F.predict_ml(feat, bundle["models"], thresholds)
        rows = to_judgment_rows(feat, ml, thresholds,
                                roll_ids=raw[["coil_id"] + [f"roll_id_{s}" for s in range(1, 6)]])
        n = insert_judgments(conn, rows, {r["domain"]: r["run_id"] for r in runs})
        save_baseline(conn, base, r["stats"], hi, r["events"])
        feed(conn, hi)
        record_drift(conn, runs, last, hi)
    log.info("판정 %d~%d행: %d건 저장 (재생 %d)", last + 1, hi, n, target)
    return True


def main() -> None:
    """코일 판정기 본체: DB에 붙어 재생 위치를 따라 코일 묶음을 판정 → 저장 → 경보를 반복한다. 설정 오류면 기다렸다가 다시 확인"""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    signal.signal(signal.SIGTERM, _on_term)
    cache = ModelCache()
    while not _stop:
        try:
            with psycopg.connect(DSN, row_factory=dict_row, connect_timeout=5) as conn:
                conn.autocommit = True
                if not conn.execute("SELECT pg_try_advisory_lock(%s) AS ok", (LOCK_KEY,)).fetchone()["ok"]:
                    log.warning("다른 판정기가 이미 돌고 있습니다. 대기")
                    time.sleep(5)
                    continue
                log.info("판정기 시작 (데이터 %d, 묶음 %d)", DATA_ID, BATCH)
                while not _stop:
                    try:
                        busy = step(conn, cache)
                    except StopWorker as e:
                        log.error("멈춤: %s", e)
                        time.sleep(10)
                        continue
                    if not busy:
                        time.sleep(IDLE_SEC)
        except psycopg.OperationalError as e:
            log.warning("DB 연결 실패: %s", e)
            time.sleep(3)


if __name__ == "__main__":
    main()
