"""표면 판정 규칙 단위 테스트 (TDD: 이 테스트를 먼저 쓰고 surface_rules.py를 만든다)

규칙 (12/10 결정, 결과 보기 전에 고정)
  - 코일 1개 = 영상의 한 시각. 시각 = (코일 행 - 시작 행) × 코일당 초, 영상 길이로 나눈 나머지 (반복 재생)
  - S5(출측) 카메라만 매 코일 검사. 0.2초 간격 2장 모두 같은 자리(가로 위치)에서 잡혀야 확정
    (판이 위→아래로 흐르므로 세로 긁힘은 프레임 사이에 가로 위치가 같다)
  - 확정되면 S4→S1로 거슬러 올라가며 같은 자리에 긁힘이 있는지 본다. 처음 나타난 카메라 = 원인 스탠드
  - 판정 행: 카메라 1대 = 1행. 원인 스탠드 = inspect, 그 뒤 카메라에서 보임 = watch, 안 보임 = normal
"""
import pytest

import surface_rules as R


# ---------- 코일 → 영상 시각 ----------
def test_video_time_starts_at_zero_and_steps_per_coil():
    assert R.video_time(2000, start_row=2000, sec_per_coil=2.0, duration=420.0) == 0.0
    assert R.video_time(2001, start_row=2000, sec_per_coil=2.0, duration=420.0) == 2.0


def test_video_time_wraps_for_looping_video():
    assert R.video_time(2210, start_row=2000, sec_per_coil=2.0, duration=420.0) == pytest.approx(0.0)
    assert R.video_time(2211, start_row=2000, sec_per_coil=2.0, duration=420.0) == pytest.approx(2.0)


def test_video_time_rejects_rows_before_start():
    with pytest.raises(ValueError):
        R.video_time(1999, start_row=2000, sec_per_coil=2.0, duration=420.0)


def test_frame_times_two_frames_gap_and_wrap():
    assert R.frame_times(10.0, duration=420.0) == pytest.approx([10.0, 10.2])
    assert R.frame_times(419.9, duration=420.0) == pytest.approx([419.9, 0.1])


# ---------- 2장 확정 ----------
def box(x1, x2, y1=0, y2=100, s=0.5):
    return [x1, y1, x2, y2, s]


def test_confirm_needs_same_scratch_in_both_frames():
    f1 = [box(100, 110, 0, 200, 0.6), box(300, 305)]
    f2 = [box(101, 111, 40, 240, 0.4)]               # 같은 긁힘이 아래로 흘러감 (가로 중심 같음)
    got = R.confirm([f1, f2])
    assert len(got) == 1
    assert got[0]["x1"] == pytest.approx(100) and got[0]["x2"] == pytest.approx(111)
    assert got[0]["y1"] == pytest.approx(0) and got[0]["y2"] == pytest.approx(200)   # 세로는 첫 장 기준
    assert got[0]["score"] == pytest.approx(0.6)       # 두 장 중 높은 점수


def test_confirm_drops_single_frame_hits():
    assert R.confirm([[box(100, 110)], []]) == []
    assert R.confirm([[box(100, 110)], [box(200, 210)]]) == []


def test_confirm_center_more_than_8px_apart_is_not_same():
    assert R.confirm([[box(100, 110)], [box(109, 119)]]) == []          # 중심 105 vs 114 (9px)
    assert len(R.confirm([[box(100, 110)], [box(108, 118)]])) == 1      # 중심 105 vs 113 (8px)


# ---------- 인접 긁힘 구별 (12/11 CV팀 수정): 한 장 안 상자 정리 ----------
# 같은 긁힘 = 가로 중심 차이 8px 이내. 같은 세로줄의 틈 20px 이상 = 다른 긁힘. 조각 면적 70% 이상이 긴 상자 안 = 중복
def test_parallel_boxes_13px_apart_are_two_scratches():
    assert len(R.scratches([box(100, 112, 0, 200), box(113, 125, 0, 200)])) == 2   # 중심 106 vs 119, 상자는 맞닿음


def test_overlapping_boxes_more_than_8px_apart_stay_separate():
    assert len(R.scratches([box(100, 120, 0, 200), box(110, 130, 0, 200)])) == 2   # 상자 겹침 50%, 중심 10px


def test_boxes_3px_apart_are_one_scratch():
    got = R.scratches([box(100, 112, 0, 200, 0.4), box(103, 115, 0, 200, 0.7)])
    assert len(got) == 1 and got[0]["score"] == pytest.approx(0.7)


def test_same_column_pieces_46px_gap_are_two():
    assert len(R.scratches([box(100, 112, 0, 100), box(101, 113, 146, 250)])) == 2


def test_same_column_pieces_small_gap_join():
    got = R.scratches([box(100, 112, 0, 100), box(101, 113, 110, 250)])            # 틈 10px
    assert len(got) == 1
    assert got[0]["y1"] == pytest.approx(0) and got[0]["y2"] == pytest.approx(250)


def test_long_box_with_two_separated_pieces_keeps_pieces():
    long_, a, b = box(98, 114, 0, 300, 0.5), box(100, 112, 0, 100, 0.6), box(101, 113, 200, 300, 0.4)
    got = sorted(R.scratches([long_, a, b]), key=lambda g: g["y1"])
    assert [(g["y1"], g["y2"]) for g in got] == [(0, 100), (200, 300)]


def test_long_box_with_one_piece_keeps_long_box():
    got = R.scratches([box(98, 114, 0, 300, 0.5), box(100, 112, 50, 150, 0.6)])
    assert len(got) == 1
    assert (got[0]["y1"], got[0]["y2"]) == (0, 300) and got[0]["score"] == pytest.approx(0.6)


def test_long_box_with_touching_pieces_keeps_long_box():
    got = R.scratches([box(98, 114, 0, 300), box(100, 112, 0, 140), box(100, 112, 150, 300)])   # 틈 10px
    assert len(got) == 1 and (got[0]["y1"], got[0]["y2"]) == (0, 300)


def test_confirm_pairs_top_down_in_same_column():
    """같은 세로줄 긁힘 2개: 두 장 사이 강판이 내려가도 위에서부터 1:1로 짝지음"""
    f1 = [box(100, 112, 0, 80, 0.6), box(100, 112, 200, 280, 0.5)]
    f2 = [box(101, 113, 40, 120, 0.4), box(101, 113, 240, 320, 0.3)]
    got = sorted(R.confirm([f1, f2]), key=lambda g: g["y1"])
    assert [(g["y1"], g["score"]) for g in got] == [(0, 0.6), (200, 0.5)]


def test_confirm_one_to_one():
    """2장째에 하나만 있으면 첫 장 둘 중 하나만 확정"""
    f1 = [box(100, 112, 0, 80), box(100, 112, 200, 280)]
    assert len(R.confirm([f1, [box(101, 113, 40, 120)]])) == 1


# ---------- 같은 긁힘 판단 ----------
def sc(x1, x2, y1=0, y2=100):
    return {"x1": x1, "x2": x2, "y1": y1, "y2": y2, "score": 0.5}


def test_same_scratch_across_cameras_needs_center_and_vertical_overlap():
    assert R.same_scratch(sc(100, 112), sc(105, 117))                   # 중심 5px, 세로 겹침
    assert not R.same_scratch(sc(100, 112), sc(113, 125))               # 중심 13px
    assert not R.same_scratch(sc(100, 112, 0, 100), sc(100, 112, 150, 250))   # 세로 안 겹침


def test_same_line_for_memory_uses_center_only():
    assert R.same_line(sc(100, 112, 0, 100), sc(104, 116, 300, 400))    # 다음 코일엔 세로 위치가 바뀜
    assert not R.same_line(sc(100, 112), sc(109, 121))                  # 9px


# ---------- 원인 스탠드 ----------
def test_origin_is_first_camera_where_scratch_appears():
    seen = {5: True, 4: True, 3: True, 2: False, 1: False}
    looked = []

    def look(stand):
        looked.append(stand)
        return seen[stand]
    assert R.trace_origin(look) == 3
    assert looked == [4, 3, 2]                        # 안 보이는 곳에서 멈춘다 (S1은 안 봄)


def test_origin_s1_when_seen_everywhere():
    assert R.trace_origin(lambda s: True) == 1


def test_origin_s5_when_only_exit_camera_sees():
    assert R.trace_origin(lambda s: False) == 5


# ---------- 여러 긁힘 같이 추적 (카메라마다 한 번만 봄) ----------
def test_trace_all_looks_each_camera_once_for_all_scratches():
    a, b = sc(100, 112), sc(113, 125)
    world = {4: [sc(100, 112), sc(113, 125)], 3: [sc(113, 125)], 2: []}
    looked = []

    def look(stand):
        looked.append(stand)
        return world[stand]
    origins, hits = R.trace_all([a, b], look)
    assert origins == [4, 3]
    assert looked == [4, 3, 2]                        # 긁힘이 2개여도 카메라당 한 번
    assert hits[3] == [sc(113, 125)] and hits[2] == []


def test_trace_all_stops_when_no_scratch_left():
    looked = []
    origins, _ = R.trace_all([sc(100, 112)], lambda s: looked.append(s) or [])
    assert origins == [5] and looked == [4]
    assert R.trace_all([], lambda s: 1 / 0) == ([], {})


# ---------- 판정 행 (긁힘 목록에서 만든다) ----------
def g(origin, x1=100, x2=111, score=0.6, reused=False):
    return {"x1": x1, "x2": x2, "y1": 0, "y2": 200, "score": score, "origin": origin, "reused": reused}


def test_rows_mark_origin_inspect_downstream_watch_upstream_normal():
    rows = R.judgment_rows(
        coil_id=5_002_100,
        checked={5: [{"x1": 100, "x2": 111, "score": 0.6}], 4: [{"x1": 100, "x2": 111, "score": 0.5}],
                 3: [{"x1": 99, "x2": 110, "score": 0.4}], 2: []},
        scratches=[g(3)], t=12.0)
    by = {r["stand"]: r for r in rows}
    assert set(by) == {5, 4, 3, 2}                    # 본 카메라만 행을 만든다
    assert by[3]["decision"] == "inspect" and by[4]["decision"] == "watch" and by[5]["decision"] == "watch"
    assert by[2]["decision"] == "normal"
    assert by[3]["prob"] == pytest.approx(0.4) and by[2]["prob"] == 0.0
    assert by[3]["features"]["origin_stands"] == [3] and by[3]["features"]["t"] == 12.0
    assert all(r["features"]["scratches"] == [g(3)] for r in rows)       # 모든 행에 긁힘별 원인
    assert all(r["domain"] == "surface" and r["coil_id"] == 5_002_100 for r in rows)


def test_rows_normal_coil_only_exit_camera():
    rows = R.judgment_rows(coil_id=1, checked={5: []}, scratches=[], t=0.0)
    assert [(r["stand"], r["decision"]) for r in rows] == [(5, "normal")]


def test_rows_two_origins_each_get_inspect():
    """원인이 다른 긁힘 두 개(S2, S4) → 두 스탠드 모두 점검 행 (경보가 빠지지 않게)"""
    rows = R.judgment_rows(coil_id=1, checked={5: [], 4: [], 3: [], 2: [], 1: []},
                           scratches=[g(2), g(4, 130, 142)], t=0.0)
    by = {r["stand"]: r["decision"] for r in rows}
    assert by == {5: "watch", 4: "inspect", 3: "watch", 2: "inspect", 1: "normal"}


def test_rows_from_memory_fill_origin_and_downstream():
    """원인을 이어 쓴 긁힘: 다시 보지 않은 카메라도 원인 = 점검, 그 뒤 = 관찰 행을 만든다 (표시: from_memory)"""
    rows = R.judgment_rows(coil_id=1, checked={5: [{"x1": 100, "x2": 111, "score": 0.6}]},
                           scratches=[g(3, reused=True)], t=0.0)
    by = {r["stand"]: r for r in rows}
    assert {s: r["decision"] for s, r in by.items()} == {5: "watch", 4: "watch", 3: "inspect"}
    assert by[3]["features"]["from_memory"] and not by[5]["features"]["from_memory"]
    assert by[3]["score"] == pytest.approx(0.6)       # S5에서 본 점수
