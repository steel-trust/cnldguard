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


# ---------- 같은 긁힘은 원인을 한 번만 찾기 (속도) ----------
# 긁힘 하나가 화면을 지나는 동안(약 4코일) S5에서 같은 가로 위치로 계속 보인다.
# 바로 앞 코일에서 원인을 찾은 긁힘과 같은 자리면 거슬러 보지 않고 그 원인을 쓴다. 모델·기준값·2장 확정은 그대로
def judge(row, detect, memory):
    return W.judge_coil(coil_id=row, row_num=row, detect=detect, start_row=2000, sec_per_coil=2.0,
                        duration=420.0, memory=memory)


def test_same_scratch_next_coil_reuses_origin_without_tracing():
    detect, calls = fake_detect({5: [SCRATCH], 4: [SCRATCH], 3: [SCRATCH]})
    mem = {}
    judge(2000, detect, mem)
    calls.clear()
    rows = judge(2001, detect, mem)
    assert {s for s, _ in calls} == {5}                      # S5 두 장만 봄
    assert [(r["stand"], r["decision"]) for r in rows] == [(5, "watch"), (4, "watch"), (3, "inspect")]
    f = rows[0]["features"]
    assert f["origin_stands"] == [3] and f["origin_reused"] == [3]
    assert [r["features"]["from_memory"] for r in rows] == [False, True, True]   # 원인 스탠드 경보가 이어진다


def test_origin_not_reused_after_a_gap():
    """건너뛴 코일이 있으면(밀림·재시작) 다시 거슬러 본다"""
    detect, calls = fake_detect({5: [SCRATCH], 4: [SCRATCH], 3: [SCRATCH]})
    mem = {}
    judge(2000, detect, mem)
    calls.clear()
    rows = judge(2002, detect, mem)
    assert {s for s, _ in calls} == {5, 4, 3, 2}
    assert {r["stand"]: r["decision"] for r in rows}[3] == "inspect"


def test_new_scratch_elsewhere_is_traced():
    mem = {}
    detect, _ = fake_detect({5: [SCRATCH], 4: [SCRATCH], 3: [SCRATCH]})
    judge(2000, detect, mem)
    other = [300, 0, 310, 200, 0.7]
    detect, calls = fake_detect({5: [SCRATCH, other], 4: [SCRATCH, other], 3: [SCRATCH]})
    rows = judge(2001, detect, mem)
    assert {s for s, _ in calls} == {5, 4, 3}               # 새 긁힘(x=300)만 거슬러 봄 → S3에 없으니 원인 S4
    f = rows[0]["features"]
    assert f["origin_stands"] == [3, 4] and f["origin_reused"] == [3]
    assert {r["stand"]: r["decision"] for r in rows}[4] == "inspect"


def test_without_memory_behaves_as_before():
    detect, calls = fake_detect({5: [SCRATCH], 4: [SCRATCH], 3: [SCRATCH]})
    judge(2000, detect, None)
    calls.clear()
    judge(2001, detect, None)
    assert {s for s, _ in calls} == {5, 4, 3, 2}


# ---------- 인접 긁힘 구별 (12/11 CV팀 수정) ----------
NEAR = [113, 0, 123, 200, 0.7]          # SCRATCH(중심 105)와 13px 떨어진 나란한 긁힘


def test_parallel_scratch_upstream_is_not_the_same_scratch():
    """S4에 바로 옆(중심 9px 넘게) 다른 긁힘만 있으면, 상자가 겹쳐도 같은 긁힘이 아님 → 원인 S5"""
    detect, _ = fake_detect({5: [SCRATCH], 4: [[105, 0, 125, 200, 0.7]]})   # 중심 115(10px), 상자 겹침 50%
    rows = W.judge_coil(coil_id=7, row_num=2000, detect=detect, start_row=2000, sec_per_coil=2.0, duration=420.0)
    by = {r["stand"]: r["decision"] for r in rows}
    assert by[5] == "inspect" and by[4] == "normal"


def test_two_adjacent_scratches_get_their_own_origin():
    detect, _ = fake_detect({5: [SCRATCH, NEAR], 4: [SCRATCH, NEAR], 3: [NEAR]})
    rows = W.judge_coil(coil_id=7, row_num=2000, detect=detect, start_row=2000, sec_per_coil=2.0, duration=420.0)
    by = {r["stand"]: r for r in rows}
    assert by[5]["features"]["origin_stands"] == [3, 4]
    assert by[4]["decision"] == "inspect" and by[3]["decision"] == "inspect"
    per = sorted((round((g["x1"] + g["x2"]) / 2), g["origin"]) for g in by[5]["features"]["scratches"])
    assert per == [(105, 4), (118, 3)]                       # 긁힘마다 원인을 따로 남김


def test_memory_not_reused_for_neighbor_scratch():
    """앞 코일 긁힘과 13px 떨어진 새 긁힘은 원인을 이어 쓰지 않고 거슬러 봄"""
    mem = {}
    detect, _ = fake_detect({5: [SCRATCH], 4: [SCRATCH], 3: [SCRATCH]})
    judge(2000, detect, mem)
    detect, calls = fake_detect({5: [NEAR], 4: [NEAR]})
    rows = judge(2001, detect, mem)
    assert 4 in {s for s, _ in calls}
    f = rows[0]["features"]
    assert f["origin_stands"] == [4] and f["origin_reused"] == []


def test_many_scratches_one_inference_per_camera():
    """긁힘이 3개여도 카메라마다 사진 2장만 본다 (쪼갠 만큼 느려지지 않게)"""
    a, b, c = [100, 0, 110, 200, 0.6], [130, 0, 140, 200, 0.6], [160, 0, 170, 200, 0.6]
    detect, calls = fake_detect({5: [a, b, c], 4: [a, b, c], 3: [b, c], 2: [c]})
    rows = W.judge_coil(coil_id=7, row_num=2000, detect=detect, start_row=2000, sec_per_coil=2.0, duration=420.0)
    assert sorted(calls) == sorted([(s, t) for s in (5, 4, 3, 2, 1) for t in (0.0, 0.2)])
    assert sorted(g["origin"] for g in rows[0]["features"]["scratches"]) == [2, 3, 4]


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


# ---------- 되감기 (재생을 뒤로 옮김) ----------
def test_next_rows_restart_near_replay_after_seek_back():
    """판정 위치(20004)보다 재생(5000)이 뒤면, 재생 위치 바로 앞부터 다시 판정한다 (빈 화면 방지)"""
    assert W.next_rows(judged=20004, target=5000, batch=3, max_lag=60, start_row=2000) == ([4998, 4999, 5000], None)


def test_next_rows_seek_back_before_start():
    assert W.next_rows(judged=20004, target=1500, batch=3, max_lag=60, start_row=2000) == ([], None)


def test_rows_to_judge_skips_already_judged():
    """되감은 구간에 이미 판정이 있으면 모델을 다시 돌리지 않는다"""
    assert W.rows_to_judge([4998, 4999, 5000], already={4999}) == [4998, 5000]
