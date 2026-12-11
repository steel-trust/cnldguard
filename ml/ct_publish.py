"""Airflow에서 승인한 CT 재학습 모델을 서버에 등록할 정보(meta)로 바꾼다. 테스트: tests/test_ct_publish.py

입력: models/<store>/vNN/metrics.json (ml/ct_weekly.py 결과, 숫자 지표만)
출력: scripts/register_worker_model.sql 이 읽는 형식 (분야별 지표·게이트, sha256, 피처 세트, 경보선)
정답 라벨(행별 이상 여부)은 담지 않는다 → 서버에는 모델 파일과 지표 숫자만 간다

사용: python ct_publish.py <metrics.json> <meta.json 출력>   (태그를 표준출력으로)
"""
from __future__ import annotations

import json
import sys

DB_DOMAIN = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electric": "electrical"}
# 대시보드 모델 관리 화면이 보여 주는 지표 이름 (api METRIC_KEYS)과 맞춘다
CHECKS = (("recall", ">="), ("false_alarm_per_1000_normal", "<="), ("FN", "<="))


def tag_of(ct: dict) -> str:
    """vNN + sha256 앞 6자. 다시 학습하면 같은 vNN이어도 파일이 달라 태그가 겹치지 않는다"""
    return f"{ct['version']}_{ct['sha256'][:6]}"


def _metric(m: dict, test: str) -> dict:
    """CT 지표(한 분야)를 서버 등록 형식(range·threshold·TP·FN·FP·recall·오경보/1000)으로 바꾼다"""
    return {"range": f"DS5 {test} (CT 채점, 학습에 없는 주)", "threshold": m["thr"], "TP": m["TP"], "FN": m["FN"],
            "FP": m["FP"], "recall": m["recall"], "false_alarm_per_1000_normal": m["FA_per_1000"]}


def build_meta(ct: dict) -> dict:
    """CT metrics.json → 서버 등록용 정보(분야별 지표·게이트). 게이트 탈락 모델은 거부한다"""
    if not ct.get("gate_pass"):
        raise ValueError(f"{ct.get('version')}는 게이트 탈락이라 서버에 올리지 않습니다")
    metrics, gate = {}, {}
    for key, dom in DB_DOMAIN.items():
        c, a = _metric(ct["candidate"][key], ct["test"]), _metric(ct["active"][key], ct["test"])
        checks = []
        for name, op in CHECKS:
            ok = c[name] >= a[name] if op == ">=" else c[name] <= a[name]
            checks.append({"metric": name, "op": op, "base": a[name], "candidate": c[name], "ok": bool(ok)})
        metrics[dom] = c
        gate[dom] = {"passed": all(x["ok"] for x in checks), "against": ct["active_before"], "checks": checks}
    return {
        "sha256": ct["sha256"],
        "feature_set": "fs_v2",                       # CT는 v10(fs_v2) 설정 그대로 재학습
        "thresholds": dict(ct.get("thresholds") or {k: ct["candidate"][k]["thr"] for k in DB_DOMAIN}),
        "train_data": [3, 4, 5],                      # 파일 3·4 + 5번 1~k주차
        "test_data": 5,                               # 5번 k+1주차 (학습에 없는 주)
        "metrics": metrics,
        "gate": gate,
        "source": "ct_airflow",
        "model_version_label": f"ColdGuard_ct_{ct['version']} (round {ct.get('round')})",
        "mlflow_run_id": ct.get("mlflow_run_id"),
    }


if __name__ == "__main__":
    src, out = sys.argv[1], sys.argv[2]
    ct = json.load(open(src, encoding="utf-8"))
    json.dump(build_meta(ct), open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(tag_of(ct))
