"""cv-worker: 표면 카메라 5대(시뮬레이션) B안 판정기

재생 위치(replay_state)를 따라 코일마다
  1) S5(출측) 카메라 영상의 그 시각 2장(0.2초 간격)을 선형 긁힘 모델로 판정 → 2장 모두 같은 자리면 확정
  2) 확정된 긁힘마다 S4→S1 카메라를 거슬러 보며 처음 나타난 카메라 = 원인 스탠드
  3) judgment(domain='surface')에 카메라마다 1행 저장 → tcm.feed_surface_alarms 로 경보
안전장치: 승인(active)된 모델 버전만, 등록 sha256과 같은 파일만, 모델 저장소 안 파일만 연다 (아니면 멈춤)
영상: CV_VIDEO_DIR/cam_s1.mp4 ~ cam_s5.mp4 (git 밖). 원인 스탠드는 영상 생성 때 무작위로 정한 시뮬레이션 값
규칙 테스트: tests/test_surface_rules.py · tests/test_cv_worker.py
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

import surface_rules as R

log = logging.getLogger("cv-worker")
DSN = (f"host={os.getenv('DB_HOST', 'db')} dbname={os.getenv('DB_NAME', 'coldguard')} "
       f"user={os.getenv('DB_USER', 'coldguard_cv')} password={os.getenv('DB_PASSWORD', '')}")
DATA_ID = int(os.getenv("REPLAY_DATA_ID", "5"))
REPLAY_START = int(os.getenv("REPLAY_START", "2000"))
SEC_PER_COIL = float(os.getenv("CV_SEC_PER_COIL", "2.0"))
BATCH = int(os.getenv("CV_BATCH", "3"))
MAX_LAG = int(os.getenv("CV_MAX_LAG", "60"))          # 재생보다 이만큼 넘게 밀리면 앞으로 건너뜀 (기록 남김)
IDLE_SEC = float(os.getenv("CV_IDLE_SEC", "0.5"))
THREADS = int(os.getenv("CV_THREADS", "1"))           # 코일 판정기와 CPU를 나눠 쓴다
MODEL_ROOT = Path(os.getenv("MODEL_STORE", "/srv/coldguard/models")).resolve()
VIDEO_DIR = Path(os.getenv("CV_VIDEO_DIR", "/srv/coldguard/models/cv/videos"))
LOCK_KEY = 7_2026_12_10
_stop = False


class StopWorker(RuntimeError):
    """설정이 잘못돼 계속 돌면 안 되는 경우. 다음 바퀴에서 다시 확인한다."""


def _on_term(*_):
    """SIGTERM(컨테이너 종료)을 받으면 지금 묶음을 끝내고 멈추도록 표시한다"""
    global _stop
    _stop = True


# ---------- 순수 계산 (테스트 대상) ----------
def judge_coil(coil_id: int, row_num: int, detect, start_row: int, sec_per_coil: float, duration: float,
               memory: dict | None = None) -> list[dict]:
    """detect(stand, t) → 그 카메라 그 시각 사진의 상자 목록 [[x1,y1,x2,y2,score], ...]

    memory: 코일 사이에 넘기는 dict (없으면 매번 거슬러 봄). 바로 앞 코일에서 원인을 찾은 긁힘과
    S5에서 같은 자리(가로 위치)면 거슬러 보지 않고 그 원인을 그대로 쓴다 (같은 긁힘이 여러 코일에 걸쳐 보이므로)
    """
    t = R.video_time(row_num, start_row, sec_per_coil, duration)
    ts = R.frame_times(t, duration)
    cache: dict[int, list[dict]] = {}

    def confirmed(stand: int) -> list[dict]:
        """카메라 하나의 사진 2장을 한 번만 판정해 확정 긁힘을 캐시한다 (같은 코일에서 다시 부르면 캐시 사용)"""
        if stand not in cache:
            cache[stand] = R.confirm([detect(stand, x) for x in ts])
        return cache[stand]

    prev = memory.get("seen", []) if memory is not None and memory.get("row") == row_num - 1 else []
    exit_found = confirmed(R.EXIT_STAND)
    checked = {R.EXIT_STAND: exit_found}
    origins, reused, seen_now = [], [], []
    for sc in exit_found:
        known = next((p for p in prev if R.same_spot(p, sc)), None)
        if known is not None:
            origin = known["origin"]
            reused.append(origin)
        else:
            def seen(stand, sc=sc):
                hit = [b for b in confirmed(stand) if R.same_spot(b, sc)]
                lst = checked.setdefault(stand, [])
                lst.extend(b for b in hit if b not in lst)
                return bool(hit)
            origin = R.trace_origin(seen)
        origins.append(origin)
        seen_now.append({"x1": sc["x1"], "x2": sc["x2"], "origin": origin})
    if memory is not None:
        memory.update(row=row_num, seen=seen_now)
    rows = R.judgment_rows(coil_id, checked, origins, t)
    for r in rows:
        r["features"]["origin_reused"] = sorted(set(reused))
    return rows


def check_model(run: dict) -> tuple[Path, str, float]:
    """표면 모델 안전장치: 승인(active) 버전인지, 모델 저장소 안 파일인지, sha256이 등록값과 같은지 확인한다. 아니면 멈춤"""
    if run.get("version_status") != "active":
        raise StopWorker("표면 운영 실행의 모델 버전이 active가 아닙니다 (승인 전 모델은 판정에 쓰지 않음)")
    p = Path(run["artifact_path"]).resolve()
    if MODEL_ROOT not in p.parents:
        raise StopWorker(f"모델 저장소 밖의 경로: {run['artifact_path']}")
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != run["sha256"]:
        raise StopWorker(f"모델 파일 sha256 불일치 (등록 {run['sha256'][:12]}…, 실제 {h.hexdigest()[:12]}…). 열지 않습니다")
    params = run.get("params") or {}
    return p, params.get("model_kind", "yolo"), float(params["threshold"])


def next_rows(judged: int, target: int, batch: int, max_lag: int, start_row: int):
    """반환: (이번에 판정할 행들, 건너뛴 구간 또는 None)

    재생을 뒤로 옮기면(target < judged) 재생 위치 바로 앞부터 다시 판정한다 → 되감은 구간 화면이 비지 않게
    """
    if target < judged:
        first = max(start_row, target - batch + 1)
        return list(range(first, target + 1)), None
    first = max(judged + 1, start_row)
    skipped = None
    if target - first > max_lag:
        skipped = (first, target - max_lag - 1)
        first = target - max_lag
    return list(range(first, min(first + batch - 1, target) + 1)), skipped


def rows_to_judge(rows: list[int], already: set[int]) -> list[int]:
    """이미 판정이 있는 코일은 다시 돌리지 않는다 (되감기 뒤 재생이 판정된 구간을 다시 지날 때)"""
    return [r for r in rows if r not in already]


# ---------- 영상·모델 ----------
class Cameras:
    """cam_s1~5.mp4 에서 시각 t의 프레임을 꺼내 모델로 판정"""
    def __init__(self, model_path: Path, kind: str, conf: float):
        """모델(ONNX)과 카메라 5대 영상을 연다. 영상이 없거나 길이가 서로 다르면 멈춘다"""
        import cv2  # noqa: F401  (컨테이너에만 설치)
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from linear_infer import Detector
        self.cv2 = cv2
        self.det = Detector(str(model_path), kind, threads=THREADS)
        self.conf = conf
        self.caps, self.duration = {}, None
        for s in range(1, 6):
            f = VIDEO_DIR / f"cam_s{s}.mp4"
            cap = cv2.VideoCapture(str(f))
            if not cap.isOpened():
                raise StopWorker(f"표면 카메라 영상이 없습니다: {f}")
            fps, n = cap.get(cv2.CAP_PROP_FPS), cap.get(cv2.CAP_PROP_FRAME_COUNT)
            d = n / fps if fps else 0
            if self.duration is None:
                self.duration = d
            elif abs(d - self.duration) > 0.1:
                raise StopWorker(f"카메라 영상 길이가 서로 다릅니다: {f} {d:.1f}초 vs {self.duration:.1f}초")
            self.caps[s] = cap

    def detect(self, stand: int, t: float) -> list:
        """카메라 stand의 영상에서 t초 프레임을 꺼내 YOLO로 판정한 상자 목록 [[x1,y1,x2,y2,score], ...]"""
        cap = self.caps[stand]
        cap.set(self.cv2.CAP_PROP_POS_MSEC, t * 1000)
        ok, img = cap.read()
        if not ok:
            raise StopWorker(f"S{stand} 영상 {t:.1f}초 프레임을 읽지 못했습니다")
        return self.det(img, conf=self.conf).tolist()


# ---------- DB ----------
def active_run(conn):
    """표면 운영 실행(model_run)과 모델 버전 정보(상태·경로·sha256)를 읽는다"""
    return conn.execute("""
        SELECT m.run_id, r.rule_version, r.params, v.status AS version_status, v.artifact_path, v.sha256
        FROM tcm.model_run m JOIN tcm.rule r USING (rule_version)
        LEFT JOIN tcm.model_version v ON v.rule_version = r.rule_version
        WHERE m.data_id = %s AND m.domain = 'surface' AND m.is_active""", (DATA_ID,)).fetchone()


def step(conn, state: dict) -> bool:
    """한 바퀴: 재생 위치까지 아직 판정 안 한 코일을 조금씩(BATCH) 판정·저장하고 표면 경보를 만든다. 일한 게 있으면 True"""
    run = active_run(conn)
    if run is None:
        raise StopWorker("표면 운영 실행(model_run, domain=surface)이 없습니다")
    if state.get("key") != (run["artifact_path"], run["sha256"]):
        path, kind, conf = check_model(run)
        state["cams"] = Cameras(path, kind, conf)
        state["key"] = (run["artifact_path"], run["sha256"])
        state["memory"] = {}      # 모델이 바뀌면 앞 코일 원인 기억도 버림
        log.info("표면 모델 로드: %s (%s…) %s conf %.2f, 영상 %.0f초", path.name, run["sha256"][:12], kind, conf,
                 state["cams"].duration)
    cams = state["cams"]
    target = conn.execute("SELECT row_num FROM tcm.replay_state WHERE data_id = %s", (DATA_ID,)).fetchone()
    if not target:
        return False
    with conn.transaction():
        conn.execute("INSERT INTO tcm.surface_state (run_id) VALUES (%s) ON CONFLICT DO NOTHING", (run["run_id"],))
        judged = conn.execute("SELECT judged_row FROM tcm.surface_state WHERE run_id = %s FOR UPDATE",
                              (run["run_id"],)).fetchone()["judged_row"]
        rows, skipped = next_rows(judged, target["row_num"], BATCH, MAX_LAG, REPLAY_START)
        if not rows:
            return False
        if skipped:
            log.warning("재생보다 많이 밀려 %d~%d행 표면 판정을 건너뜀", *skipped)
        coils = {r["row_num"]: r["coil_id"] for r in conn.execute(
            "SELECT row_num, coil_id FROM tcm.coil WHERE data_id = %s AND row_num = ANY(%s)", (DATA_ID, rows))}
        already = {r["row_num"] for r in conn.execute(
            "SELECT DISTINCT row_num FROM tcm.judgment WHERE run_id = %s AND row_num = ANY(%s)", (run["run_id"], rows))}
        n_alarm_rows = 0
        for row in rows_to_judge(rows, already):
            if row not in coils:
                continue
            for j in judge_coil(coils[row], row, cams.detect, REPLAY_START, SEC_PER_COIL, cams.duration,
                                state.setdefault("memory", {})):
                conn.execute("""INSERT INTO tcm.judgment (run_id, domain, coil_id, stand, score, prob, decision, features)
                                VALUES (%s, 'surface', %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""",
                             (run["run_id"], j["coil_id"], j["stand"], j["score"], j["prob"], j["decision"],
                              json.dumps(j["features"])))
                n_alarm_rows += j["decision"] == "inspect"
        conn.execute("SELECT * FROM tcm.feed_surface_alarms(%s::smallint, %s, %s)", (DATA_ID, rows[0] - 1, rows[-1]))
        conn.execute("UPDATE tcm.surface_state SET judged_row = %s, updated_at = now() WHERE run_id = %s",
                     (rows[-1], run["run_id"]))
    log.info("표면 판정 %d~%d행 (재생 %d)%s", rows[0], rows[-1], target["row_num"],
             f", 원인 판정 {n_alarm_rows}건" if n_alarm_rows else "")
    return True


def main() -> None:
    """표면 판정기 본체: DB 잠금(한 대만 실행)을 잡고 step을 반복한다. 설정 오류면 10초 뒤 다시 확인"""
    import psycopg
    from psycopg.rows import dict_row
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    signal.signal(signal.SIGTERM, _on_term)
    state: dict = {}
    while not _stop:
        try:
            with psycopg.connect(DSN, row_factory=dict_row, connect_timeout=5) as conn:
                conn.autocommit = True
                if not conn.execute("SELECT pg_try_advisory_lock(%s) AS ok", (LOCK_KEY,)).fetchone()["ok"]:
                    log.warning("다른 표면 판정기가 이미 돌고 있습니다. 대기")
                    time.sleep(5)
                    continue
                log.info("표면 판정기 시작 (데이터 %d, 코일당 %.1f초)", DATA_ID, SEC_PER_COIL)
                while not _stop:
                    try:
                        busy = step(conn, state)
                    except StopWorker as e:
                        log.error("멈춤: %s", e)
                        state.clear()
                        time.sleep(10)
                        continue
                    if not busy:
                        time.sleep(IDLE_SEC)
        except psycopg.OperationalError as e:
            log.warning("DB 연결 실패: %s", e)
            time.sleep(3)


if __name__ == "__main__":
    main()
