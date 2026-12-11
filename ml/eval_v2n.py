"""fs_v2n 파일 5 채점 (1회). 같은 v10 모델로 피처만 fs_v2(지금) vs fs_v2n(새 제품 자동 등록) 비교.

규칙(돌리기 전 고정): 판정기와 같은 100코일 묶음, 경보선 0.5, 파일 5 전체(학습 중 코일 포함) 채점.
  게이트(ct_rules.gate): 4개 분야 모두 재현율 >=, 오경보/1000 <=, 놓침 <= 이면 fs_v2n 채택 (v10n)
  보류는 놓친 것으로 센다. 파일 5 결과를 보고 WARMUP·규칙을 바꾸지 않는다.
실행 (맥): docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/eval_v2n.py
결과: models/v10n/metrics.json
"""
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

import ct_rules
import evaluate as ev
import fs_v2
import fs_v2n

V10 = Path("/srv/coldguard/models/v10/model.pkl")
CSV5 = Path("/srv/coldguard/train/tcm5_dataset_5.csv")
OUT = Path("/srv/coldguard/models/v10n")


def run(fs, raw, bundle, batch=100):
    """판정기와 같은 100코일 묶음으로 피처 세트 fs를 돌려 예측과 피처를 모은다"""
    thr = bundle["thresholds"]
    S, preds, feats = fs.initial_state(), [], []
    for i in range(0, len(raw), batch):
        r = fs.process_batch(raw.iloc[i:i + batch], S, bundle=bundle)
        S = r["stats"]
        preds.append(fs.predict_ml(r["features"], bundle["models"], thr))
        feats.append(r["features"])
    return pd.concat(preds, ignore_index=True), pd.concat(feats, ignore_index=True), S


def score(pred, y, mask=None):
    """분야별 TP·FN·FP·재현율·오경보/1000 (mask로 구간 제한 가능, 보류는 놓친 것으로 셈)"""
    m = np.ones(len(y), bool) if mask is None else mask
    out, any_alarm = {}, np.zeros(len(y), bool)
    normal = (y.sum(axis=1) == 0).to_numpy()
    for t in fs_v2.TYPES:
        p, tt = pred[f"{t}_pred"].to_numpy(), y[t].to_numpy()
        alarm = p == 1
        any_alarm |= alarm
        tp, fn, fp = int((alarm & (tt == 1) & m).sum()), int((~alarm & (tt == 1) & m).sum()), int((alarm & (tt == 0) & m).sum())
        out[t] = {"TP": tp, "FN": fn, "FP": fp, "recall": round(tp / max(tp + fn, 1), 4),
                  "FA_per_1000": round(fp / max(((tt == 0) & m).sum(), 1) * 1000, 3)}
    out["total"] = {"FN": sum(out[t]["FN"] for t in fs_v2.TYPES), "FP": sum(out[t]["FP"] for t in fs_v2.TYPES),
                    "normal_alarm_per_1000": round((any_alarm & normal & m).sum() / max((normal & m).sum(), 1) * 1000, 3)}
    return out


def main():
    """같은 v10 모델로 fs_v2와 fs_v2n을 파일 5에 한 번 채점해 게이트로 비교한다"""
    meta = json.load(open(V10.parent / "metrics.json"))
    ct_rules.check_sha256(V10, meta["sha256"])
    bundle = joblib.load(V10)
    df = pd.read_csv(CSV5)
    y = ev.labels(df)
    raw = df[[c for c in df.columns if not c.startswith("Anomaly_")]].copy()
    raw.insert(0, "data_id", 5)
    raw.insert(1, "row_num", np.arange(len(raw)))
    p_old, _, _ = run(fs_v2, raw, bundle)
    p_new, f_new, S_new = run(fs_v2n, raw, bundle)
    learn = f_new["learning"].to_numpy() == 1
    res = {"fs_v2 (v10)": score(p_old, y), "fs_v2n (v10n)": score(p_new, y),
           "after_warmup_only": {"fs_v2": score(p_old, y, ~learn), "fs_v2n": score(p_new, y, ~learn)}}
    ok, why = ct_rules.gate(res["fs_v2n (v10n)"], res["fs_v2 (v10)"], fs_v2.TYPES)
    for name in ["fs_v2 (v10)", "fs_v2n (v10n)"]:
        r = res[name]
        print(f"■ {name}: 놓침 {r['total']['FN']} 오경보 {r['total']['FP']} 정상1000당 {r['total']['normal_alarm_per_1000']}  "
              + " ".join(f"{t}({r[t]['FN']}/{r[t]['FP']})" for t in fs_v2.TYPES))
    a = res["after_warmup_only"]
    print(f"  (학습 구간 뺀 코일 {int((~learn).sum())}) fs_v2 {a['fs_v2']['total']} | fs_v2n {a['fs_v2n']['total']}")
    print(f"  학습 중 코일 {int(learn.sum())}, 등록 제품 {len(S_new['registered'])}종")
    print(f"■ 게이트 {'통과 → v10n 채택' if ok else '탈락 ' + str(why)}")
    OUT.mkdir(parents=True, exist_ok=True)
    json.dump({"model": str(V10), "model_sha256": meta["sha256"], "feature_set": "fs_v2n", "warmup": fs_v2n.WARMUP,
               "results_file5": res, "gate_vs_v10": {"pass": ok, "reasons": why},
               "registered_products": list(S_new["registered"])}, open(OUT / "metrics.json", "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
