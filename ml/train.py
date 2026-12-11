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
from evaluate import BY_VERSION, FEATURE_SETS, evaluate, labels as _labels, read_csv as _read, sha256  # noqa: E402  평가는 한 곳(evaluate.py)


def train(train_df: pd.DataFrame, stats: dict, like: dict, only: list[str] | None, F) -> dict:
    """F = 피처 세트 모듈 (운영 모델과 같은 것: fs_v3, fs_v4 …)"""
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


def main() -> None:
    """명령줄: 학습 CSV로 4개 모델을 같은 설정으로 다시 학습 → 파일 5 평가 → 모델 폴더 저장 → MLflow 기록"""
    ap = argparse.ArgumentParser()
    ap.add_argument("--train", action="append", required=True, help="파일번호=CSV (3, 4)")
    ap.add_argument("--eval", required=True, help="파일번호=CSV (5)")
    ap.add_argument("--like", required=True, help="설정을 복제할 기존 모델 pkl (sha256 확인 후)")
    ap.add_argument("--like-sha256", help="--like 파일의 기대 sha256 (주면 다르면 멈춤)")
    ap.add_argument("--stats", required=True, help="기준값 JSON (학습 파일로 만든 것)")
    ap.add_argument("--out", required=True, help="결과 폴더, 예: models/v4")
    ap.add_argument("--only", nargs="*", help="이 분야만 다시 학습 (reduction workroll bearing electric)")
    ap.add_argument("--batch", type=int, default=100)
    ap.add_argument("--feature-set", default=None, help="피처 세트 (기본: --like 모델의 것, 없으면 기준값 JSON의 feature_version)")
    ap.add_argument("--version", default=None, help="pkl에 적을 버전 이름 (기본: 폴더 이름)")
    a = ap.parse_args()

    like_path = Path(a.like).expanduser()
    if a.like_sha256 and sha256(like_path) != a.like_sha256:
        raise SystemExit("--like 모델 sha256 불일치. 열지 않습니다")
    like = joblib.load(like_path)
    stats = json.loads(Path(a.stats).expanduser().read_text())
    if int(stats.get("last", {}).get("5", {}).get("row_num", -1)) >= 0:
        raise SystemExit("기준값 JSON이 이미 파일 5를 처리한 상태입니다 (평가 데이터 누수). 초기(b0) JSON을 쓰세요")
    # 피처 세트는 복제할 모델(--like)을 따른다. 없으면 기준값 JSON의 feature_version으로 정한다
    fset = a.feature_set or like.get("feature_set") or BY_VERSION.get(stats.get("feature_version"), "fs_v3")
    if fset is None:
        raise SystemExit("피처 버전 이름이 같은 세트가 여러 개입니다. --feature-set으로 정해 주세요")
    if fset not in FEATURE_SETS:
        raise SystemExit(f"모르는 피처 세트: {fset}")
    if stats.get("feature_version") not in (None, FEATURE_SETS[fset].FEATURE_VERSION):
        raise SystemExit(f"기준값 JSON 피처 버전({stats.get('feature_version')})이 {fset}와 다릅니다")
    F = FEATURE_SETS[fset]
    print(f"피처 세트: {fset}")
    parts = [_read(s) for s in a.train]
    if any(fid not in (3, 4) for fid, _ in parts):
        raise SystemExit("학습은 파일 3·4만 씁니다")
    train_df = pd.concat([t for _, t in parts], ignore_index=True)
    eval_id, eval_df = _read(a.eval)
    if eval_id != 5:
        raise SystemExit("평가는 파일 5만 씁니다")

    models = train(train_df, stats, like, a.only, F)
    thresholds = dict(like["thresholds"])
    metrics = evaluate(eval_df, stats, models, thresholds, a.batch, fset)

    out = Path(a.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    stats_name = Path(a.stats).name
    shutil.copyfile(Path(a.stats).expanduser(), out / stats_name)
    bundle = {"version": a.version or out.name, "models": models, "targets": like.get("targets"),
              "thresholds": thresholds, "train_datasets": sorted(fid for fid, _ in parts),
              "baseline_file": stats_name, "feature_set": fset, "trained_like": like.get("version")}
    joblib.dump(bundle, out / "model.pkl", compress=3)
    digest = sha256(out / "model.pkl")
    try:
        commit = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
    except OSError:
        commit = ""
    meta = {"sha256": digest, "feature_set": fset, "train_data": bundle["train_datasets"], "test_data": eval_id,
            "code_commit": commit or None, "trained_like": bundle["trained_like"], "metrics": metrics}
    (out / "metrics.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    print(json.dumps({k: v for k, v in metrics.items() if not k.startswith("_")}, ensure_ascii=False, indent=1))
    print(f"저장: {out}/model.pkl  sha256 {digest}")

    if os.getenv("MLFLOW_TRACKING_URI"):
        import mlflow
        mlflow.set_experiment("coldguard-retrain")
        with mlflow.start_run(run_name=bundle["version"]) as run:
            mlflow.log_params({"feature_set": fset, "train_data": "3,4", "test_data": eval_id, "batch": a.batch,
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
