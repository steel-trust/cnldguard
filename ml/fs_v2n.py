"""fs_v2n: fs_v2 + 처음 보는 제품 자동 등록 (12/10 최적화 실험 3 'lite'로 채택)

근거 (파일 3·4 제품 단위 교차검증, 새 제품 처음 200코일 이후 채점)
  base(fs_v2): 놓침 27, 정상 1000코일당 오경보 17.4  ->  lite(이 모듈): 놓침 12, 0.84
규칙
  - 처음 보는 제품(정상 기준에 없는 제품)은 처음 WARMUP코일 동안 learning=1 (화면에 '새 제품 학습 중'). 판정은 그대로
  - WARMUP코일이 쌓이면 그 코일들의 작업롤 압연력·베어링 토크 잔차(스탠드별) 평균·표준편차를 제품 보정에 등록
    Ridge 회귀·분류 모델은 그대로, 정답 라벨 안 씀 -> 판정기(서버)에서 바로 가능
  - 등록 다음 코일부터 새 보정으로 피처를 만든다 (묶음 크기와 상관없이 같은 결과)
  - 입력이 빈 코일은 보류(input_ok=0)하고 등록 통계에 세지 않는다 (WARMUP은 성한 코일 수)
  - 상태(JSON): 직전 코일 값(last), 학습 중 제품 누적(pending), 등록한 제품 통계(registered)
테스트: ml/tests/test_fs_v2n.py
"""
from __future__ import annotations

from typing import Any, Mapping, Optional

import numpy as np
import pandas as pd

import fs_v2
import fs_v2_builder as fb

FEATURE_VERSION = "coldguard_v2_ridge_fixed_newprod"
MODULE_VERSION = "fs_v2n"
PER_MODEL_FEATURES = True
ST, SPEC, KEYS, FEATURES, TYPES = fs_v2.ST, fs_v2.SPEC, fs_v2.KEYS, fs_v2.FEATURES, fs_v2.TYPES
WARMUP = 200
_PARTS = [("wr", "force", False), ("br", "torque", True)]
_KEYS = [f"{n}_{s}" for n, _, _ in _PARTS for s in ST]
predict_ml = fs_v2.predict_ml


def initial_state() -> dict:
    """판정기 시작 상태: 피처 버전, 기준값 버전 b0, 등록 대기·등록된 새 제품 없음"""
    return {"feature_version": FEATURE_VERSION, "baseline_version": "b0", "last": {}, "pending": {}, "registered": {}}


def _residuals(data: pd.DataFrame, S) -> pd.DataFrame:
    """보정 전 표준화 잔차 (fs_v2_builder.make_features와 같은 계산)."""
    out = {}
    for name, y, wf in _PARTS:
        for s in ST:
            st = S[f"{name}_{s}"]
            e = np.log(data[f"{y}_{s}"]) - st["model"].predict(fb.X_of(data, s, wf))
            out[f"{name}_{s}"] = (e - st["e_mean"]) / st["e_std"]
    return pd.DataFrame(out, index=data.index)


def _with_registered(S, registered: Mapping[str, Mapping[str, list]]):
    """pkl 정상 기준 S에 판정기가 등록한 새 제품 통계를 더한 사본을 만든다"""
    if not registered:
        return S
    S2 = dict(S)
    for k in _KEYS:
        st = dict(S[k])
        rows = pd.DataFrame({p: v[k] for p, v in registered.items()}, index=["mean", "std", "count"]).T
        rows["count"] = rows["count"].astype(int)
        st["prod"] = pd.concat([st["prod"].drop(index=rows.index, errors="ignore"), rows[st["prod"].columns]])
        S2[k] = st
    return S2


def process_batch(raw: pd.DataFrame, stats: Mapping[str, Any], models: Optional[Mapping[str, Any]] = None,
                  thresholds: Optional[Mapping[str, float]] = None, bundle: Optional[Mapping[str, Any]] = None) -> dict:
    """fs_v2 + 새 제품 자동 등록: 처음 보는 제품의 첫 코일들을 모아 통계가 차면 제품 보정에 등록한다 (라벨 안 씀)"""
    if bundle is None or "stats" not in bundle:
        raise ValueError("fs_v2n은 pkl 묶음(bundle['stats'])이 필요합니다")
    base = bundle["stats"]
    st = {"last": {}, "pending": {}, "registered": {}, **{k: v for k, v in dict(stats).items()}}
    st["pending"] = {p: {"n": v["n"], "sum": dict(v["sum"]), "sq": dict(v["sq"])} for p, v in st["pending"].items()}
    st["registered"] = dict(st["registered"])
    df = fs_v2._numeric(raw)
    if df.empty or df.duplicated(["data_id", "row_num"]).any():
        raise ValueError("빈 묶음 또는 중복 코일")
    data = fb.add_common(df)
    ok = fs_v2._rows_ok(data)
    res = pd.DataFrame(np.nan, index=data.index, columns=_KEYS)
    if ok.any():
        with np.errstate(all="ignore"):
            res.loc[ok] = _residuals(data[ok], base)
    usable = np.isfinite(res.to_numpy(dtype=float)).all(axis=1)   # 빈 값 코일은 등록 통계에 넣지 않음

    # 코일 순서대로: 학습 중 표시, 누적, 등록 시점(그 다음 코일부터 새 보정)
    learning = np.zeros(len(data), int)
    cuts, events = [], []
    for i, p in enumerate(data["product"].to_numpy()):
        if p in base["products"] or p in st["registered"]:
            continue
        learning[i] = 1
        if not usable[i]:
            continue
        acc = st["pending"].setdefault(p, {"n": 0, "sum": {k: 0.0 for k in _KEYS}, "sq": {k: 0.0 for k in _KEYS}})
        acc["n"] += 1
        for k in _KEYS:
            v = float(res.iat[i, res.columns.get_loc(k)])
            acc["sum"][k] += v
            acc["sq"][k] += v * v
        if acc["n"] >= WARMUP:
            n = acc["n"]
            reg = {}
            for k in _KEYS:
                m = acc["sum"][k] / n
                var = max((acc["sq"][k] - n * m * m) / (n - 1), 0.0)
                reg[k] = [m, float(np.sqrt(var)), n]
            st["registered"][p] = reg
            del st["pending"][p]
            cuts.append(i + 1)
            events.append({"type": "product_registered", "product": p, "coils": n,
                           "row_num": int(data["row_num"].iat[i]), "data_id": int(data["data_id"].iat[i])})

    # 구간마다 그때의 보정으로 피처 (피처는 코일마다 독립, 직전 코일 값만 아래에서 잇는다)
    bounds = [0] + cuts + [len(data)]
    reg_so_far = {p: v for p, v in stats.get("registered", {}).items()}
    order = [e["product"] for e in events]
    parts = []
    for j in range(len(bounds) - 1):
        lo, hi = bounds[j], bounds[j + 1]
        if j > 0:
            reg_so_far[order[j - 1]] = st["registered"][order[j - 1]]
        if lo < hi:
            parts.append(fs_v2.features_of(data.iloc[lo:hi], _with_registered(base, reg_so_far)))
    f = pd.concat(parts)

    prev = fs_v2._PREV
    for c in prev:
        f[f"{c}_prev"] = f.groupby(data["data_id"])[c].shift(1)
    for did, g in data.groupby("data_id"):
        i = g.index[0]
        last = st["last"].get(str(int(did)))
        if last is not None and int(g.at[i, "row_num"]) == int(last["row_num"]) + 1:
            for c in prev:
                f.at[i, f"{c}_prev"] = last[c]
    for c in prev:
        f[f"{c}_prev"] = f[f"{c}_prev"].fillna(f[c])
    feat = pd.concat([data[KEYS].reset_index(drop=True), f[FEATURES].reset_index(drop=True)], axis=1)
    ok = np.isfinite(feat[FEATURES].to_numpy(dtype=float)).all(axis=1)
    feat["input_ok"] = ok.astype(int)
    feat["learning"] = learning
    feat["baseline_version"] = f"{st.get('baseline_version', 'b0')}+{len(st['registered'])}p"
    for did, g in feat.groupby("data_id"):
        r = g.loc[g["row_num"].idxmax()]
        st["last"][str(int(did))] = {"row_num": int(r["row_num"]),
                                     **{c: (float(r[c]) if np.isfinite(r[c]) else None) for c in prev}}
    return {"features": feat, "stats": st, "events": events}
