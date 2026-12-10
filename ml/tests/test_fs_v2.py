"""판정기 피처 어댑터(fs_v2) 단위 테스트

핵심: 판정기는 100코일씩 끊어서 피처를 만든다. 끊어서 만든 결과가 한 번에 만든 결과(모델팀 원본 방식)와
같아야 한다. 특히 '직전 코일 값(*_prev)'이 묶음 경계에서 끊기면 안 된다.
가짜 데이터로 정상 기준(Ridge)을 직접 학습해서 쓰므로 모델 파일·라벨 CSV가 필요 없다.
"""
import numpy as np
import pandas as pd
import pytest

import fs_v2
import fs_v2_builder as fb
from synth import coils


@pytest.fixture(scope="module")
def stats():
    train = fb.add_common(coils(300, data_id=3, seed=1))
    return fb.fit_stats(train)


def run_in_batches(raw, S, size):
    state, out = fs_v2.initial_state(), []
    for i in range(0, len(raw), size):
        r = fs_v2.process_batch(raw.iloc[i:i + size], state, bundle={"stats": S})
        state = r["stats"]
        out.append(r["features"])
    return pd.concat(out, ignore_index=True), state


@pytest.mark.parametrize("size", [1, 37, 100, 1000])
def test_batched_features_equal_one_shot(stats, size):
    raw = coils(250, data_id=5, seed=2)
    _, _, master = fb.build_model_features(raw, stats)
    got, _ = run_in_batches(raw, stats, size)
    assert list(got["row_num"]) == list(master["row_num"])
    np.testing.assert_allclose(got[fb.FEATURES].to_numpy(float), master[fb.FEATURES].to_numpy(float), rtol=1e-9, atol=1e-9)


def test_prev_carries_over_batch_boundary(stats):
    raw = coils(20, data_id=5, seed=3)
    a = fs_v2.process_batch(raw.iloc[:10], fs_v2.initial_state(), bundle={"stats": stats})
    b = fs_v2.process_batch(raw.iloc[10:], a["stats"], bundle={"stats": stats})
    for c in ["wr_max", "br_max", "el_max"]:
        assert b["features"].loc[0, f"{c}_prev"] == pytest.approx(a["features"].loc[9, c])


def test_prev_not_carried_when_rows_skip(stats):
    """재생이 건너뛰면(행 번호가 이어지지 않으면) 앞 묶음 값을 쓰지 않고 자기 값으로 채운다"""
    raw = coils(30, data_id=5, seed=4)
    a = fs_v2.process_batch(raw.iloc[:10], fs_v2.initial_state(), bundle={"stats": stats})
    b = fs_v2.process_batch(raw.iloc[20:], a["stats"], bundle={"stats": stats})
    for c in ["wr_max", "br_max", "el_max"]:
        assert b["features"].loc[0, f"{c}_prev"] == pytest.approx(b["features"].loc[0, c])


def test_state_is_json_safe(stats):
    import json
    r = fs_v2.process_batch(coils(5, data_id=5), fs_v2.initial_state(), bundle={"stats": stats})
    json.dumps(r["stats"])          # DB(JSON)에 저장되므로 sklearn 객체가 섞이면 안 된다
    assert r["stats"]["last"]["5"]["row_num"] == 4


@pytest.mark.parametrize("bad", ["no_bundle", "empty", "dup"])
def test_rejects_bad_input(stats, bad):
    raw = coils(5, data_id=5)
    with pytest.raises(ValueError):
        if bad == "no_bundle":
            fs_v2.process_batch(raw, fs_v2.initial_state(), bundle=None)
        elif bad == "empty":
            fs_v2.process_batch(raw.iloc[:0], fs_v2.initial_state(), bundle={"stats": stats})
        else:
            fs_v2.process_batch(pd.concat([raw, raw.iloc[:1]]), fs_v2.initial_state(), bundle={"stats": stats})


def test_unknown_product_is_flagged(stats):
    new = coils(5, data_id=5, products=[(1.0, 0.4, 900.0, 300.0, 450.0)])
    f = fs_v2.process_batch(new, fs_v2.initial_state(), bundle={"stats": stats})["features"]
    assert (f["known_product"] == 0).all()


def test_broken_sensor_row_becomes_input_not_ok(stats):
    raw = coils(5, data_id=5)
    raw.loc[2, "torque_3"] = np.nan
    f = fs_v2.process_batch(raw, fs_v2.initial_state(), bundle={"stats": stats})["features"]
    assert f["input_ok"].tolist() == [1, 1, 0, 1, 1]


# ---------- predict_ml ----------
class Fake:
    """sklearn 분류기 흉내: 첫 피처 값을 확률로 돌려준다"""
    def __init__(self, cols, multi=False):
        self.feature_names_in_ = np.array(cols)
        self.multi = multi
        self.classes_ = [np.array([0, 1])] * len(fb.TARGETS) if multi else np.array([0, 1])

    def predict_proba(self, X):
        p = X.iloc[:, 0].to_numpy(float)
        pp = np.column_stack([1 - p, p])
        return [pp if i == 0 else 1 - pp for i in range(len(fb.TARGETS))] if self.multi else pp


def frame(vals, ok=None):
    f = pd.DataFrame({"data_id": 5, "row_num": range(len(vals)), "coil_id": range(len(vals)), "x": vals})
    f["input_ok"] = ok if ok is not None else 1
    return f


def test_predict_uses_threshold_inclusive_and_hold():
    f = frame([0.49, 0.5, 0.9], ok=[1, 1, 0])
    models = {t: Fake(["x"]) for t in fb.TYPES}
    out = fs_v2.predict_ml(f, models, {t: 0.5 for t in fb.TYPES})
    assert out["workroll_pred"].tolist() == [0, 1, -1]     # 0.5 이상이면 경보, 입력 불량은 보류(-1)
    assert np.isnan(out.loc[2, "workroll_prob"])


def test_predict_multi_output_takes_reduction_output():
    f = frame([0.2, 0.8])
    models = {t: Fake(["x"], multi=(t == "reduction")) for t in fb.TYPES}
    out = fs_v2.predict_ml(f, models, {t: 0.5 for t in fb.TYPES})
    assert out["reduction_prob"].tolist() == pytest.approx([0.2, 0.8])   # y_reduction(첫 출력)을 써야 함


# ---------- 센서값 하나가 비거나 무한대여도 그 코일만 보류 (12/10 테스트 리뷰에서 발견: 묶음 전체가 죽었음) ----------
RAW_COLS = [c for c in coils(1).columns if c not in ("data_id", "row_num", "coil_id")]
UNUSED = {f"gap_{s}" for s in fb.ST}          # 피처에 안 쓰는 열: 비어도 판정에 영향 없음
NOPREV = [c for c in fb.FEATURES if not c.endswith("_prev")]


@pytest.mark.parametrize("bad", [np.nan, np.inf])
@pytest.mark.parametrize("col", RAW_COLS)
def test_one_bad_sensor_value_holds_only_that_coil(stats, col, bad):
    raw = coils(10, data_id=5, seed=2)
    good = fs_v2.process_batch(raw, fs_v2.initial_state(), bundle={"stats": stats})["features"]
    raw.loc[3, col] = bad
    f = fs_v2.process_batch(raw, fs_v2.initial_state(), bundle={"stats": stats})["features"]   # 예외 없이
    others = f.index != 3
    assert f.loc[others, "input_ok"].eq(1).all()
    np.testing.assert_allclose(f.loc[others, NOPREV].to_numpy(float), good.loc[others, NOPREV].to_numpy(float), rtol=1e-9, atol=1e-12)
    assert f.at[3, "input_ok"] == (1 if col in UNUSED else 0)


def test_bad_coil_is_held_by_predict(stats):
    raw = coils(5, data_id=5)
    raw.loc[1, "force_2"] = np.nan
    f = fs_v2.process_batch(raw, fs_v2.initial_state(), bundle={"stats": stats})["features"]
    f["x"] = 0.9
    out = fs_v2.predict_ml(f, {t: Fake(["x"]) for t in fb.TYPES}, {t: 0.5 for t in fb.TYPES})
    assert out["workroll_pred"].tolist() == [1, -1, 1, 1, 1]


# ---------- 판정기는 상태를 DB(JSON)에 저장했다 다시 읽는다: 그래도 결과가 같아야 ----------
def test_state_json_roundtrip_gives_same_features(stats):
    import json
    raw = coils(250, data_id=5, seed=2)
    one, _ = run_in_batches(raw, stats, len(raw))
    state, out = fs_v2.initial_state(), []
    for i in range(0, len(raw), 37):
        r = fs_v2.process_batch(raw.iloc[i:i + 37], state, bundle={"stats": stats})
        state = json.loads(json.dumps(r["stats"]))
        out.append(r["features"])
    got = pd.concat(out, ignore_index=True)
    np.testing.assert_allclose(got[fb.FEATURES].to_numpy(float), one[fb.FEATURES].to_numpy(float), rtol=1e-9, atol=1e-12)
