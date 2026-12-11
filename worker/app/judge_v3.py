"""B안 판정 변환 (DB 측정값 → 피처 30개 → 모델 확률 → judgment 행)

피처 계산·기준선 갱신·모델 확률은 데이터팀 코드(ml/fs_v3.py)를 그대로 쓴다.
여기서는 그 앞뒤만 맡는다.
  1) DB 표(coil + product + coil_stand)를 데이터팀 원본 CSV 모양(한 행 = 코일 1개)으로 바꾼다
  2) 코일 단위 확률을 v2와 같은 스탠드 규칙으로 judgment 행(코일 × 분야 × 스탠드)으로 바꾼다

스탠드 규칙 (v2 rules.json과 같음, 데이터팀 확인 12/7)
  압하      : 코일 1행 (stand 비움), score = 확률
  작업롤    : 경보면 wr_force_cal 가장 큰 스탠드만 inspect, 나머지 normal. score = 그 스탠드 wr_force_cal
  베어링    : 같은 방식, br_torque_cal
  전기      : 같은 방식, el_power_ratio
  보류(hold): 모델이 판정하지 않은 코일(Prediction = -1)은 그 분야 모든 스탠드 hold
"""
from __future__ import annotations

import math
from typing import Any, Mapping, Sequence

import numpy as np
import pandas as pd

ST = (1, 2, 3, 4, 5)
SPEC = ("thickness_entry", "thickness_exit", "width", "ys_entry", "ys_exit")
# DB coil_stand 컬럼 → 원본 CSV 이름 (원본은 스탠드 출구 장력을 tension_s로 부른다)
STAND_MAP = {
    "work_roll_diam": "work_roll_diam", "work_roll_mileage": "work_roll_mileage",
    "reduction": "reduction", "tension_exit": "tension", "roll_speed": "roll_speed",
    "force": "force", "torque": "torque", "gap": "gap", "motor_power": "motor_power",
}
# 모델 dict 키(데이터팀) → DB 분야 이름
MODEL_KEY = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electrical": "electric"}
STAND_FEATURE = {"workroll": "wr_force_cal", "bearing": "br_torque_cal", "electrical": "el_power_ratio"}
DOMAINS = ("reduction", "workroll", "bearing", "electrical")


def wide_from_db(coils: Sequence[Mapping[str, Any]], stands: Sequence[Mapping[str, Any]]) -> pd.DataFrame:
    """coils: coil_id·data_id·row_num·tension_0 + 제품 규격 5개 / stands: coil_id·stand·roll_id + 측정값 9개.
    반환: 데이터팀 원본 CSV와 같은 컬럼 + data_id·row_num·coil_id, row_num 순서. 스탠드 5개가 다 있는 코일만."""
    c = pd.DataFrame(list(coils))
    s = pd.DataFrame(list(stands))
    if c.empty:
        return pd.DataFrame()
    w = s.pivot(index="coil_id", columns="stand", values=list(STAND_MAP))
    w.columns = [f"{STAND_MAP[col]}_{int(st)}" for col, st in w.columns]
    r = s.pivot(index="coil_id", columns="stand", values="roll_id")
    r.columns = [f"roll_id_{int(st)}" for st in r.columns]
    out = c.merge(w, left_on="coil_id", right_index=True, how="inner").merge(
        r, left_on="coil_id", right_index=True, how="left")
    need = [f"{STAND_MAP[k]}_{st}" for k in STAND_MAP for st in ST]
    out = out.dropna(subset=need)
    return out.sort_values(["data_id", "row_num"]).reset_index(drop=True)


def _num(v) -> float | None:
    """DB에 넣을 수 있는 숫자로 바꾼다. None·NaN·무한대는 None"""
    if v is None:
        return None
    v = float(v)
    return None if math.isnan(v) or math.isinf(v) else v


def to_judgment_rows(feat: pd.DataFrame, ml: pd.DataFrame, thresholds: Mapping[str, float],
                     roll_ids: pd.DataFrame | None = None) -> list[dict]:
    """feat: fs_v3 피처(키·30개·known_product·input_ok·baseline_version), ml: predict_ml 결과.
    roll_ids: coil_id + roll_id_1~5 (작업롤 판정에 필요).
    반환: judgment 표에 넣을 행 dict 목록 (run_id·judgment_id는 넣는 쪽이 채움)."""
    f = feat.reset_index(drop=True)
    m = ml.set_index("coil_id").loc[f["coil_id"]].reset_index()
    rid = roll_ids.set_index("coil_id") if roll_ids is not None else None
    rows: list[dict] = []
    for i in range(len(f)):
        fr = f.iloc[i]
        coil_id = int(fr["coil_id"])
        is_new = int(fr["known_product"]) == 0
        common = {"known_product": int(fr["known_product"]), "input_ok": int(fr["input_ok"]),
                  "baseline_version": str(fr["baseline_version"])}
        if "learning" in f.columns:                 # fs_v2n: 새 제품 학습 중 표시
            common["learning"] = int(fr["learning"])
        for domain in DOMAINS:
            key = MODEL_KEY[domain]
            p = _num(m.at[i, f"{key}_prob"])
            pred = int(m.at[i, f"{key}_pred"])
            thr = float(thresholds[key])
            if domain == "reduction":
                feats = {c: _num(fr[c]) for c in
                         ["red_z_1", "red_z_2", "red_z_3", "red_z_4", "red_z_5", "red_t2", "red_dev", "red_ratio12_z"]}
                rows.append({"domain": domain, "coil_id": coil_id, "stand": None, "roll_id": None,
                             "score": p, "prob": p,
                             "decision": "hold" if pred < 0 else ("inspect" if pred == 1 else "normal"),
                             "product_is_new": is_new, "features": {**feats, **common, "threshold": thr}})
                continue
            name = STAND_FEATURE[domain]
            vals = [_num(fr[f"{name}_{s}"]) for s in ST]
            top = 1 + int(np.nanargmax([v if v is not None else -np.inf for v in vals])) if any(
                v is not None for v in vals) else None
            for s, v in zip(ST, vals):
                if pred < 0:
                    dec = "hold"
                elif pred == 1 and s == top:
                    dec = "inspect"
                else:
                    dec = "normal"
                roll = None
                if domain == "workroll":
                    roll = int(rid.at[coil_id, f"roll_id_{s}"]) if rid is not None else None
                rows.append({"domain": domain, "coil_id": coil_id, "stand": s, "roll_id": roll,
                             "score": v, "prob": p, "decision": dec, "product_is_new": is_new,
                             "features": {name: v, f"{name.split('_')[0]}_max": _num(fr[f"{name.split('_')[0]}_max"]),
                                          **common, "threshold": thr, "top_stand": top}})
    return rows
