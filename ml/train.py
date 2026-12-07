"""재학습: 모델 4개를 같은 설정으로 다시 학습 → 파일 5로 평가 → 모델 폴더 저장 → MLflow 기록

사용 (라벨이 있는 CSV가 있는 곳에서만. 라벨은 서버·DB에 두지 않는다):
  python ml/train.py --train 3=~/Downloads/tcm5_dataset_3.csv --train 4=~/Downloads/tcm5_dataset_4.csv \
      --eval 5=~/Downloads/tcm5_dataset_5.csv --like models/v3/model.pkl --stats models/v3/ver_03_feature_baseline.json \
      --out models/v4
  MLFLOW_TRACKING_URI가 있으면 실행·지표·파일을 MLflow에 남긴다 (없으면 건너뜀)

원칙
  - 학습 설정(하이퍼파라미터·경보선)은 --like 모델에서 그대로 복제한다 (데이터팀 설정 재현)
  - 학습은 파일 3·4만. 파일 5는 평가 전용, 파일 6은 받지 않는다
  - 평가는 판정기와 같은 방식: 파일 5를 묶음(기본 100)씩 순서대로 process_batch → predict_ml
  - 결과 pkl은 열지 않고도 확인할 수 있게 sha256을 metrics.json에 함께 남긴다
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.base import clone

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fs_v3 as F  # noqa: E402

# 모델 키 → 정답 컬럼 (스탠드 분야는 5개 중 하나라도 이상이면 1)
TARGETS = {
    "reduction": ["Anomaly_Reduction"],
    "workroll": [f"Anomaly_WorkRoll_{s}" for s in F.ST],
    "bearing": [f"Anomaly_Bearing_{s}" for s in F.ST],
    "electric": [f"Anomaly_Electric_{s}" for s in F.ST],
}
DOMAIN_OF = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electric": "electrical"}


def _labels(df: pd.DataFrame) -> pd.DataFrame:
    anom = [c for c in df.columns if c.startswith("Anomaly_")]
    y = df[anom].apply(lambda c: c.astype(str).str.strip().str.lower().map(
        {"true": 1, "false": 0, "1": 1, "0": 0, "1.0": 1, "0.0": 0}))
    if y.isna().any().any():
        raise ValueError("이상 라벨 값 확인")
    return pd.DataFrame({k: y[cols].max(axis=1).astype(int) for k, cols in TARGETS.items()})


def _read(spec: str) -> tuple[int, pd.DataFrame]:
    fid, path = spec.split("=", 1)
    fid = int(fid)
    if fid == 6:
        raise SystemExit("파일 6은 QA 전용이라 학습·평가에 쓰지 않습니다")
    t = pd.read_csv(Path(path).expanduser())
    t["data_id"] = fid
    t["row_num"] = np.arange(len(t))
    return fid, t


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def train(train_df: pd.DataFrame, stats: dict, like: dict, only: list[str] | None) -> dict:
    y = _labels(train_df)
    raw = train_df.drop(columns=[c for c in train_df.columns if c.startswith("Anomaly_")])
    feat = F.build_features(raw, stats)                      # 학습 제품은 모두 기준선 있음 → 고정 기준선
    ok = feat["input_ok"].eq(1) & np.isfinite(feat[F.FEATURES]).all(axis=1)
    X = feat.loc[ok, F.FEATURES]
    models = {}
    for key, old in like["models"].items():
        if only and key not in only:
            models[key] = old                                    # 이번에 학습하지 않는 분야는 기존 모델 유지
            continue
        m = clone(old)
        m.fit(X, y.loc[ok.to_numpy(), key].to_numpy())
        models[key] = m
        print(f"학습 {key}: 코일 {len(X):,}개, 이상 {int(y.loc[ok.to_numpy(), key].sum()):,}개")
    return models


def evaluate(eval_df: pd.DataFrame, stats: dict, models: dict, thresholds: dict, batch: int) -> dict:
    """판정기와 같은 순서·묶음으로 평가. 보류(hold)는 놓친 것으로 센다 (현장에선 경보가 안 나감)."""
    y = _labels(eval_df)
    raw = eval_df.drop(columns=[c for c in eval_df.columns if c.startswith("Anomaly_")])
    S, preds = stats, []
    for i in range(0, len(raw), batch):
        r = F.process_batch(raw.iloc[i:i + batch], S)
        S = r["stats"]
        preds.append(F.predict_ml(r["features"], models, thresholds))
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


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--train", action="append", required=True, help="파일번호=CSV (3, 4)")
    ap.add_argument("--eval", required=True, help="파일번호=CSV (5)")
    ap.add_argument("--like", required=True, help="설정을 복제할 기존 모델 pkl (sha256 확인 후)")
    ap.add_argument("--like-sha256", help="--like 파일의 기대 sha256 (주면 다르면 멈춤)")
    ap.add_argument("--stats", required=True, help="기준값 JSON (학습 파일로 만든 것)")
    ap.add_argument("--out", required=True, help="결과 폴더, 예: models/v4")
    ap.add_argument("--only", nargs="*", help="이 분야만 다시 학습 (reduction workroll bearing electric)")
    ap.add_argument("--batch", type=int, default=100)
    ap.add_argument("--version", default=None, help="pkl에 적을 버전 이름 (기본: 폴더 이름)")
    a = ap.parse_args()

    like_path = Path(a.like).expanduser()
    if a.like_sha256 and sha256(like_path) != a.like_sha256:
        raise SystemExit("--like 모델 sha256 불일치. 열지 않습니다")
    like = joblib.load(like_path)
    stats = json.loads(Path(a.stats).expanduser().read_text())
    parts = [_read(s) for s in a.train]
    if any(fid not in (3, 4) for fid, _ in parts):
        raise SystemExit("학습은 파일 3·4만 씁니다")
    train_df = pd.concat([t for _, t in parts], ignore_index=True)
    eval_id, eval_df = _read(a.eval)
    if eval_id != 5:
        raise SystemExit("평가는 파일 5만 씁니다")

    models = train(train_df, stats, like, a.only)
    thresholds = dict(like["thresholds"])
    metrics = evaluate(eval_df, stats, models, thresholds, a.batch)

    out = Path(a.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    stats_name = Path(a.stats).name
    shutil.copyfile(Path(a.stats).expanduser(), out / stats_name)
    bundle = {"version": a.version or out.name, "models": models, "targets": like.get("targets"),
              "thresholds": thresholds, "train_datasets": sorted(fid for fid, _ in parts),
              "baseline_file": stats_name, "feature_set": "fs_v3", "trained_like": like.get("version")}
    joblib.dump(bundle, out / "model.pkl", compress=3)
    digest = sha256(out / "model.pkl")
    try:
        commit = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
    except OSError:
        commit = ""
    meta = {"sha256": digest, "feature_set": "fs_v3", "train_data": bundle["train_datasets"], "test_data": eval_id,
            "code_commit": commit or None, "trained_like": bundle["trained_like"], "metrics": metrics}
    (out / "metrics.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    print(json.dumps({k: v for k, v in metrics.items() if not k.startswith("_")}, ensure_ascii=False, indent=1))
    print(f"저장: {out}/model.pkl  sha256 {digest}")

    if os.getenv("MLFLOW_TRACKING_URI"):
        import mlflow
        mlflow.set_experiment("coldguard-retrain")
        with mlflow.start_run(run_name=bundle["version"]) as run:
            mlflow.log_params({"feature_set": "fs_v3", "train_data": "3,4", "test_data": eval_id, "batch": a.batch,
                               "trained_like": str(bundle["trained_like"]), "sha256": digest[:16],
                               **{f"thr_{k}": v for k, v in thresholds.items()}})
            for d, m in metrics.items():
                if d.startswith("_"):
                    continue
                for k in ("recall", "false_alarm_per_1000_normal", "FN", "FP", "hold"):
                    mlflow.log_metric(f"{d}.{k}", float(m[k]))
            mlflow.log_artifact(str(out / "metrics.json"))
            mlflow.log_artifact(str(out / "model.pkl"))
            meta["mlflow_run_id"] = run.info.run_id
            (out / "metrics.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))
            print(f"MLflow 실행: {run.info.run_id}")


if __name__ == "__main__":
    main()
