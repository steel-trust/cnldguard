"""fs_v2: 모델팀 v2(Ridge 고정 기준선) 피처를 판정기·평가기 인터페이스로 감싼 어댑터

- 피처 계산은 모델팀 코드(ml/fs_v2_builder.py = ColdGuard_feature_builder.py 원본 그대로)를 그대로 쓴다
- 정상 기준(Ridge 모델·제품/강종 통계)은 pkl 안의 bundle["stats"]에 있다 (sklearn 객체라 JSON에 담을 수 없음)
  -> process_batch(..., bundle=...)로 받는다. 기준선은 고정이라 묶음마다 바뀌지 않는다
- DB에 저장하는 상태(JSON)는 직전 코일 값(wr/br/el_max)만: 묶음 경계에서 *_prev가 끊기지 않게
- 새 제품 보류(hold) 없음 (v2와 같음): 제품 기준선이 없으면 강종 기준선, 그것도 없으면 보정 없이
- 입력값이 비거나 무한대인 코일만 input_ok=0 -> 그 코일은 hold (그 코일은 정상 기준 계산에서 빼므로 다른 코일은 그대로 판정)
- 모델마다 학습 때의 피처 목록을 모델 자신에게서 읽는다 (분야별 피처가 달라도 됨)

검증: ml/tests/test_fs_v2.py (가짜 데이터, CI) · ml/tests/integration/test_real_v10.py (실제 v10 + 파일 5, 맥 컨테이너)
"""
from __future__ import annotations

from typing import Any, Mapping, Optional

import numpy as np
import pandas as pd

import fs_v2_builder as fb

FEATURE_VERSION = "coldguard_v2_ridge_fixed"
MODULE_VERSION = "fs_v2"
PER_MODEL_FEATURES = True          # 평가기: pkl 피처 목록을 이 모듈 FEATURES와 대조하지 않음 (모델이 자기 열을 고름)
ST = fb.ST
SPEC = fb.SPEC
KEYS = fb.KEYS
FEATURES = list(fb.FEATURES)
TYPES = fb.TYPES
_PREV = ["wr_max", "br_max", "el_max"]


def initial_state() -> dict:
    """기준값 JSON(b0). models/<태그>/ 에 둔다."""
    return {"feature_version": FEATURE_VERSION, "baseline_version": "b0", "last": {}}


def _numeric(raw: pd.DataFrame) -> pd.DataFrame:
    """DB(Decimal)·CSV 값을 float로. 제품 이름(f'{v:g}')이 학습 때와 같아지도록."""
    df = raw.copy()
    if "coil_id" not in df:
        df["coil_id"] = df["data_id"].astype(int) * 1_000_000 + df["row_num"].astype(int)
    skip = set(KEYS) | {c for c in df.columns if c.startswith("roll_id_") or c.startswith("Anomaly_")}
    for c in df.columns:
        if c not in skip:
            df[c] = pd.to_numeric(df[c], errors="coerce").astype(float).replace([np.inf, -np.inf], np.nan)
    return df.sort_values(["data_id", "row_num"]).reset_index(drop=True)


def _rows_ok(data: pd.DataFrame) -> np.ndarray:
    """정상 기준(Ridge·압하 모델)에 넣을 입력이 모두 유한한 코일. 하나라도 비면 그 코일은 피처를 만들지 않는다.
    (sklearn은 NaN이 한 칸만 있어도 묶음 전체를 거부하므로, 미리 빼야 다른 코일이 판정된다)"""
    with np.errstate(all="ignore"):
        ok = np.isfinite(data[SPEC].to_numpy(dtype=float)).all(axis=1)
        for s in ST:
            for wf in (False, True):
                ok &= np.isfinite(fb.X_of(data, s, wf).to_numpy(dtype=float)).all(axis=1)
    return ok


def features_of(data: pd.DataFrame, S) -> pd.DataFrame:
    """fb.make_features를 입력이 성한 코일에만 돌리고, 나머지 코일은 NaN 피처(-> input_ok=0, hold)."""
    ok = _rows_ok(data)
    if not ok.any():
        return pd.DataFrame(np.nan, index=data.index, columns=list(dict.fromkeys(FEATURES + _PREV)))
    with np.errstate(all="ignore"):
        f = fb.make_features(data[ok], S)
    return f.reindex(data.index)


def process_batch(raw: pd.DataFrame, stats: Mapping[str, Any], models: Optional[Mapping[str, Any]] = None,
                  thresholds: Optional[Mapping[str, float]] = None, bundle: Optional[Mapping[str, Any]] = None) -> dict:
    """코일 묶음 하나의 판정 피처를 만든다 (pkl 안의 고정 정상 기준 사용, 입력이 깨진 코일은 보류). 판정기가 부른다"""
    if bundle is None or "stats" not in bundle:
        raise ValueError("fs_v2는 pkl 묶음(bundle['stats'])이 필요합니다")
    S = dict(stats)
    S.setdefault("last", {})
    df = _numeric(raw)
    if df.empty or df.duplicated(["data_id", "row_num"]).any():
        raise ValueError("빈 묶음 또는 중복 코일")
    data = fb.add_common(df)
    f = features_of(data, bundle["stats"])
    # 직전 코일 값: 묶음 안에서는 한 칸 밀기, 묶음 첫 코일은 저장된 앞 묶음 마지막 값 (이어질 때만)
    for c in _PREV:
        f[f"{c}_prev"] = f.groupby(data["data_id"])[c].shift(1)
    for did, g in data.groupby("data_id"):
        i = g.index[0]
        last = S["last"].get(str(int(did)))
        if last is not None and int(g.at[i, "row_num"]) == int(last["row_num"]) + 1:
            for c in _PREV:
                f.at[i, f"{c}_prev"] = last[c]
    for c in _PREV:
        f[f"{c}_prev"] = f[f"{c}_prev"].fillna(f[c])
    feat = pd.concat([data[KEYS].reset_index(drop=True), f[FEATURES].reset_index(drop=True)], axis=1)
    ok = np.isfinite(feat[FEATURES].to_numpy(dtype=float)).all(axis=1)
    feat["input_ok"] = ok.astype(int)
    feat["baseline_version"] = S.get("baseline_version", "b0")
    for did, g in feat.groupby("data_id"):
        r = g.loc[g["row_num"].idxmax()]
        S["last"][str(int(did))] = {"row_num": int(r["row_num"]),
                                    **{c: (float(r[c]) if np.isfinite(r[c]) else None) for c in _PREV}}
    return {"features": feat, "stats": S, "events": []}


def _cols(model) -> list[str]:
    """모델이 학습 때 본 피처 이름 목록 (scikit-learn·CatBoost 둘 다 지원)"""
    for attr in ("feature_names_in_", "feature_names_"):
        names = getattr(model, attr, None)
        if names is not None and len(names):
            return [str(x) for x in names]
    return FEATURES


def predict_ml(features: pd.DataFrame, models: Mapping[str, Any], thresholds: Mapping[str, float]) -> pd.DataFrame:
    """코일 단위 확률·판정. 압하는 다중 출력 RF의 y_reduction 출력. 판정 못 한 코일은 pred=-1(hold)."""
    out = features[KEYS].copy()
    valid = features["input_ok"].eq(1).to_numpy()
    for typ in TYPES:
        m = models[typ]
        p = np.full(len(features), np.nan)
        if valid.any():
            X = features.loc[valid, _cols(m)]
            prob = m.predict_proba(X)
            classes = m.classes_
            if isinstance(prob, list):
                i = fb.TARGETS.index("y_reduction")
                prob, classes = prob[i], classes[i]
            p[valid] = np.asarray(prob)[:, list(np.asarray(classes)).index(1)]
        out[f"{typ}_prob"] = p
        out[f"{typ}_pred"] = np.where(np.isfinite(p), (p >= float(thresholds[typ])).astype(int), -1)
    return out
