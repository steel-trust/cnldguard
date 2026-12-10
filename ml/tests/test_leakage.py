"""데이터 누수 검사: 정답 라벨 값이 피처·정상 기준에 전혀 영향을 주지 않는다

선정 모델(v10)은 정답이 함께 든 원본 CSV를 읽고, 피처를 만들기 전에 정답 컬럼을 지운다.
파일을 X/Y로 나누지 않으므로, "정답 값을 아무렇게나 바꿔도 결과가 똑같다"를 테스트로 증명한다.
  - 정답 컬럼이 없을 때 / 정답 A / 정답 B(다른 무작위 값) 세 경우의 피처가 완전히 같아야 한다
  - 학습 데이터의 정상 기준(Ridge·제품 보정)도 정답 값과 무관해야 한다
  - 판정기에 넘기는 피처 표에 정답 컬럼이 없어야 한다
정답 컬럼 이름은 평가 코드(evaluate.TARGETS)에서 가져온다 (CI 규칙: 다른 코드에 라벨 이름을 직접 쓰지 않음).
"""
import numpy as np
import pandas as pd
import pytest

import evaluate
import fs_v2
import fs_v2n
import fs_v2_builder as fb
from synth import coils

LABEL_COLS = [c for cols in evaluate.TARGETS.values() for c in cols]


def with_labels(raw, seed):
    """원본에 정답 컬럼을 무작위 값으로 붙인다 (실제 CSV처럼 True/False 문자열)"""
    rng = np.random.default_rng(seed)
    out = raw.copy()
    for c in LABEL_COLS:
        out[c] = np.where(rng.random(len(out)) < 0.3, "True", "False")
    return out


def three_versions(raw):
    return [raw, with_labels(raw, 1), with_labels(raw, 2)]


@pytest.fixture(scope="module")
def stats():
    return fb.fit_stats(fb.add_common(coils(300, data_id=3, seed=1)))


def test_label_names_come_from_evaluate():
    assert len(LABEL_COLS) == 16 and len(set(LABEL_COLS)) == 16


def test_fs_v2_features_ignore_label_values(stats):
    raw = coils(120, data_id=5, seed=2)
    outs = [fs_v2.process_batch(r, fs_v2.initial_state(), bundle={"stats": stats})["features"] for r in three_versions(raw)]
    for o in outs[1:]:
        pd.testing.assert_frame_equal(o, outs[0])
        assert not set(LABEL_COLS) & set(o.columns)
        assert not any("anomaly" in c.lower() for c in o.columns)


def test_fs_v2n_features_and_state_ignore_label_values(stats, monkeypatch):
    monkeypatch.setattr(fs_v2n, "WARMUP", 40)
    a = coils(30, data_id=5, seed=7)
    b = coils(80, data_id=5, seed=8, products=[(1.2, 0.5, 950.0, 300.0, 450.0)])
    raw = pd.concat([a, b], ignore_index=True)
    raw["row_num"] = np.arange(len(raw))
    raw["coil_id"] = 5_000_000 + raw["row_num"]
    runs = []
    for r in three_versions(raw):
        res = fs_v2n.process_batch(r, fs_v2n.initial_state(), bundle={"stats": stats})
        runs.append(res)
    for res in runs[1:]:
        pd.testing.assert_frame_equal(res["features"], runs[0]["features"])
        assert res["stats"]["registered"] == runs[0]["stats"]["registered"]   # 새 제품 등록 통계도 정답과 무관
        assert not set(LABEL_COLS) & set(res["features"].columns)


def test_baseline_fit_ignores_label_values():
    """학습 파일에 정답이 붙어 있어도 정상 기준(Ridge·제품/강종 보정)은 똑같이 만들어져야 한다"""
    train = coils(300, data_id=3, seed=1)
    fitted = [fb.fit_stats(fb.add_common(t)) for t in three_versions(train)]
    test = coils(100, data_id=5, seed=3)
    feats = [fb.build_model_features(test, S)[2][fb.FEATURES] for S in fitted]
    for f in feats[1:]:
        pd.testing.assert_frame_equal(f, feats[0])
