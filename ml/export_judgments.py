"""운영 모델의 파일 5 판정 결과를 demo/db_export 형식(CSV + rules.json + metrics.json)으로 내보낸다.

저장소만 받은 사람도 `docker compose up` 한 번으로 최종 모델(v13)의 경보를 재생해 볼 수 있게 하려는 것.
판정기(worker)와 같은 방식으로 계산한다:
  - 피처 세트 fs_v2 (pkl 안의 고정 정상 기준), 100코일 묶음, 경보선 0.5
  - 코일 단위 확률 → 스탠드 행: worker/app/judge_v3.py 의 to_judgment_rows 를 그대로 쓴다

정답 라벨은 파일에 쓰지 않는다. 성능 요약(metrics.json)을 계산할 때만 쓰고, 그 구간은
v13이 학습에 쓰지 않은 파일 5 4주차로 한정한다 (1~3주차는 학습 구간이라 in_training=True로 표시).

로컬 학습 PC의 airflow 컨테이너에서 실행 (모델·라벨 CSV가 로컬에만 있음):
  docker compose --profile airflow run --rm -T \
    -v "$PWD/worker/app:/opt/coldguard/worker_app:ro" -v "$PWD/demo/db_export:/out" \
    airflow python /opt/coldguard/ml/export_judgments.py \
      --model /srv/coldguard/models/ct_auto/v13/model.pkl \
      --sha256 8b8c4d2407a103c94df1672aaa8cd02a69c89a9d76362cfe8e1f3965e1d9e9f6 \
      --tag v13_8b8c4d --out /out
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import clean_v2 as cv  # noqa: E402
import ct_rules  # noqa: E402
import fs_v2  # noqa: E402
from evaluate import labels, run_batch, sha256  # noqa: E402

DOMAINS = ("reduction", "workroll", "bearing", "electrical")
KEY = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electrical": "electric"}
# 규칙 이름은 서버 판정기 등록(scripts/register_worker_model.sql)과 같게: <분야>-<모델>-<태그>
# 같은 이름의 실행이 이미 있는 DB(운영 서버)에서는 load_judgment.sql이 적재를 건너뛴다
PREFIX = {"reduction": "reduction-rf", "workroll": "workroll-rf",
          "bearing": "bearing-catboost", "electrical": "electrical-lr"}
MODEL_NAME = {"reduction": "Multi-output RF", "workroll": "Random Forest",
              "bearing": "CatBoost", "electrical": "Logistic Regression"}
BASE_COLS = ["data_id", "row_num", "stand", "score", "prob", "decision", "product_is_new", "in_training"]
WEEKS = 4
TEST_WEEK = 3            # 0부터 셈: 4주차 = v13이 학습에 쓰지 않은 구간


def _plain(v):
    """numpy 값을 JSON·CSV에 쓸 수 있는 파이썬 값으로"""
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.floating,)):
        return None if not np.isfinite(v) else float(v)
    if isinstance(v, (np.bool_,)):
        return bool(v)
    return v


def summarize(pred: pd.DataFrame, y: pd.DataFrame, mask: np.ndarray, thr: float, rule: str) -> dict:
    """코일 단위 예측과 정답으로 분야 성능 요약 (mask 구간만). 보류는 놓친 것으로 센다"""
    p, t = pred.to_numpy()[mask], y.to_numpy()[mask]
    tp = int(((p == 1) & (t == 1)).sum())
    fn = int(((p != 1) & (t == 1)).sum())
    fp = int(((p == 1) & (t == 0)).sum())
    tn = int(((p != 1) & (t == 0)).sum())
    normal = int((t == 0).sum())
    prec = tp / max(tp + fp, 1)
    rec = tp / max(tp + fn, 1)
    return {
        "rule_version": rule, "range": "DS5 4주차 (v13 학습에 쓰지 않은 구간)",
        "evaluated": int(mask.sum()), "hold": int((p < 0).sum()), "threshold": thr,
        "TP": tp, "TN": tn, "FP": fp, "FN": fn, "recall": rec, "precision": prec,
        "f1": 2 * prec * rec / max(prec + rec, 1e-12),
        "false_alarm_per_1000_normal": fp / max(normal, 1) * 1000,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--model", required=True)
    ap.add_argument("--sha256", required=True, help="모델 파일 sha256 (다르면 열지 않음)")
    ap.add_argument("--tag", required=True, help="규칙 버전 꼬리표, 예: v13_8b8c4d")
    ap.add_argument("--out", required=True)
    ap.add_argument("--threshold", type=float, default=0.5)
    ap.add_argument("--batch", type=int, default=100)
    ap.add_argument("--worker-app", default="/opt/coldguard/worker_app")
    a = ap.parse_args()

    sys.path.insert(0, a.worker_app)
    from judge_v3 import to_judgment_rows  # noqa: E402  판정기와 같은 스탠드 규칙

    model = Path(a.model)
    got = sha256(model)
    if got != a.sha256:
        sys.exit(f"sha256이 다릅니다. 열지 않습니다: {got}")
    bundle = joblib.load(model)
    thr = {k: a.threshold for k in fs_v2.TYPES}
    out = Path(a.out)

    r5 = cv.load(5)
    week = ct_rules.week_of(r5["row_num"].to_numpy(), WEEKS)
    y = labels(r5)                                             # 성능 요약에만 쓴다. 파일에는 쓰지 않는다
    raw = r5.drop(columns=[c for c in r5.columns if c.startswith("Anomaly_")])

    S, rows, preds = fs_v2.initial_state(), [], []
    for i in range(0, len(raw), a.batch):
        r = run_batch(fs_v2, raw.iloc[i:i + a.batch], S, bundle["models"], thr, bundle)
        S = r["stats"]
        ml = fs_v2.predict_ml(r["features"], bundle["models"], thr)
        preds.append(ml)
        rows += to_judgment_rows(r["features"], ml, thr)
    pred = pd.concat(preds, ignore_index=True)

    old_rules = {}
    if (out / "rules.json").exists():
        for x in json.loads((out / "rules.json").read_text()):
            old_rules[x["domain"]] = x.get("params", {})

    rules, metrics = [], {}
    test = week == TEST_WEEK
    for d in DOMAINS:
        rule = f"{PREFIX[d]}-{a.tag}"
        recs = []
        for row in (x for x in rows if x["domain"] == d):
            rn = int(row["coil_id"]) - 5_000_000
            rec = {"data_id": 5, "row_num": rn, "stand": row["stand"], "score": row["score"],
                   "prob": row["prob"], "decision": row["decision"],
                   "product_is_new": bool(row["product_is_new"]), "in_training": bool(week[rn] < TEST_WEEK)}
            for k, v in row["features"].items():
                rec[k] = _plain(v)
            recs.append(rec)
        df = pd.DataFrame(recs)
        bad = [c for c in df.columns if c.startswith(("Anomaly", "y_"))]
        if bad:
            sys.exit(f"정답 열이 섞였습니다: {bad}")
        df = df[BASE_COLS + sorted(c for c in df.columns if c not in BASE_COLS)]
        df["stand"] = df["stand"].astype("Int64")
        df.to_csv(out / f"judgment_{d}_{rule}_d5.csv", index=False)

        prev = old_rules.get(d, {})
        rules.append({
            "rule_version": rule, "domain": d, "method": "ml", "model_name": MODEL_NAME[d],
            "description": f"{MODEL_NAME[d]} 이상 확률 >= {a.threshold}이면 inspect "
                           f"(v13: 파일 3·4 + 파일 5 1~3주차로 재학습, 게이트 통과 후 사람 승인)",
            "params": {
                "threshold": a.threshold, "feature_set": "fs_v2", "features": list(fs_v2.FEATURES),
                "model_sha256": got, "train": "files 3,4 + file5 weeks 1..3",
                "threshold_from": "fixed 0.5", "batch": a.batch,
                **({"stand_rule": prev["stand_rule"]} if "stand_rule" in prev else {}),
                **({"new_product": prev["new_product"]} if "new_product" in prev else {}),
            },
        })
        metrics[d] = summarize(pred[f"{KEY[d]}_pred"], y[KEY[d]], test, a.threshold, rule)
        m = metrics[d]
        print(f"[{d}] {len(df)}행 · 4주차 TP {m['TP']} FN {m['FN']} FP {m['FP']} "
              f"재현율 {m['recall']:.4f} 오경보/1000 {m['false_alarm_per_1000_normal']:.3f}")

    (out / "rules.json").write_text(json.dumps(rules, ensure_ascii=False, indent=2))
    (out / "metrics.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=2))
    print(f"끝: {out} (모델 sha256 {got[:12]}…)")


if __name__ == "__main__":
    main()
