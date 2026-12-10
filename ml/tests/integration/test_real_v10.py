"""통합 테스트: 실제 v10 모델 + 파일 5로, 판정기 방식(100코일 묶음)과 한 번에 계산한 결과가 같은지

맥 airflow 컨테이너 안에서만 돈다 (모델 파일·학습 CSV가 git 밖에 있으므로). CI에서는 자동으로 건너뜀.
  docker compose --profile airflow run --rm -T airflow bash -c \
    "pip install -q pytest && cd /opt/coldguard/ml && python -m pytest -q -p no:cacheprovider -m integration tests"
정답 라벨은 쓰지 않는다 (확률만 비교). 라벨 열은 읽은 직후 이름 앞부분(Anomaly_)으로 버린다.
"""
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import pytest

import fs_v2
import fs_v2_builder as fb

pytestmark = pytest.mark.integration
V10 = Path("/srv/coldguard/models/v10/model.pkl")
CSV5 = Path("/srv/coldguard/train/tcm5_dataset_5.csv")
N = 3000          # 앞 3,000코일 (전체 20,005는 느림)

if not (V10.exists() and CSV5.exists()):
    pytest.skip("모델 파일·학습 CSV가 없는 환경 (맥 airflow 컨테이너에서만 실행)", allow_module_level=True)


@pytest.fixture(scope="module")
def bundle():
    return joblib.load(V10)


@pytest.fixture(scope="module")
def raw():
    df = pd.read_csv(CSV5, nrows=N)
    df = df[[c for c in df.columns if not c.startswith("Anomaly_")]]
    df.insert(0, "data_id", 5)
    df.insert(1, "row_num", np.arange(len(df)))
    df.insert(2, "coil_id", 5_000_000 + df["row_num"])
    return df


def test_v10_thresholds_are_fixed_half(bundle):
    assert {round(float(v), 6) for v in bundle["thresholds"].values()} == {0.5}


def test_v10_batched_probs_equal_one_shot(bundle, raw):
    thr = bundle["thresholds"]
    _, _, master = fb.build_model_features(raw, bundle["stats"])
    master["input_ok"] = 1
    one = fs_v2.predict_ml(master, bundle["models"], thr)

    state, parts = fs_v2.initial_state(), []
    for i in range(0, len(raw), 100):
        r = fs_v2.process_batch(raw.iloc[i:i + 100], state, bundle=bundle)
        state = r["stats"]
        parts.append(fs_v2.predict_ml(r["features"], bundle["models"], thr))
    got = pd.concat(parts, ignore_index=True)
    for t in fb.TYPES:
        np.testing.assert_allclose(got[f"{t}_prob"], one[f"{t}_prob"], rtol=0, atol=1e-12)
        assert (got[f"{t}_pred"] == one[f"{t}_pred"]).all()

