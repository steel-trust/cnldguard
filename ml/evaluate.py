"""모델 평가 + 게이트 (재학습 DAG와 데이터팀 수동 등록이 같은 기준을 쓰도록 한 곳에 둔다)

평가: 파일 5를 판정기와 같은 순서·묶음(기본 100)으로 process_batch → predict_ml
      보류(hold)는 놓친 것으로 센다 (현장에선 경보가 안 나가므로)
게이트: 분야마다 비교 기준(운영 모델 또는 지표가 있는 직전 운영 이력)보다 나빠지면 탈락
      재현율 >=, 정상 1,000코일당 오경보 <=, 놓친 수 <=

명령줄 (데이터팀 모델 등록 때 scripts/register_worker_model.sh가 부른다):
  python ml/evaluate.py --model models/v5/model.pkl --sha256 <hex> --stats models/v5/<기준값>.json \
      --eval 5=/srv/coldguard/train/tcm5_dataset_5.csv --base base.json --out models/v5/metrics.json
  --base: {"workroll": {"recall": …, "FN": …, "false_alarm_per_1000_normal": …}, …} (없는 분야는 탈락)
  MLFLOW_TRACKING_URI가 있으면 MLflow에도 남긴다
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import inspect  # noqa: E402
import fs_v3  # noqa: E402
import fs_v4  # noqa: E402  ver_04 (데이터팀 원본 그대로, v5 평가에 쓴 것)
import fs_v4c  # noqa: E402  fs_v4 + 작업롤 기준선은 롤 교체 직후 코일로만 (스틸트러스트 수정)
import fs_v4d  # noqa: E402  fs_v4c + 압하·베어링 기준선은 먼저 등록
import fs_v4b  # noqa: E402  ver_04 수정본 (12/8 "버전6", 압하 제품→강종 보정. FEATURE_VERSION 이름은 fs_v4와 같음)
import fs_v2  # noqa: E402  모델팀 v2 Ridge 고정 기준선 (v10 계열)
import fs_v2n  # noqa: E402  fs_v2 + 새 제품 자동 등록 (12/10 제품 교차검증으로 채택)

FEATURE_SETS = {"fs_v2": fs_v2, "fs_v2n": fs_v2n, "fs_v3": fs_v3, "fs_v4": fs_v4, "fs_v4b": fs_v4b, "fs_v4c": fs_v4c, "fs_v4d": fs_v4d}
# 기준값 JSON의 feature_version → 피처 세트. 같은 이름을 쓰는 세트가 둘 이상이면 None (자동 선택 금지, --feature-set 필수)
BY_VERSION: dict = {}
for _k, _m in FEATURE_SETS.items():
    BY_VERSION[_m.FEATURE_VERSION] = None if _m.FEATURE_VERSION in BY_VERSION else _k


def run_batch(fs, raw, S, models, thresholds, bundle=None):
    """process_batch 호출. ver_04부터는 기준선 후보를 ML로 고르므로 모델·경보선을 같이 넘긴다.
    fs_v2는 고정 기준선이 pkl 안에 있어서 묶음(bundle)도 넘긴다."""
    sig = inspect.signature(fs.process_batch).parameters
    kw = {}
    if "models" in sig:
        kw.update(models=models, thresholds=thresholds)
    if "bundle" in sig:
        kw["bundle"] = bundle
    return fs.process_batch(raw, S, **kw)
F = fs_v3                                      # 정답 컬럼 이름 등 공통 상수
TARGETS = {
    "reduction": ["Anomaly_Reduction"],
    "workroll": [f"Anomaly_WorkRoll_{s}" for s in F.ST],
    "bearing": [f"Anomaly_Bearing_{s}" for s in F.ST],
    "electric": [f"Anomaly_Electric_{s}" for s in F.ST],
}
DOMAIN_OF = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electric": "electrical"}
GATE_RULES = [("recall", ">="), ("false_alarm_per_1000_normal", "<="), ("FN", "<=")]   # DAG와 같은 기준


def labels(df: pd.DataFrame) -> pd.DataFrame:
    """원본 정답 열(Anomaly_*)을 분야별 0/1 정답 4열로 묶는다 (스탠드 중 하나라도 이상이면 1)"""
    anom = [c for c in df.columns if c.startswith("Anomaly_")]
    y = df[anom].apply(lambda c: c.astype(str).str.strip().str.lower().map(
        {"true": 1, "false": 0, "1": 1, "0": 0, "1.0": 1, "0.0": 0}))
    if y.isna().any().any():
        raise ValueError("이상 라벨 값 확인")
    return pd.DataFrame({k: y[cols].max(axis=1).astype(int) for k, cols in TARGETS.items()})


def read_csv(spec: str) -> tuple[int, pd.DataFrame]:
    """'번호=경로' 형식으로 CSV를 읽는다. 파일 6은 QA 전용이라 거부한다"""
    fid, path = spec.split("=", 1)
    fid = int(fid)
    if fid == 6:
        raise SystemExit("파일 6은 QA 전용이라 학습·평가에 쓰지 않습니다")
    t = pd.read_csv(Path(path).expanduser())
    t["data_id"] = fid
    t["row_num"] = np.arange(len(t))
    return fid, t


def sha256(p: Path) -> str:
    """파일 sha256 (1MB씩 읽음)"""
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def evaluate(eval_df: pd.DataFrame, stats: dict, models: dict, thresholds: dict, batch: int,
             feature_set: str = "fs_v3", bundle: dict | None = None) -> dict:
    """판정기와 같은 순서·묶음으로 피처 → 예측 → 분야별 TP·FN·FP·재현율·오경보/1000을 계산한다. 보류는 놓친 것으로 셈"""
    fs = FEATURE_SETS[feature_set]
    y = labels(eval_df)
    raw = eval_df.drop(columns=[c for c in eval_df.columns if c.startswith("Anomaly_")])
    S, preds = stats, []
    for i in range(0, len(raw), batch):
        r = run_batch(fs, raw.iloc[i:i + batch], S, models, thresholds, bundle)
        S = r["stats"]
        preds.append(fs.predict_ml(r["features"], models, thresholds))
    pred = pd.concat(preds, ignore_index=True)
    out = {}
    for key in TARGETS:
        p, t = pred[f"{key}_pred"].to_numpy(), y[key].to_numpy()
        hold = p < 0
        tp = int(((p == 1) & (t == 1)).sum())
        fn = int(((p != 1) & (t == 1)).sum())
        fp = int(((p == 1) & (t == 0)).sum())
        normal = int((t == 0).sum())
        out[DOMAIN_OF[key]] = {
            "range": f"DS{int(eval_df['data_id'].iloc[0])} 전체 (묶음 {batch})", "evaluated": int(len(t)),
            "hold": int(hold.sum()), "hold_anomaly": int((hold & (t == 1)).sum()),
            "threshold": float(thresholds[key]), "TP": tp, "FN": fn, "FP": fp,
            "recall": tp / max(tp + fn, 1),
            "false_alarm_per_1000_normal": fp / max(normal, 1) * 1000,
        }
    out["_baseline_version_end"] = S.get("baseline_version")
    return out


def gate_check(base: dict | None, cand: dict) -> dict:
    """게이트: 분야마다 비교 기준보다 재현율 >=, 오경보/1000 <=, 놓침 <= 이면 통과. 기준이 없으면 탈락"""
    base = base or {}
    checks = []
    for key, op in GATE_RULES:
        b, c = base.get(key), cand.get(key)
        ok = b is not None and c is not None and (c >= b if op == ">=" else c <= b)
        checks.append({"metric": key, "op": op, "base": b, "candidate": c, "ok": ok})
    return {"passed": all(x["ok"] for x in checks), "checks": checks}


def log_mlflow(name: str, params: dict, metrics: dict, files: list[Path]) -> str | None:
    """MLFLOW_TRACKING_URI가 있으면 평가 결과를 MLflow 실행으로 남기고 run_id를 돌려준다"""
    if not os.getenv("MLFLOW_TRACKING_URI"):
        return None
    import mlflow
    mlflow.set_experiment("coldguard-retrain")
    with mlflow.start_run(run_name=name) as run:
        mlflow.log_params(params)
        for d, m in metrics.items():
            if d.startswith("_"):
                continue
            for k in ("recall", "false_alarm_per_1000_normal", "FN", "FP", "hold"):
                mlflow.log_metric(f"{d}.{k}", float(m[k]))
        for f in files:
            mlflow.log_artifact(str(f))
        return run.info.run_id


def main() -> None:
    """명령줄: 외부(데이터팀) 모델을 sha256 확인 후 열어 파일 5로 평가하고 게이트 결과를 metrics.json으로 저장한다"""
    ap = argparse.ArgumentParser(description="외부(데이터팀) 모델 평가 + 게이트")
    ap.add_argument("--model", required=True)
    ap.add_argument("--sha256", required=True, help="등록할 sha256 (다르면 열지 않음)")
    ap.add_argument("--stats", required=True, help="기준값 JSON")
    ap.add_argument("--eval", required=True, help="5=CSV (라벨 포함, 맥 로컬에만)")
    ap.add_argument("--base", required=True, help="분야별 비교 기준 지표 JSON")
    ap.add_argument("--out", required=True)
    ap.add_argument("--feature-set", default=None, help="기본: pkl의 feature_set, 없으면 fs_v3")
    ap.add_argument("--batch", type=int, default=100)
    ap.add_argument("--name", default=None, help="MLflow 실행 이름 (기본: 모델 폴더 이름)")
    a = ap.parse_args()

    mp = Path(a.model)
    if sha256(mp) != a.sha256:
        raise SystemExit("모델 sha256 불일치. 열지 않습니다")
    bundle = joblib.load(mp)
    for k in ("models", "thresholds"):
        if k not in bundle:
            raise SystemExit(f"pkl에 '{k}'가 없습니다 (데이터팀 묶음 형식: models, thresholds, baseline_file, train_datasets)")
    train = sorted(int(x) for x in bundle.get("train_datasets", []))
    if not train or any(x not in (3, 4) for x in train):
        raise SystemExit(f"학습 데이터가 파일 3·4가 아닙니다: {train or '기록 없음'} (pkl의 train_datasets 확인)")
    stats = json.loads(Path(a.stats).read_text())
    if int(stats.get("last", {}).get("5", {}).get("row_num", -1)) >= 0:
        raise SystemExit("기준값 JSON이 이미 파일 5를 처리한 상태입니다 (평가 데이터 누수). 초기(b0) JSON을 쓰세요")
    fv = stats.get("feature_version")
    fset = a.feature_set or bundle.get("feature_set") or (BY_VERSION.get(fv, "fs_v3") if fv in BY_VERSION or fv is None else fv)
    if fset is None:
        raise SystemExit(f"피처 버전 {fv}를 쓰는 피처 세트가 여러 개입니다. --feature-set으로 정해 주세요")
    if fset not in FEATURE_SETS:
        raise SystemExit(f"모르는 피처 세트: {fset} (ml/에 새 피처 코드를 추가하고 FEATURE_SETS에 등록)")
    if stats.get("feature_version") not in (None, FEATURE_SETS[fset].FEATURE_VERSION):
        raise SystemExit(f"기준값 JSON 피처 버전({stats.get('feature_version')})이 {fset}와 다릅니다")
    feats = bundle.get("features")
    want = list(FEATURE_SETS[fset].FEATURES)
    # 피처 목록은 리스트 하나이거나, 분야별 dict(ver_04: {"reduction": [...], ...})일 수 있다
    lists = list(feats.values()) if isinstance(feats, dict) else [feats]
    if feats is not None and not getattr(FEATURE_SETS[fset], "PER_MODEL_FEATURES", False) \
            and any(list(x) != want for x in lists):
        raise SystemExit(f"pkl의 피처 목록이 {fset}와 다릅니다 (이름·순서). 피처를 바꿨다면 새 피처 세트로 등록해야 합니다")
    if set(bundle["models"]) != set(TARGETS):
        raise SystemExit(f"모델 키가 다릅니다: {sorted(bundle['models'])} (필요: {sorted(TARGETS)})")

    eval_id, eval_df = read_csv(a.eval)
    if eval_id != 5:
        raise SystemExit("평가는 파일 5만 씁니다")
    thresholds = {k: float(v) for k, v in bundle["thresholds"].items()}
    metrics = evaluate(eval_df, stats, bundle["models"], thresholds, a.batch, fset, bundle)
    base = json.loads(Path(a.base).read_text())
    gate = {d: gate_check(base.get(d), m) for d, m in metrics.items() if not d.startswith("_")}

    out = Path(a.out)
    meta = {"sha256": a.sha256, "feature_set": fset, "train_data": train, "test_data": eval_id,
            "thresholds": thresholds, "metrics": metrics, "gate": gate, "source": "external",
            "model_version_label": bundle.get("version")}
    name = a.name or mp.parent.name
    run_id = log_mlflow(name, {"feature_set": fset, "train_data": ",".join(map(str, train)), "test_data": eval_id,
                               "batch": a.batch, "source": "external", "sha256": a.sha256[:16],
                               **{f"thr_{k}": v for k, v in thresholds.items()}},
                        metrics, [mp])
    meta["mlflow_run_id"] = run_id
    out.write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    for d, g in gate.items():
        mark = "통과" if g["passed"] else "탈락"
        line = ", ".join(f"{c['metric']} {c['candidate']} {c['op']} {c['base']}" for c in g["checks"])
        print(f"[{d}] 게이트 {mark}: {line}")
    print(f"저장: {out}" + (f" · MLflow {run_id}" if run_id else ""))


if __name__ == "__main__":
    main()
