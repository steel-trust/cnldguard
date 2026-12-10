"""주차별 CT 규칙 단위 테스트 (TDD: 테스트를 먼저 쓰고 ml/ct_rules.py를 만든다)

지키는 규칙 (ct_weekly.py 머리말과 같음)
  - 파일 5를 시간순 4주로 똑같이 나눈다
  - 회차 k(1~3): 학습 = 파일 3·4 + 5번 1~k주차, 채점 = k+1주차. 채점 주는 학습에 절대 들어가지 않는다
  - 게이트: 4개 분야 모두 재현율 >=, 오경보/1000 <=, 놓침 <= 이면 통과. 하나라도 나빠지면 탈락
"""
import numpy as np
import pytest

import ct_rules as R

TYPES = ["reduction", "workroll", "bearing", "electric"]


def m(recall=1.0, fa=1.0, fn=0):
    return {"recall": recall, "FA_per_1000": fa, "FN": fn}


def both(**kw):
    return {t: m(**kw) for t in TYPES}


# ---------- 주차 나누기 ----------
def test_week_of_splits_into_four_equal_weeks():
    w = R.week_of(np.arange(20000))
    assert w.min() == 0 and w.max() == 3
    assert np.bincount(w).tolist() == [5000, 5000, 5000, 5000]


def test_week_of_is_in_time_order():
    w = R.week_of(np.arange(20005))
    assert (np.diff(w) >= 0).all()          # 뒤로 갈수록 주차가 줄지 않음


# ---------- 회차별 학습·채점 범위 ----------
@pytest.mark.parametrize("k", [1, 2, 3])
def test_round_never_trains_on_scored_week(k):
    data_id = np.array([3] * 10 + [4] * 10 + [5] * 40)
    week = np.array([-1] * 20 + [0] * 10 + [1] * 10 + [2] * 10 + [3] * 10)
    train, test = R.round_masks(data_id, week, k)
    assert not (train & test).any()                       # 겹치지 않음
    assert test.sum() == 10 and (week[test] == k).all()   # 채점 = k+1주차(0부터 세면 k)
    assert train[data_id != 5].all()                      # 파일 3·4는 늘 학습
    assert set(week[train & (data_id == 5)]) == set(range(k))  # 5번은 1~k주차만


def test_round_out_of_range_is_rejected():
    with pytest.raises(ValueError):
        R.round_masks(np.array([5]), np.array([0]), 4)   # 4주차 뒤엔 채점할 주가 없다
    with pytest.raises(ValueError):
        R.round_masks(np.array([5]), np.array([0]), 0)


# ---------- 게이트 ----------
def test_gate_passes_when_nothing_gets_worse():
    ok, why = R.gate(both(recall=1.0, fa=0.2, fn=1), both(recall=1.0, fa=1.4, fn=1), TYPES)
    assert ok and why == []


@pytest.mark.parametrize("field,cand,act", [
    ("recall", m(recall=0.9), m(recall=1.0)),
    ("FA_per_1000", m(fa=2.0), m(fa=1.0)),
    ("FN", m(fn=2), m(fn=1)),
])
def test_gate_rejects_any_single_worse_metric(field, cand, act):
    c, a = both(), both()
    c["workroll"], a["workroll"] = cand, act
    ok, why = R.gate(c, a, TYPES)
    assert not ok
    assert len(why) == 1 and why[0].startswith("workroll")


def test_gate_real_case_v12_rejected_for_one_missed_workroll():
    """12/8 실제 사례: 오경보는 14→3으로 크게 줄었지만 작업롤 놓침 +1 → 탈락이어야 한다"""
    act, cand = both(fa=0.5, fn=0), both(fa=0.1, fn=0)
    act["workroll"], cand["workroll"] = m(recall=1.0, fa=2.0, fn=0), m(recall=0.9, fa=0.0, fn=1)
    ok, why = R.gate(cand, act, TYPES)
    assert not ok and any("workroll 놓침" in w for w in why)


def test_gate_missing_domain_is_rejected():
    c = both()
    del c["bearing"]
    ok, why = R.gate(c, both(), TYPES)
    assert not ok and any("bearing" in w for w in why)


# ---------- 데이터팀 모델 등록 게이트 (evaluate.gate_check) ----------
import evaluate  # noqa: E402

BASE = {"recall": 1.0, "false_alarm_per_1000_normal": 1.5, "FN": 0}


def test_register_gate_passes_equal_or_better():
    assert evaluate.gate_check(BASE, {"recall": 1.0, "false_alarm_per_1000_normal": 1.0, "FN": 0})["passed"]


def test_register_gate_fails_without_base():
    """비교 기준이 없으면 통과시키지 않는다 (처음 등록도 사람이 기준을 정해야 함)"""
    r = evaluate.gate_check(None, {"recall": 1.0, "false_alarm_per_1000_normal": 0.0, "FN": 0})
    assert not r["passed"] and all(not c["ok"] for c in r["checks"])


@pytest.mark.parametrize("key,val", [("recall", 0.99), ("false_alarm_per_1000_normal", 1.6), ("FN", 1)])
def test_register_gate_fails_on_any_worse(key, val):
    cand = dict(BASE, **{key: val})
    r = evaluate.gate_check(BASE, cand)
    assert not r["passed"] and [c["metric"] for c in r["checks"] if not c["ok"]] == [key]


# ---------- 주 데이터 도착 → 몇 회차를 돌릴지 (DAG which_round가 쓰는 규칙) ----------
@pytest.mark.parametrize("landed,done,expect", [
    (1, [], None),        # 1주차만 도착: 학습용으로 쌓아 두고 기다림
    (2, [], 1),           # 2주차 도착: 1회차 (1주차 학습, 2주차 채점)
    (3, [1], 2),
    (4, [1, 2], 3),
    (3, [1, 2], None),    # 이미 한 회차는 다시 돌리지 않음 (같은 이벤트가 두 번 와도 안전)
])
def test_next_round(landed, done, expect):
    assert R.next_round(landed, done) == expect


@pytest.mark.parametrize("landed,done", [
    (4, [1]),             # 2회차를 건너뛰고 3회차로 가면 안 됨
    (5, [1, 2, 3]),       # 4주차 뒤엔 채점할 주가 없다
])
def test_next_round_rejects_out_of_order(landed, done):
    with pytest.raises(ValueError):
        R.next_round(landed, done)


# ---------- 모델 파일 확인 (열기 전에 sha256 대조) ----------
def test_check_sha256_accepts_matching_file(tmp_path):
    import hashlib
    p = tmp_path / "model.pkl"
    p.write_bytes(b"model-bytes")
    assert R.check_sha256(p, hashlib.sha256(b"model-bytes").hexdigest()) is None


def test_check_sha256_rejects_changed_file(tmp_path):
    p = tmp_path / "model.pkl"
    p.write_bytes(b"swapped")
    with pytest.raises(ValueError, match="sha256"):
        R.check_sha256(p, "0" * 64)


def test_check_sha256_rejects_missing_expected(tmp_path):
    p = tmp_path / "model.pkl"
    p.write_bytes(b"x")
    with pytest.raises(ValueError):
        R.check_sha256(p, None)          # 기준 sha가 없으면 열지 않는다
