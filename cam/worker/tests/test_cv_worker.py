"""cv-worker 단위 테스트 (DB·영상·모델 없이). TDD: main.py보다 먼저 씀

  - 코일 1개 판정: S5 2장 → 확정 → S4→S1 추적 → 카메라별 판정 행
  - 모델 확인: 승인(active)된 버전만, 등록 sha256과 같은 파일만, 모델 저장소 안 파일만
  - 밀림 처리: 재생보다 너무 뒤처지면 앞으로 건너뛰고 기록한다
"""
import hashlib

import pytest

import main as W

SCRATCH = [100, 0, 110, 200, 0.6]


def fake_detect(world):
    """world[stand] = 그 카메라에 보이는 상자 목록 (두 장 모두 같다고 가정). 부른 기록을 남김"""
    calls = []

    def detect(stand, t):
        calls.append((stand, round(t, 3)))
        return list(world.get(stand, []))
    return detect, calls


def test_normal_coil_checks_only_exit_camera_twice():
    detect, calls = fake_detect({})
    rows = W.judge_coil(coil_id=7, row_num=2005, detect=detect, start_row=2000, sec_per_coil=2.0, duration=420.0)
    assert [(r["stand"], r["decision"]) for r in rows] == [(5, "normal")]
    assert calls == [(5, 10.0), (5, 10.2)]


def test_scratch_from_s3_is_traced_back():
    detect, calls = fake_detect({5: [SCRATCH], 4: [SCRATCH], 3: [SCRATCH]})
    rows = W.judge_coil(coil_id=7, row_num=2000, detect=detect, start_row=2000, sec_per_coil=2.0, duration=420.0)
    by = {r["stand"]: r["decision"] for r in rows}
    assert by == {5: "watch", 4: "watch", 3: "inspect", 2: "normal"}
    assert {s for s, _ in calls} == {5, 4, 3, 2}          # S1은 볼 필요 없음


def test_scratch_elsewhere_upstream_does_not_count():
    """S4에 다른 자리의 긁힘만 있으면 이 긁힘의 원인은 S5"""
    detect, _ = fake_detect({5: [SCRATCH], 4: [[300, 0, 310, 200, 0.7]]})
    rows = W.judge_coil(coil_id=7, row_num=2000, detect=detect, start_row=2000, sec_per_coil=2.0, duration=420.0)
    by = {r["stand"]: r["decision"] for r in rows}
    assert by[5] == "inspect" and by[4] == "normal"


# ---------- 모델 확인 ----------
@pytest.fixture
def store(tmp_path, monkeypatch):
    root = tmp_path / "models"
    (root / "cv").mkdir(parents=True)
    f = root / "cv" / "yolo_best.onnx"
    f.write_bytes(b"onnx-bytes")
    monkeypatch.setattr(W, "MODEL_ROOT", root.resolve())
    return f, hashlib.sha256(b"onnx-bytes").hexdigest()


def run_row(path, sha, status="active", params=None):
    return {"run_id": 1, "rule_version": "surface-yolo-v1", "version_status": status, "artifact_path": str(path),
            "sha256": sha, "params": params or {"model_kind": "yolo", "threshold": 0.2}}


def test_model_check_passes_when_all_match(store):
    path, sha = store
    assert W.check_model(run_row(path, sha)) == (path.resolve(), "yolo", 0.2)


def test_model_check_rejects_unapproved(store):
    path, sha = store
    with pytest.raises(W.StopWorker, match="active"):
        W.check_model(run_row(path, sha, status="candidate"))


def test_model_check_rejects_sha_mismatch(store):
    path, _ = store
    with pytest.raises(W.StopWorker, match="sha256"):
        W.check_model(run_row(path, "0" * 64))


def test_model_check_rejects_file_outside_store(store, tmp_path):
    _, _ = store
    evil = tmp_path / "evil.onnx"
    evil.write_bytes(b"x")
    with pytest.raises(W.StopWorker, match="저장소 밖"):
        W.check_model(run_row(evil, hashlib.sha256(b"x").hexdigest()))


# ---------- 밀림 ----------
def test_next_rows_follow_replay_in_small_batches():
    assert W.next_rows(judged=2004, target=2010, batch=3, max_lag=50, start_row=2000) == ([2005, 2006, 2007], None)


def test_next_rows_start_at_replay_start():
    assert W.next_rows(judged=-1, target=2001, batch=5, max_lag=50, start_row=2000) == ([2000, 2001], None)


def test_next_rows_skip_ahead_when_far_behind():
    rows, skipped = W.next_rows(judged=2000, target=2200, batch=2, max_lag=50, start_row=2000)
    assert rows == [2150, 2151] and skipped == (2001, 2149)
