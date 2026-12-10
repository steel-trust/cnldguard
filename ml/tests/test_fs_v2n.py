"""fs_v2n (fs_v2 + 새 제품 자동 등록) 단위 테스트. TDD: 이 테스트를 먼저 쓰고 ml/fs_v2n.py를 만든다.

규칙 (최적화 실험 3 'lite'와 같아야 함, 12/10 제품 교차검증으로 채택)
  - 처음 보는 제품은 처음 WARMUP코일 동안 '학습 중'(learning=1). 판정은 그대로 한다
  - WARMUP코일이 쌓이면 그 코일들의 잔차 평균·표준편차를 제품 보정에 등록 (Ridge·모델은 그대로, 라벨 안 씀)
  - 등록 다음 코일부터 새 보정으로 피처를 만든다. 묶음 크기와 상관없이 결과가 같아야 한다
"""
import json

import numpy as np
import pandas as pd
import pytest

import fs_v2n
import fs_v2_builder as fb
from synth import PRODUCTS, coils

W = 40
NEW = (1.2, 0.5, 950.0, 300.0, 450.0)


@pytest.fixture(scope="module")
def stats():
    return fb.fit_stats(fb.add_common(coils(300, data_id=3, seed=1)))


@pytest.fixture(autouse=True)
def small_warmup(monkeypatch):
    monkeypatch.setattr(fs_v2n, "WARMUP", W)


def stream():
    """아는 제품과 새 제품이 섞인 파일 5 흉내 (새 제품 100코일)"""
    a = coils(60, data_id=5, seed=7)
    b = coils(100, data_id=5, seed=8, products=[NEW])
    df = pd.concat([a.iloc[:30], b, a.iloc[30:]], ignore_index=True)
    df["row_num"] = np.arange(len(df))
    df["coil_id"] = 5_000_000 + df["row_num"]
    return df


def expected(raw, S):
    """실험 3과 같은 방식으로 기대값 계산: 새 제품 처음 W코일로 등록한 S를 만들고 W코일 이후에 적용"""
    data = fb.add_common(raw)
    new = ~data["product"].isin(S["products"])
    first = new & (data.groupby("product").cumcount() < W)
    S2 = dict(S)
    for name, y, wf in [("wr", "force", False), ("br", "torque", True)]:
        for s in fb.ST:
            st = dict(S[f"{name}_{s}"])
            d = data[first]
            e = np.log(d[f"{y}_{s}"]) - st["model"].predict(fb.X_of(d, s, wf))
            g = fb.group_stats((e - st["e_mean"]) / st["e_std"], d["product"])
            st["prod"] = pd.concat([st["prod"].drop(index=g.index, errors="ignore"), g])
            S2[f"{name}_{s}"] = st
    _, _, m_before = fb.build_model_features(raw, S)
    _, _, m_after = fb.build_model_features(raw, S2)
    after = new & ~first
    out = m_before.copy()
    out.loc[after.to_numpy(), :] = m_after.loc[after.to_numpy(), :]
    return out, first.to_numpy(), after.to_numpy()


def run(raw, S, size):
    state, parts, events = fs_v2n.initial_state(), [], []
    for i in range(0, len(raw), size):
        r = fs_v2n.process_batch(raw.iloc[i:i + size], state, bundle={"stats": S})
        state = r["stats"]
        parts.append(r["features"])
        events += r["events"]
    return pd.concat(parts, ignore_index=True), state, events


@pytest.mark.parametrize("size", [1, 13, 100, 500])
def test_features_match_experiment_rule_any_batch_size(stats, size):
    raw = stream()
    exp, _, _ = expected(raw, stats)
    got, _, _ = run(raw, stats, size)
    cols = [c for c in fb.FEATURES if not c.endswith("_prev")]
    np.testing.assert_allclose(got[cols].to_numpy(float), exp[cols].to_numpy(float), rtol=1e-9, atol=1e-9)


def test_learning_flag_only_during_warmup(stats):
    raw = stream()
    _, first, after = expected(raw, stats)
    got, _, _ = run(raw, stats, 100)
    assert (got["learning"].to_numpy() == first.astype(int)).all()
    assert got.loc[after, "learning"].eq(0).all()


def test_registration_event_once_and_state_json(stats):
    raw = stream()
    _, state, events = run(raw, stats, 7)
    reg = [e for e in events if e["type"] == "product_registered"]
    assert len(reg) == 1 and reg[0]["coils"] == W
    json.dumps(state)
    assert len(state["registered"]) == 1


def test_known_products_never_learning(stats):
    raw = coils(50, data_id=5, seed=9, products=PRODUCTS)
    got, state, events = run(raw, stats, 20)
    assert got["learning"].eq(0).all() and events == [] and state["registered"] == {}


def test_prev_columns_same_for_any_batch_size(stats):
    raw = stream()
    one, _, _ = run(raw, stats, len(raw))
    prev = [c for c in fb.FEATURES if c.endswith("_prev")]
    for size in [1, 13, 100]:
        got, _, _ = run(raw, stats, size)
        np.testing.assert_allclose(got[prev].to_numpy(float), one[prev].to_numpy(float), rtol=1e-9, atol=1e-12)


def test_state_json_roundtrip_gives_same_features(stats):
    raw = stream()
    one, _, _ = run(raw, stats, len(raw))
    state, parts = fs_v2n.initial_state(), []
    for i in range(0, len(raw), 13):
        r = fs_v2n.process_batch(raw.iloc[i:i + 13], state, bundle={"stats": stats})
        state = json.loads(json.dumps(r["stats"]))
        parts.append(r["features"])
    got = pd.concat(parts, ignore_index=True)
    np.testing.assert_allclose(got[fb.FEATURES].to_numpy(float), one[fb.FEATURES].to_numpy(float), rtol=1e-9, atol=1e-12)


@pytest.mark.parametrize("col", ["force_2", "torque_3", "reduction_1"])
def test_bad_sensor_in_warmup_is_held_and_not_learned(stats, col):
    """학습 중 코일에 빈 값이 있으면: 그 코일만 보류, 정상 기준 등록에는 쓰지 않음 (NaN이 기준을 오염시키면 안 됨)"""
    raw = stream()
    raw.loc[35, col] = np.nan                                   # 새 제품 6번째 코일
    got, state, events = run(raw, stats, 13)
    assert got.at[35, "input_ok"] == 0 and got.at[35, "learning"] == 1
    assert got.drop(index=35)["input_ok"].eq(1).all()
    (reg,) = state["registered"].values()
    assert all(np.isfinite(v[:2]).all() for v in reg.values())
    assert all(v[2] == W for v in reg.values())                 # 빈 코일은 세지 않고 정상 코일 W개로 등록
    assert events[0]["coils"] == W
