"""CT 승인 모델 → 서버 등록 정보 변환 테스트 (TDD: ml/ct_publish.py보다 먼저 씀)

Airflow에서 승인한 재학습 모델(models/<store>/vNN)을 서버에 올릴 때, 서버 DB 등록 스크립트
(scripts/register_worker_model.sql)가 읽는 형식(meta)으로 바꾼다. 정답 라벨은 들어가지 않는다 (지표 숫자만)
"""
import pytest

import ct_publish as P

CT = {
    "version": "v13", "round": 3, "test": "file5 week 4", "active_before": "v10",
    "thresholds": {"reduction": 0.5, "workroll": 0.5, "bearing": 0.5, "electric": 0.5},
    "candidate": {
        "reduction": {"thr": 0.5, "TP": 53, "FN": 1, "FP": 0, "recall": 0.9815, "FA_per_1000": 0.0},
        "workroll": {"thr": 0.5, "TP": 70, "FN": 0, "FP": 0, "recall": 1.0, "FA_per_1000": 0.0},
        "bearing": {"thr": 0.5, "TP": 62, "FN": 0, "FP": 1, "recall": 1.0, "FA_per_1000": 0.202},
        "electric": {"thr": 0.5, "TP": 60, "FN": 0, "FP": 0, "recall": 1.0, "FA_per_1000": 0.0},
        "total": {"FN": 1, "FP": 1, "normal_alarm_per_1000": 0.21},
    },
    "active": {
        "reduction": {"thr": 0.5, "TP": 53, "FN": 1, "FP": 0, "recall": 0.9815, "FA_per_1000": 0.0},
        "workroll": {"thr": 0.5, "TP": 70, "FN": 0, "FP": 5, "recall": 1.0, "FA_per_1000": 1.014},
        "bearing": {"thr": 0.5, "TP": 62, "FN": 0, "FP": 4, "recall": 1.0, "FA_per_1000": 0.81},
        "electric": {"thr": 0.5, "TP": 60, "FN": 0, "FP": 0, "recall": 1.0, "FA_per_1000": 0.0},
        "total": {"FN": 1, "FP": 9, "normal_alarm_per_1000": 1.471},
    },
    "gate_pass": True, "gate_reasons": [],
    "sha256": "2f973bd25bb0f03c2c5d9ef5aa474f06a6df0cd140afc865701d43eb71cc66b3",
    "mlflow_run_id": "abc123",
}


def test_tag_is_version_plus_short_sha():
    """같은 vNN이라도 다시 학습하면 파일이 다르다 → 태그에 sha 앞 6자 (서버 규칙 이름 30자 안)"""
    assert P.tag_of(CT) == "v13_2f973b"
    assert len("electrical-lr-" + P.tag_of(CT)) <= 30


def test_meta_has_register_fields():
    m = P.build_meta(CT)
    assert m["sha256"] == CT["sha256"] and m["feature_set"] == "fs_v2"
    assert m["thresholds"] == {"reduction": 0.5, "workroll": 0.5, "bearing": 0.5, "electric": 0.5}
    assert m["train_data"] == [3, 4, 5] and m["test_data"] == 5
    assert m["mlflow_run_id"] == "abc123"


def test_domains_renamed_for_db():
    """학습 코드는 electric, DB 분야 이름은 electrical"""
    m = P.build_meta(CT)
    assert set(m["metrics"]) == set(m["gate"]) == {"reduction", "workroll", "bearing", "electrical"}
    assert m["metrics"]["electrical"]["TP"] == 60


def test_metrics_use_dashboard_keys():
    w = P.build_meta(CT)["metrics"]["bearing"]
    assert w["recall"] == 1.0 and w["FP"] == 1 and w["FN"] == 0 and w["TP"] == 62
    assert w["false_alarm_per_1000_normal"] == 0.202
    assert "file5 week 4" in w["range"]


def test_gate_passed_and_checks_against_active():
    g = P.build_meta(CT)["gate"]["workroll"]
    assert g["passed"] is True and g["against"] == "v10"
    fa = next(c for c in g["checks"] if c["metric"] == "false_alarm_per_1000_normal")
    assert fa["base"] == 1.014 and fa["candidate"] == 0.0 and fa["ok"] is True


def test_refuses_gate_failed_model():
    with pytest.raises(ValueError):
        P.build_meta({**CT, "gate_pass": False})


def test_no_label_values_in_meta():
    """정답 라벨 값(행별 이상 여부)은 없다: 숫자 지표만"""
    import json
    m = P.build_meta(CT)
    assert "anomaly" not in json.dumps(m).lower()

    def lists(x):
        if isinstance(x, dict):
            for v in x.values():
                yield from lists(v)
        elif isinstance(x, list):
            yield x
            for v in x:
                yield from lists(v)
    assert all(len(v) <= 5 for v in lists(m))          # 코일별 목록이 없다
