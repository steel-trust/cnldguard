"""[fs_v4d] fs_v4c에서 한 가지 더 고친 버전 (12/8): 작업롤 기준선(교체 직후 코일)이 모자라도 압하·베어링 기준선은 먼저 등록.
근거: 실험 C·v7에서 작업롤 기준선을 기다리는 동안 베어링이 강종 기준선으로 판정돼 놓침 증가.

[fs_v4c] 데이터팀 ver_04(fs_v4)를 복사해 스틸트러스트가 고친 버전 (12/8).
바뀐 것: 새 제품 작업롤 기준선은 그 스탠드 롤 주행거리가 낮은(교체 직후) 코일로만 계산 → 마모 코일이 기준선에 섞이는 것을 막음.
근거: 파일 3·4 제품 하나 빼기 실험(models/diag/lopo*.py). 압하·베어링 기준선과 모델·경보선은 fs_v4와 같음.

ColdGuard ver_03: 최적화 노트북 A02 + ver_02 운영 기능.
기본값은 T² S1~S5. --t2-stands 4로 비교 가능.
자동 갱신은 압하율/작업롤/베어링 제품별 잔차 보정 및 known_product에 적용.
압하율 회귀 및 전체 잔차 통계와 T² 공분산은 고정. 분류기는 새 피처로 최초 재학습 필요. judge는 정상 후보 선별용 통계 규칙이며 ML 판정이 아님.
기존 ver_02 JSON 재사용 금지. fit으로 새 JSON 생성. 운영 시 row_num은 연속 증가해야 함.
"""
from __future__ import annotations

import copy
import json
from typing import Any, Mapping, Optional

import numpy as np
import pandas as pd

# ---------------------------------------------------------------------------
# 설정값 (바꿀 때는 여기만 고치세요)
# ---------------------------------------------------------------------------
FEATURE_VERSION = "tcm_feat_fresh_v4d"   # v4c + 작업롤 기준선이 늦어도 압하·베어링 기준선은 먼저 등록
MODULE_VERSION = "ver_04d"
# 작업롤 기준선 후보: 그 스탠드 롤 주행거리가 이 값 이하인 코일만 (파일 3·4 전체 코일의 스탠드별 중앙값)
FRESH_MILEAGE = {1: 59.34, 2: 59.48, 3: 59.3, 4: 59.27, 5: 58.98}   # 파일 3·4 스탠드별 작업롤 주행거리 중앙값
FRESH_TABLES = ("wr_res_",)          # 작업롤 기준선만 (베어링·압하는 fs_v4와 같음)
FRESH_MODE = "coil"                  # 코일 단위: 모든 스탠드 롤이 교체 직후인 코일만 (파일 3·4 실험 C에서 선택)

MIN_COILS = 30                      # 제품 기준선을 만드는 최소 정상 코일 수 (학습 때와 같음)
AUTO_REFRESH_AT = (30, 60, 100, 200)  # 자동 기준선을 다시 계산하는 정상 코일 수. 마지막 값에서 고정
EXCLUDE_AROUND_ALARM = 3            # 경보 코일 앞뒤로 기준선 계산에서 뺄 코일 수
MIN_CAMPAIGNS = 5                   # 기준선을 켜려면 정상 코일이 롤 교체 구간(캠페인) 몇 개 이상에 걸쳐 있어야 하나
TRIM_K = 4.0                        # 튀는 값 기준: |값 − 중앙값| > TRIM_K × (1.4826 × MAD)
DRIFT_MEDIAN_LIMIT = 0.5            # 학습 제품 정상 코일의 잔차 중앙값이 이 값을 넘으면 경고
DRIFT_MIN_COILS = 50                # 드리프트 경고를 내는 최소 코일 수
HOLD_MODE = "emit"                  # 'skip' = 보류 행을 판정 표에 넣지 않음 / 'emit' = decision='hold'로 넣음

ST = [1, 2, 3, 4, 5]
SPEC = ["thickness_entry", "thickness_exit", "width", "ys_entry", "ys_exit"]
KEYS = ["data_id", "row_num", "coil_id"]
DOMAINS = ["workroll", "bearing", "electrical", "reduction"]        # ERD domain 값

REQUIRED_COLUMNS = (
    SPEC
    + [f"work_roll_diam_{s}" for s in ST]
    + [f"work_roll_mileage_{s}" for s in ST]
    + [f"reduction_{s}" for s in ST]
    + [f"tension_{s}" for s in [0] + ST]
    + [f"roll_speed_{s}" for s in ST]
    + [f"force_{s}" for s in ST]
    + [f"torque_{s}" for s in ST]
    + [f"motor_power_{s}" for s in ST]
)

FEATURES = (
    [f"red_z_{s}" for s in ST] + ["red_t2", "red_dev", "red_ratio12_z"]
    + [f"wr_force_cal_{s}" for s in ST]
    + [f"br_torque_cal_{s}" for s in ST]
    + [f"el_power_ratio_{s}" for s in ST]
    + ["wr_max", "br_max", "el_max", "wr_max_prev", "br_max_prev", "el_max_prev", "known_product"]
)
assert len(FEATURES) == 30

# 기준선 자동 추가 때 모으는 값 21개: 압하율 5 + 1번÷2번 비율 1 + 작업롤 잔차 5 + 베어링 잔차 5 + 스탠드별 캠페인 번호 5
_BUFFER_COLS = ([f"red_res_{s}" for s in ST] + ["red_ratio_res"]
                + [f"wr_res_{s}" for s in ST] + [f"br_res_{s}" for s in ST]
                + [f"campaign_{s}" for s in ST] + [f"mileage_{s}" for s in ST])


# ---------------------------------------------------------------------------
# 공통 도우미
# ---------------------------------------------------------------------------
def _product_key(df: pd.DataFrame) -> pd.Series:
    """제품 키 = 규격 5개를 '|'로 이은 글자 (예: '3.7|1.31|1002|372|566')."""
    return df[SPEC].apply(lambda r: "|".join(f"{float(v):g}" for v in r), axis=1)


def _grade_key(df: pd.DataFrame) -> pd.Series:
    """강종 키 = ys_entry 값을 글자로."""
    return df["ys_entry"].map(lambda v: f"{float(v):g}")


def _with_common(df: pd.DataFrame) -> pd.DataFrame:
    """공통 파생: 스탠드별 두께 h_in/h_out/dh, 각속도 omega, 제품 키 product, 강종 grade."""
    df = df.copy()
    h = df["thickness_entry"].astype(float)
    for s in ST:
        df[f"h_in_{s}"] = h
        df[f"dh_{s}"] = h * df[f"reduction_{s}"]
        h = h * (1 - df[f"reduction_{s}"])
        df[f"h_out_{s}"] = h
        df[f"omega_{s}"] = df[f"roll_speed_{s}"] / (df[f"work_roll_diam_{s}"] / 2000)
    df["product"] = _product_key(df)
    df["grade"] = _grade_key(df)
    return df


def _normal_model_inputs(df: pd.DataFrame, s: int, with_force: bool) -> np.ndarray:
    """정상 예측식의 입력 16개 (+ 베어링은 실측 압연력 1개 추가 = 17개). 순서 고정."""
    cols = [
        np.log(df[f"h_in_{s}"]), np.log(df[f"h_out_{s}"]),
        np.log(df[f"reduction_{s}"]), np.log(df[f"dh_{s}"]),
        np.log(df["width"]), np.log(df["ys_entry"]), np.log(df["ys_exit"]),
        np.log(df["thickness_entry"]), np.log(df["thickness_exit"]),
        np.log(df[f"tension_{s-1}"]), np.log(df[f"tension_{s}"]),
        np.log(df[f"roll_speed_{s}"]), np.log(df[f"work_roll_diam_{s}"]),
        df[f"work_roll_mileage_{s}"], np.sqrt(df[f"work_roll_mileage_{s}"]),
        np.log1p(df[f"work_roll_mileage_{s}"]),
    ]
    if with_force:
        cols.append(np.log(df[f"force_{s}"]))
    return np.column_stack([np.asarray(c, dtype=float) for c in cols])


def _load(stats: Mapping[str, Any] | str | bytes) -> dict:
    """정상 기준(stats)을 dict로. JSON 문자열·바이트로 오면 풀어서 돌려준다"""
    return json.loads(stats) if isinstance(stats, (str, bytes)) else stats


# ===========================================================================
# 1) 학습 통계(기준선) 만들기 — 최초 1회 / 재학습 때만 실행
# ===========================================================================
def _calibrate(res, product, grade, table):
    """잔차를 제품별 평균·표준편차로 보정한다. 제품 통계가 없으면 강종별, 그것도 없으면 보정 없이(평균 0, 표준편차 1)"""
    def lookup(t, keys, i):
        """통계 표 t에서 키(제품·강종)마다 i번째 값(0=평균, 1=표준편차)을 찾는다. 없으면 NaN"""
        return keys.map(lambda k: t[k][i] if k in t else np.nan).astype(float)
    m = lookup(table["prod"], product, 0).fillna(lookup(table["grade"], grade, 0)).fillna(0.)
    sd = lookup(table["prod"], product, 1).replace(0, np.nan).fillna(lookup(table["grade"], grade, 1).replace(0, np.nan)).fillna(1.)
    return (np.asarray(res) - m.to_numpy()) / sd.to_numpy()


def fit_stats(train_normal: pd.DataFrame, t2_stands: int = 5) -> dict:
    """
    학습 구간의 **정상 코일만** 넣어 기준선을 만듭니다. 결과는 JSON으로 저장 가능한 dict.
    학습 범위는 호출자가 결정하며 평가 코일을 넣지 않습니다.
    """
    from sklearn.linear_model import Ridge
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler

    df = _with_common(train_normal)
    if len(df) < MIN_COILS: raise ValueError("최소 정상 학습 표본 부족")
    anom = [c for c in df if c.startswith("Anomaly_")]
    if anom:
        y = df[anom].apply(lambda c: c.astype(str).str.lower().map({"0":0,"0.0":0,"false":0,"1":1,"1.0":1,"true":1}))
        if y.isna().any().any() or y.ne(0).any().any(): raise ValueError("fit_stats에는 정상 코일만 입력")

    def group_table(values: pd.Series, keys: pd.Series) -> dict:
        """그룹(제품·강종)별 평균·표준편차·개수 표. 정상 코일이 MIN_COILS개 미만인 그룹은 뺀다"""
        g = values.groupby(keys).agg(["mean", "std", "count"])
        g = g[g["count"] >= MIN_COILS]
        return {str(k): [float(r["mean"]), float(r["std"]), int(r["count"])] for k, r in g.iterrows()}

    n = df["product"].value_counts()
    S: dict[str, Any] = {
        "feature_version": FEATURE_VERSION,
        "module_version": MODULE_VERSION,
        "baseline_version": f"{FEATURE_VERSION}.b0",   # 기준선이 자동으로 바뀔 때마다 끝 숫자가 올라감
        "min_coils": MIN_COILS,
        "n_train_normal": int(len(df)),
        "products": sorted(n[n >= MIN_COILS].index.tolist()),   # 기준선이 있는 제품 (학습 + 자동 추가)
        "train_products": sorted(n[n >= MIN_COILS].index.tolist()),  # 학습 때 있던 제품 (자동으로 안 바꿈)
    }

    # (1) 최적화 노트북의 Ridge 압하율: 규격 5개 → 압하율 5개
    if t2_stands not in (4, 5):
        raise ValueError("t2_stands must be 4 or 5")
    rcols = [f"reduction_{j}" for j in ST]
    model = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(df[SPEC], df[rcols])
    sc, rg = model.named_steps["standardscaler"], model.named_steps["ridge"]
    expected = model.predict(df[SPEC])
    e = df[rcols].to_numpy() - expected
    ratio_e = df.reduction_1.to_numpy() / df.reduction_2.to_numpy() - expected[:, 0] / expected[:, 1]
    em, es = e.mean(axis=0), e.std(axis=0, ddof=1)
    if not np.isfinite(e).all() or not np.isfinite(ratio_e).all() or (es <= 0).any() or ratio_e.std(ddof=1) <= 0:
        raise ValueError("압하율 정상 잔차/비율 분모 확인")
    S["red_model"] = dict(x_mean=sc.mean_.tolist(), x_scale=sc.scale_.tolist(),
                          coef=rg.coef_.tolist(), intercept=rg.intercept_.tolist(),
                          e_mean=em.tolist(), e_std=es.tolist(),
                          ratio_e_mean=float(ratio_e.mean()), ratio_e_std=float(ratio_e.std(ddof=1)))
    S["t2_stands"] = t2_stands
    # 최초 학습 제품과 강종별 압하율 잔차 보정 통계
    rz = (e - em) / es
    rr = (ratio_e - ratio_e.mean()) / ratio_e.std(ddof=1)
    S["red"] = {}
    def red_table(values):
        """잔차 값으로 제품별·강종별 통계 표를 함께 만든다"""
        v = pd.Series(values, index=df.index)
        return {"prod": group_table(v, df["product"]), "grade": group_table(v, df["grade"])}
    for j in ST:
        S["red"][str(j)] = red_table(rz[:, j-1])
    S["ratio12"] = red_table(rr)
    Z = np.column_stack([_calibrate(rz[:, j-1], df["product"], df["grade"], S["red"][str(j)]) for j in ST])[:, :t2_stands]
    S["z_mean"] = Z.mean(axis=0).tolist()
    S["z_inv_cov"] = np.linalg.pinv(np.cov(Z, rowvar=False)).tolist()

    # (2) 작업롤(압연력)·베어링(압연력을 넣은 토크)
    for name, y_col, with_force in [("wr", "force", False), ("br", "torque", True)]:
        S[name] = {}
        for s in ST:
            X, y = _normal_model_inputs(df, s, with_force), np.log(df[f"{y_col}_{s}"]).to_numpy()
            model = make_pipeline(StandardScaler(), Ridge(alpha=1.0)).fit(X, y)
            e = pd.Series(y - model.predict(X), index=df.index)
            res = (e - e.mean()) / e.std()
            sc, rg = model.named_steps["standardscaler"], model.named_steps["ridge"]
            S[name][str(s)] = {
                "x_mean": sc.mean_.tolist(), "x_scale": sc.scale_.tolist(),
                "coef": rg.coef_.tolist(), "intercept": float(rg.intercept_),
                "e_mean": float(e.mean()), "e_std": float(e.std()),
                "prod": group_table(res, df["product"]), "grade": group_table(res, df["grade"]),
            }

    # (3) 정상 후보 선별용 통계 기준 (분류 모델의 확률 임계값 아님)
    feat = build_features(train_normal, S, data_id=0 if "data_id" not in train_normal.columns else None)
    S["red_t2_thr"] = float(feat["red_t2"].quantile(0.998))
    S["br_thr"] = {str(s): float(feat[f"br_torque_cal_{s}"].max()) for s in ST}
    S["wr_thr"] = 3.0
    S["el_thr"] = 1.2

    # (4) 운영 중에 바뀌는 상태 (처음엔 비어 있음)
    S["auto_products"] = {}   # 자동 추가된 제품: {제품: {"n_used": .., "baseline_version": .., "frozen": ..}}
    S["auto_grade"] = {}      # 처음 보는 제품의 강종 (흔들림 폭 하한에 씀)
    S["pending"] = {}         # 아직 기준선이 없는 제품의 대기 코일: {제품: [[data_id, row_num, 값 16개], ...]}
    S["flags"] = {}           # data_id별 최근 경보(가능성) 코일 row_num 목록
    S["last"] = {}            # data_id별 마지막 코일: {"row_num", "wr_max", "br_max", "el_max", "mileage", "campaign"}
    S["history"] = []         # 기준선 변경 기록
    return S


# ===========================================================================
# 2) 피처 30개 만들기 (압하율 기존 학습 방식 복원: 전역 잔차 Z + S1~S4 T²)
# ===========================================================================
def build_features(
    df: pd.DataFrame,
    stats: Mapping[str, Any] | str,
    prev_max: Optional[Mapping[Any, Mapping[str, float]]] = None,
    data_id: Optional[int] = None,
    fill_na: bool = False,
    return_residuals: bool = False,
) -> pd.DataFrame:
    """
    원본 코일 데이터(한 행 = 코일 1개)를 받아 **파생변수 30개**를 한 번에 만듭니다.

    df : 원본 데이터. REQUIRED_COLUMNS 46개 필요. Anomaly_* 정답 컬럼이 있어도 쓰지 않음.
         data_id·row_num이 없으면 data_id 인자와 행 순서(0부터)로 만듭니다. 행 순서 = 시간 순서.
    stats : fit_stats() 결과 (dict 또는 JSON 문자열).
    prev_max : 이번 묶음 바로 앞 코일의 최댓값 {data_id: {'wr_max', 'br_max', 'el_max'}}. 없으면 자기 값.
    fill_na : 기본 False. 결측을 0으로 위장하지 않음.
    return_residuals : True면 보정 전 잔차(wr_res_s, br_res_s)와 ratio12도 붙임 (기준선 자동 추가용).

    반환: KEYS 3개 + FEATURES 30개 + product_key, grade_key, input_ok, has_baseline, baseline_version
      * has_baseline = 0 → 이 제품의 정상 기준선이 아직 없음 (Reduction·작업롤·베어링 판정 보류)
      * input_ok = 0 → 입력에 빈칸·0 이하 값이 있어 믿을 수 없는 코일
    """
    S = _load(stats)
    if S.get("feature_version") != FEATURE_VERSION:
        raise ValueError("기존 JSON 호환 불가: ver_03 fit 필요")

    missing = [c for c in REQUIRED_COLUMNS if c not in df.columns]
    if missing:
        raise ValueError(f"필요한 원본 컬럼이 없습니다: {missing}")

    df = df.reset_index(drop=True).copy()
    if "data_id" not in df.columns:
        if data_id is None:
            raise ValueError("df에 data_id 컬럼이 없으면 data_id 인자를 주세요.")
        df["data_id"] = data_id
    if "row_num" not in df.columns:
        df["row_num"] = df.groupby("data_id").cumcount()
    if "coil_id" not in df.columns:
        df["coil_id"] = df["data_id"].astype("int64") * 1_000_000 + df["row_num"].astype("int64")
    df = df.sort_values(["data_id", "row_num"], kind="stable").reset_index(drop=True)

    num = df[REQUIRED_COLUMNS].apply(pd.to_numeric, errors="coerce")
    mil = [f"work_roll_mileage_{s}" for s in ST]
    input_ok = (np.isfinite(num).all(axis=1) & (num.drop(columns=mil) > 0).all(axis=1)
                & (num[mil] >= 0).all(axis=1))
    df[REQUIRED_COLUMNS] = num

    d = _with_common(df)
    f = pd.DataFrame(index=d.index)
    product, grade = d["product"], d["grade"]

    def lookup(table: Mapping[str, list], keys: pd.Series, i: int) -> pd.Series:
        """통계 표에서 키마다 i번째 값을 찾는다. 없으면 NaN"""
        return keys.map(lambda k: table[k][i] if k in table else np.nan).astype(float)

    with np.errstate(divide="ignore", invalid="ignore"):
        # ---- Reduction: 기존 학습 노트북 방식 그대로 ---------------------
        # 기존 분류 모델 학습 시: 전역 Ridge 잔차 Z(S1~S5), T²는 S1~S4
        m = S["red_model"]
        expected = ((d[SPEC].to_numpy() - np.asarray(m["x_mean"])) / np.asarray(m["x_scale"])) @ np.asarray(m["coef"]).T + np.asarray(m["intercept"])
        rz = (d[[f"reduction_{j}" for j in ST]].to_numpy() - expected - np.asarray(m["e_mean"])) / np.asarray(m["e_std"])
        for j in ST:
            f[f"red_z_{j}"] = rz[:, j-1]
        cal_rz = f[[f"red_z_{j}" for j in ST]].to_numpy()
        V = cal_rz[:, :4] - np.asarray(S["z_mean"])
        f["red_t2"] = np.einsum("ij,jk,ik->i", V, np.asarray(S["z_inv_cov"]), V)
        f["red_dev"] = np.sqrt((cal_rz ** 2).sum(axis=1))
        ratio12 = d["reduction_1"] / d["reduction_2"]
        ratio_e = ratio12 - expected[:, 0] / expected[:, 1]
        rr = (ratio_e - m["ratio_e_mean"]) / m["ratio_e_std"]
        f["red_ratio12_z"] = rr

        # ---- WorkRoll · Bearing --------------------------------------------
        res_cols = {}
        for name, y_col, with_force, out in [("wr", "force", False, "wr_force_cal"),
                                             ("br", "torque", True, "br_torque_cal")]:
            for s in ST:
                m = S[name][str(s)]
                X = _normal_model_inputs(d, s, with_force)
                pred = ((X - np.asarray(m["x_mean"])) / np.asarray(m["x_scale"])) @ np.asarray(m["coef"]) + m["intercept"]
                e = np.log(d[f"{y_col}_{s}"]).to_numpy() - pred
                res = (e - m["e_mean"]) / m["e_std"]
                res_cols[f"{name}_res_{s}"] = res
                # 보정: 같은 제품 → 없으면 같은 강종 → 없으면 보정 없음 (피처 값은 학습 때와 같은 방식)
                mean = lookup(m["prod"], product, 0).fillna(lookup(m["grade"], grade, 0)).fillna(0.0)
                std = lookup(m["prod"], product, 1).replace(0, np.nan).fillna(lookup(m["grade"], grade, 1).replace(0, np.nan)).fillna(1.0)
                f[f"{out}_{s}"] = (res - mean.to_numpy()) / std.to_numpy()

        # ---- Electric -------------------------------------------------------
        for s in ST:
            f[f"el_power_ratio_{s}"] = d[f"motor_power_{s}"] / (d[f"torque_{s}"] * d[f"omega_{s}"] / 1000)

    f = f.replace([np.inf, -np.inf], np.nan)
    input_ok &= np.isfinite(f.to_numpy()).all(axis=1)

    for name, out in [("wr", "wr_force_cal"), ("br", "br_torque_cal"), ("el", "el_power_ratio")]:
        f[f"{name}_max"] = f[[f"{out}_{s}" for s in ST]].max(axis=1)

    for c in ["wr_max", "br_max", "el_max"]:
        prev = f.groupby(d["data_id"])[c].shift(1)
        if prev_max:
            first = ~d["data_id"].duplicated()
            given = d.loc[first, "data_id"].map(
                lambda k: (prev_max.get(k) or prev_max.get(str(k)) or {}).get(c, np.nan))
            prev.loc[first] = given.astype(float)
        f[f"{c}_prev"] = prev.fillna(f[c])

    has_baseline = product.isin(set(S["products"])).astype(int)
    f["known_product"] = has_baseline

    if fill_na:
        f[FEATURES] = f[FEATURES].fillna(0.0)

    out = pd.concat([d[KEYS].astype("int64"), f[FEATURES]], axis=1)
    out["product_key"] = product
    out["grade_key"] = grade
    out["input_ok"] = input_ok.astype(int).to_numpy()
    out["has_baseline"] = has_baseline.to_numpy()
    out["baseline_version"] = S.get("baseline_version", f"{FEATURE_VERSION}.b0")
    if return_residuals:
        for k, v in res_cols.items():
            out[k] = v
        out["red_ratio_res"] = np.asarray(rr)
        for j in ST:
            out[f"red_res_{j}"] = rz[:, j-1]
        out["ratio12"] = ratio12.to_numpy()
        for s in ST:
            out[f"reduction_{s}"] = d[f"reduction_{s}"].to_numpy()
    return out


# ===========================================================================
# 3) 판정 — 유형별 규칙 + 보류
# ===========================================================================
def judge(feat: pd.DataFrame, stats: Mapping[str, Any] | str, apply_hold: bool = True) -> pd.DataFrame:
    """
    코일마다 유형·스탠드별 판정을 냅니다 (normal / watch / inspect / hold).

    규칙 (유형별 분석에서 정한 그대로):
      reduction  : red_t2 > 기준 이고 1번 z < −3, 2~5번 z > 0 → inspect / red_t2 > 기준만 → watch
      workroll   : wr_max > 3 → 최댓값 스탠드만 inspect
      bearing    : br_torque_cal_s > 그 스탠드 기준 → 그 스탠드 inspect
      electrical : el_power_ratio_s > 1.2 → 그 스탠드 inspect
    보류 (apply_hold=True):
      신규 제품·강종도 공통 초기 기준으로 판정. 입력 이상(input_ok = 0)만 네 유형 모두 hold.
    apply_hold=False면 보류 없이 강종 기준 등으로 계산한 '그림자 판정'을 냅니다 (기준선 자동 추가 때 정상 코일 고르기용).

    반환: KEYS + dec_reduction, dec_workroll_1~5, dec_bearing_1~5, dec_electrical_1~5 (+ score 컬럼)
    """
    S = _load(stats)
    out = feat[KEYS].copy()
    z = feat[[f"red_z_{s}" for s in ST]]
    known = feat["has_baseline"] == 1 if "has_baseline" in feat else feat["known_product"] == 1
    bad = feat["input_ok"] == 0 if "input_ok" in feat else pd.Series(False, index=feat.index)

    over = feat["red_t2"] > S["red_t2_thr"]
    shape = (z["red_z_1"] < -3) & (z.iloc[:, 1:] > 0).all(axis=1)
    red = np.where(over & shape, "inspect", np.where(over, "watch", "normal"))
    # Ridge 압하율은 미등록 제품에서도 내부 후보 선별 가능
    out["dec_reduction"] = red
    out["score_reduction"] = feat["red_t2"]

    wr = feat[[f"wr_force_cal_{s}" for s in ST]].to_numpy()
    wr_arg = wr.argmax(axis=1) + 1
    wr_alarm = feat["wr_max"] > S.get("wr_thr", 3.0)
    for s in ST:
        out[f"dec_workroll_{s}"] = np.where(wr_alarm & (wr_arg == s), "inspect", "normal")
        out[f"score_workroll_{s}"] = feat[f"wr_force_cal_{s}"]
        out[f"dec_bearing_{s}"] = np.where(feat[f"br_torque_cal_{s}"] > S["br_thr"][str(s)], "inspect", "normal")
        out[f"score_bearing_{s}"] = feat[f"br_torque_cal_{s}"]
        out[f"dec_electrical_{s}"] = np.where(feat[f"el_power_ratio_{s}"] > S.get("el_thr", 1.2), "inspect", "normal")
        out[f"score_electrical_{s}"] = feat[f"el_power_ratio_{s}"]

    if apply_hold:
        dec_cols = [c for c in out.columns if c.startswith("dec_")]
        for c in dec_cols:
            # 신규 제품·강종도 공통 초기 기준으로 판정한다. 입력 오류만 hold.
            out.loc[bad, c] = "hold"
    return out


def to_judgment_rows(feat: pd.DataFrame, dec: pd.DataFrame, stats: Mapping[str, Any] | str,
                     hold_mode: str = HOLD_MODE) -> pd.DataFrame:
    """
    판정을 ERD judgment 형식(한 행 = 코일 × 분야 × 스탠드)으로 바꿉니다.
    컬럼: data_id, row_num, coil_id, domain, stand(reduction은 빈칸), decision, score, threshold, features(JSON 글자)
    run_id·roll_id·judgment_id는 백엔드가 채웁니다 (작업롤 roll_id는 coil_stand에서 coil_id·stand로 찾음).
    hold_mode='skip'이면 보류 행은 빼고, 'emit'이면 decision='hold'로 넣습니다.
    """
    S = _load(stats)
    f = feat.reset_index(drop=True)
    dc = dec.reset_index(drop=True)
    common = {"known_product": f["known_product"], "has_baseline": f["has_baseline"],
              "input_ok": f["input_ok"], "baseline_version": f["baseline_version"]}
    parts = []

    def add(domain, stand, dec_col, score_col, thr, feat_cols):
        """분야·스탠드 하나의 판정 결과(결정·점수·근거 피처)를 판정 행으로 추가한다"""
        fx = f[feat_cols].round(6)
        js = [json.dumps({**{k: (None if pd.isna(v) else float(v)) for k, v in row.items()},
                          **{k: (common[k].iat[i].item() if hasattr(common[k].iat[i], "item") else common[k].iat[i])
                             for k in common}}, ensure_ascii=False)
              for i, row in enumerate(fx.to_dict("records"))]
        parts.append(pd.DataFrame({
            "data_id": f["data_id"], "row_num": f["row_num"], "coil_id": f["coil_id"],
            "domain": domain, "stand": stand, "decision": dc[dec_col], "score": dc[score_col],
            "threshold": thr, "features": js}))

    red_cols = [f"red_z_{s}" for s in ST] + ["red_t2", "red_dev", "red_ratio12_z"]
    add("reduction", pd.NA, "dec_reduction", "score_reduction", S["red_t2_thr"], red_cols)
    for s in ST:
        add("workroll", s, f"dec_workroll_{s}", f"score_workroll_{s}", S.get("wr_thr", 3.0),
            [f"wr_force_cal_{s}", "wr_max", "wr_max_prev"])
        add("bearing", s, f"dec_bearing_{s}", f"score_bearing_{s}", S["br_thr"][str(s)],
            [f"br_torque_cal_{s}", "br_max", "br_max_prev"])
        add("electrical", s, f"dec_electrical_{s}", f"score_electrical_{s}", S.get("el_thr", 1.2),
            [f"el_power_ratio_{s}", "el_max", "el_max_prev"])

    rows = pd.concat(parts, ignore_index=True)
    rows["stand"] = rows["stand"].astype("Int64")
    if hold_mode == "skip":
        rows = rows[rows["decision"] != "hold"]
    order = {d: i for i, d in enumerate(DOMAINS)}
    rows = rows.sort_values(["data_id", "row_num", "domain", "stand"],
                            key=lambda c: c.map(order) if c.name == "domain" else c, kind="stable")
    return rows.reset_index(drop=True)


# ===========================================================================
# 4) 정상 기준선 자동 추가 (처음 보는 제품만)
# ===========================================================================
def _trimmed_mean_std(x: np.ndarray) -> tuple[float, float, int]:
    """튀는 값을 잘라낸 평균·표준편차. 중앙값에서 TRIM_K × (1.4826 × MAD)보다 먼 값은 뺌."""
    x = x[np.isfinite(x)]
    med = np.median(x)
    mad = 1.4826 * np.median(np.abs(x - med))
    keep = x if mad == 0 else x[np.abs(x - med) <= TRIM_K * mad]
    return float(keep.mean()), float(keep.std(ddof=1)) if len(keep)>1 else 0.0, int(len(keep))


def reference_stats(stats: Mapping[str, Any] | str) -> dict:
    """자동 추가된 제품 기준을 뺀 '학습 기준선만의' 사본. 정상 코일 고르기에 씀 (자기 자신으로 거르는 악순환 방지)."""
    S = copy.deepcopy(_load(stats))
    auto = set(S.get("auto_products", {}))
    S["products"] = [p for p in S["products"] if p not in auto]
    for s in ST:
        for p in auto:
            S["red"][str(s)]["prod"].pop(p, None)
            S["wr"][str(s)]["prod"].pop(p, None)
            S["br"][str(s)]["prod"].pop(p, None)
    for p in auto:
        S["ratio12"]["prod"].pop(p, None)
    return S


def add_campaign(feat_res: pd.DataFrame, raw: pd.DataFrame, stats: Mapping[str, Any]) -> pd.DataFrame:
    """
    스탠드별 작업롤 캠페인 번호(롤 교체 뒤 몇 번째 롤 구간인지)를 붙입니다.
    롤 주행거리(work_roll_mileage_s)가 직전 코일보다 줄어들면 롤이 바뀐 것으로 봅니다.
    묶음을 넘어 이어지도록 data_id별 마지막 주행거리·캠페인 번호를 기준선(stats['last'])에서 이어받습니다.
    """
    f = feat_res.copy()
    r = raw.reset_index(drop=True)
    if "data_id" not in r.columns:
        r = r.assign(data_id=f["data_id"].to_numpy())
    if "row_num" not in r.columns:
        r = r.assign(row_num=f["row_num"].to_numpy())
    r = r.sort_values(["data_id", "row_num"], kind="stable").reset_index(drop=True)
    for s in ST:
        camp = np.zeros(len(r), dtype=int)
        for did, idx in r.groupby("data_id").groups.items():
            last = stats.get("last", {}).get(str(int(did)), {})
            mil = r.loc[idx, f"work_roll_mileage_{s}"].to_numpy(dtype=float)
            prev = np.r_[last.get("mileage", {}).get(str(s), np.inf), mil[:-1]]
            start = last.get("campaign", {}).get(str(s), 0)
            camp[np.asarray(idx)] = start + np.cumsum(mil < prev)
        f[f"campaign_{s}"] = camp
        f[f"mileage_{s}"] = r[f"work_roll_mileage_{s}"].to_numpy(dtype=float)
    return f


def update_baseline(feat_res: pd.DataFrame, shadow: pd.DataFrame, stats: Mapping[str, Any] | str
                    ) -> tuple[dict, list[dict]]:
    """
    이번 묶음을 보고 처음 보는 제품의 기준선을 자동으로 추가·갱신합니다. (원래 stats는 바꾸지 않고 새 dict 반환)

    feat_res : build_features(..., return_residuals=True) 결과 + add_campaign()으로 붙인 캠페인 번호
    shadow   : **학습 기준선만으로**(reference_stats) 계산한 보류 없는 판정. 정상 코일 고르기용
    반환     : (새 기준선, 이번에 일어난 변경 목록)

    정상 코일 고르기:
      - 그림자 판정(학습 기준선 + 강종 기준)에서 어느 유형·스탠드든 normal이 아니면 '경보 가능성' 코일
      - 경보 가능성 코일과 같은 data_id에서 앞뒤 EXCLUDE_AROUND_ALARM 코일 안에 있는 코일은 뺌
      - 가장 최근 EXCLUDE_AROUND_ALARM 코일은 뒤에 경보가 올 수 있어 다음 묶음까지 기다림
    """
    S = copy.deepcopy(_load(stats))
    events: list[dict] = []
    k = EXCLUDE_AROUND_ALARM
    f = feat_res.reset_index(drop=True)
    dec_cols = [c for c in shadow.columns if c.startswith("dec_")]
    flagged = (shadow.reset_index(drop=True)[dec_cols] != "normal").any(axis=1) | (f["input_ok"] == 0)

    # (1) 경보 가능성 코일 기록 (data_id별 최근 것만 보관)
    for did, g in f[flagged].groupby("data_id"):
        lst = S["flags"].setdefault(str(int(did)), [])
        lst.extend(int(x) for x in g["row_num"])
    for did, g in f.groupby("data_id"):
        last_row = int(g["row_num"].max())
        pass  # prune only after excluding candidates

    # (2) 기준선 없는 제품의 정상 후보 코일을 대기 목록에 추가
    cand = f[(f["has_baseline"] == 0) & ~flagged & (f["input_ok"] == 1)]
    S.setdefault("auto_grade", {})
    for p, gk in f.loc[f["has_baseline"] == 0, ["product_key", "grade_key"]].drop_duplicates().itertuples(index=False):
        S["auto_grade"][p] = gk
    for p, g in cand.groupby("product_key"):
        if S["auto_products"].get(p, {}).get("frozen"):
            continue
        buf = S["pending"].setdefault(p, [])
        buf.extend([[int(r.data_id), int(r.row_num)] + [float(getattr(r, c)) for c in _BUFFER_COLS]
                    for r in g.itertuples()])
    # 자동 추가된 뒤 아직 고정 전인 제품도 계속 모음 (이때는 보류가 아니므로 has_baseline = 1)
    grow = f[f["product_key"].isin([p for p, v in S["auto_products"].items() if not v.get("frozen")])
             & ~flagged & (f["input_ok"] == 1)]
    for p, g in grow.groupby("product_key"):
        buf = S["pending"].setdefault(p, [])
        buf.extend([[int(r.data_id), int(r.row_num)] + [float(getattr(r, c)) for c in _BUFFER_COLS]
                    for r in g.itertuples()])

    # (3) 경보 가능성 코일 앞뒤 k코일은 대기 목록에서 지움
    for p, buf in S["pending"].items():
        S["pending"][p] = [b for b in buf
                           if not any(abs(b[1] - fr) <= k for fr in S["flags"].get(str(b[0]), []))]

    for did, g in f.groupby("data_id"):
        key = str(int(did))
        S["flags"][key] = [r for r in S["flags"].get(key, []) if r >= int(g["row_num"].max()) - 10*k]

    # (4) 쓸 수 있는 코일 수가 기준(30·60·100·200)을 넘으면 기준선 계산
    last_rows = {str(int(did)): int(g["row_num"].max()) for did, g in f.groupby("data_id")}
    for p, buf in list(S["pending"].items()):
        ready = [b for b in buf if b[1] <= max(last_rows.get(str(b[0]), S["last"].get(str(b[0]), {}).get("row_num", -1)),
                                               S["last"].get(str(b[0]), {}).get("row_num", -1)) - k]
        info = S["auto_products"].get(p, {"n_used": 0})
        if not ready:
            continue
        V = np.array([b[2:] for b in ready], dtype=float)
        # 압하율이 튀는 코일은 코일 전체를 뺌 (내부 선별에서 놓친 이상 가능성 완화)
        red_block = V[:, :6]                                   # 압하율 잔차 Z 5개 + 비율 잔차 Z
        med = np.median(red_block, axis=0)
        mad = 1.4826 * np.median(np.abs(red_block - med), axis=0)
        mad[mad == 0] = np.inf
        keep = (np.abs(red_block - med) <= TRIM_K * mad).all(axis=1)
        ready = [b for b, k_ in zip(ready, keep) if k_]
        V = V[keep]
        col = {c: V[:, i] for i, c in enumerate(_BUFFER_COLS)}
        n_camp = min(len({(b[0], int(v)) for b, v in zip(ready, col[f"campaign_{s}"])}) for s in ST)
        if info["n_used"] == 0 and n_camp < MIN_CAMPAIGNS:
            continue                       # 아직 롤 교체 구간이 부족 → 계속 보류
        targets = [t for t in AUTO_REFRESH_AT if t > info["n_used"] and len(ready) >= t]
        retry_fresh = bool(info.get("fresh_missing"))      # 작업롤 기준선만 아직 없는 제품은 묶음마다 다시 시도
        if not targets and not retry_fresh:
            continue
        # 모든 보정값이 충분한 유효 후보에서 계산된 경우에만 원자적으로 등록
        tables = [(S["red"][str(j)], f"red_res_{j}") for j in ST]
        tables += [(S["ratio12"], "red_ratio_res")]
        tables += [(S[name][str(j)], f"{name}_res_{j}") for name in ("wr", "br") for j in ST]
        updates, skipped = [], 0
        for table, key in tables:
            vals = col[key]
            fresh_tab = key.startswith(FRESH_TABLES)
            if fresh_tab:              # 작업롤(·베어링): 롤 교체 직후 코일만
                fm = {int(k_): float(v_) for k_, v_ in S.get("fresh_mileage", {}).items()} or FRESH_MILEAGE   # 기준선 JSON 값이 우선
                s_ = int(key.rsplit("_", 1)[1])
                if FRESH_MODE == "coil":                  # 코일 단위: 모든 스탠드 롤이 교체 직후
                    ok_ = np.all([col[f"mileage_{j}"] <= fm[j] for j in ST], axis=0)
                else:                                     # 스탠드 단위: 그 스탠드 롤만 봄
                    ok_ = col[f"mileage_{s_}"] <= fm[s_]
                vals = vals[ok_]
            m, sd, n = _trimmed_mean_std(vals)
            g = table["grade"].get(S["auto_grade"].get(p, ""))
            sd = max(sd, g[1] if g is not None else 1.0, 1e-8)
            if n < MIN_COILS or not np.isfinite([m, sd]).all():
                if fresh_tab:          # 교체 직후 코일이 아직 부족 → 작업롤은 강종 기준선 유지, 나머지 기준선은 먼저 등록
                    skipped += 1
                    continue
                break
            updates.append((table, [m, sd, n]))
        if len(updates) + skipped != len(tables):
            continue
        if not targets and skipped:   # 재시도인데 아직도 부족 → 바꾸지 않음
            continue
        for table, value in updates:
            table["prod"][p] = value
        if p not in S["products"]:
            S["products"].append(p)
        ver_no = int(S["baseline_version"].rsplit(".b", 1)[1]) + 1
        S["baseline_version"] = f"{FEATURE_VERSION}.b{ver_no}"
        frozen = len(ready) >= AUTO_REFRESH_AT[-1] and skipped == 0   # 작업롤 기준선까지 생겨야 고정
        S["auto_products"][p] = {"n_used": len(ready), "n_campaigns": n_camp, "fresh_missing": skipped > 0,
                                 "baseline_version": S["baseline_version"], "frozen": frozen,
                                 "first_row": [ready[0][0], ready[0][1]], "last_row": [ready[-1][0], ready[-1][1]]}
        # 기준선은 현재 코일 판정이 끝난 뒤 생성되며, 다음 코일부터 적용한다.
        generated_at = [
            [int(did), int(g["row_num"].max())]
            for did, g in f.groupby("data_id")
        ]
        effective_from = [
            [did, row_num + 1] for did, row_num in generated_at
        ]
        ev = {"event": "baseline_added" if info["n_used"] == 0 else "baseline_refreshed",
              "product": p, "n_used": len(ready), "n_campaigns": n_camp,
              "baseline_version": S["baseline_version"], "frozen": frozen,
              "up_to": [ready[-1][0], ready[-1][1]],
              "generated_at": generated_at,
              "effective_from": effective_from}
        events.append(ev)
        S["history"].append(ev)
        if frozen:
            S["pending"].pop(p, None)
        else:   # 계산에 쓴 코일은 남겨 둠 (다음 갱신은 누적으로 계산)
            pass
    return S, events


# ===========================================================================
# 5) 드리프트 점검 — 학습 때 있던 제품 (경고만, 기준선은 안 바꿈)
# ===========================================================================
def check_drift(feat: pd.DataFrame, shadow: pd.DataFrame, stats: Mapping[str, Any] | str) -> dict:
    """
    정답 없이 이번 묶음의 상태를 점검합니다.
      - unknown_rate     : 기준선 없는 제품 코일 비율
      - wr/br 잔차 중앙값 : 학습 제품의 '경보 없는' 코일에서 0 근처여야 정상 (±DRIFT_MEDIAN_LIMIT 넘으면 경고)
      - alarm_per_1000   : 유형별 inspect 코일 수 (1,000코일당)
    """
    S = _load(stats)
    f = feat.reset_index(drop=True)
    sh = shadow.reset_index(drop=True)
    dec_cols = [c for c in sh.columns if c.startswith("dec_")]
    quiet = ~(sh[dec_cols] != "normal").any(axis=1)
    base = f[f["product_key"].isin(set(S["train_products"])) & quiet & (f["input_ok"] == 1)]
    rep: dict[str, Any] = {"n_coils": int(len(f)), "unknown_rate": float((f["has_baseline"] == 0).mean()),
                           "n_train_product_quiet": int(len(base)), "warnings": []}
    for name in ["red_z", "wr_force_cal", "br_torque_cal"]:
        meds = {s: float(base[f"{name}_{s}"].median()) for s in ST} if len(base) else {}
        rep[f"{name}_median"] = meds
        if len(base) >= DRIFT_MIN_COILS:
            for s, v in meds.items():
                if abs(v) > DRIFT_MEDIAN_LIMIT:
                    rep["warnings"].append(f"{name}_{s} 중앙값 {v:.2f} (학습 제품 정상 코일 기준 ±{DRIFT_MEDIAN_LIMIT} 초과)")
    for d in DOMAINS:
        cols = [c for c in dec_cols if c.startswith(f"dec_{d}")]
        rep[f"{d}_inspect_per_1000"] = float((sh[cols] == "inspect").any(axis=1).mean() * 1000) if len(sh) else 0.0
    return rep


# ===========================================================================
# 6) 한 번에 실행 — 새 코일 묶음 처리 (운영용)
# ===========================================================================
def process_batch(raw: pd.DataFrame, stats: Mapping[str, Any] | str, data_id: Optional[int] = None,
                  hold_mode: str = HOLD_MODE, models: Optional[Mapping[str, Any]] = None,
                  thresholds: Optional[Mapping[str, float]] = None) -> dict:
    """
    새 코일 묶음 → 피처 30개 → 판정 → 기준선 자동 추가 → 결과 반환.

    반환 dict:
      features  : 키 + 피처 30개 + 참고 컬럼 (모델 입력·저장용)
      decisions : 코일 단위 판정 (보류 포함)
      judgments : ERD judgment 형식 행
      stats     : **새 기준선** — 반드시 저장해 다음 묶음에 넘기세요
      events    : 기준선 추가·갱신 기록
      drift     : check_drift 결과
    주의: 판정은 이 묶음을 처리하기 **전** 기준선으로 냅니다. 기준선이 추가되면 다음 묶음부터 적용됩니다.
    """
    S = _load(stats)
    raw = raw.copy()
    if "data_id" not in raw:
        if data_id is None: raise ValueError("data_id 필요")
        raw["data_id"] = data_id
    if "row_num" not in raw:
        raw["row_num"] = raw.groupby("data_id").cumcount() + raw["data_id"].map(lambda d: S.get("last", {}).get(str(int(d)), {}).get("row_num", -1)+1)
    if raw.empty or raw.duplicated(["data_id", "row_num"]).any(): raise ValueError("빈 배치 또는 중복 코일")
    for did, g in raw.groupby("data_id"):
        last = S.get("last", {}).get(str(int(did)), {})
        if g.row_num.min() <= last.get("row_num", -1): raise ValueError("이미 처리된 row_num")
    prev = {k: v for k, v in S.get("last", {}).items()}
    feat = build_features(raw, S, prev_max=prev or None, data_id=data_id, return_residuals=True)
    # 바로 앞 코일이 이어지는지 확인 (끊겼으면 직전 값 대신 자기 값)
    for did, g in feat.groupby("data_id"):
        last = S.get("last", {}).get(str(int(did)))
        if last is not None and int(g["row_num"].min()) != last["row_num"] + 1:
            i = g.index[0]
            for c in ["wr_max", "br_max", "el_max"]:
                feat.at[i, f"{c}_prev"] = feat.at[i, c]

    dec = judge(feat, S, apply_hold=True)
    ml_result = predict_ml(feat, models, thresholds) if models is not None and thresholds is not None else None
    rows = to_judgment_rows(feat, dec, S, hold_mode=hold_mode)
    # 정상 코일 고르기는 기존 ML 4종 모두 정상인 코일만 허용
    ref = reference_stats(S)
    ref_feat = build_features(raw, ref, prev_max=prev or None, data_id=data_id)
    if models is not None and thresholds is not None:
        # 기준선 후보는 규칙 판정이 아니라 ML 4종 모두 정상인 코일만 허용
        ml = predict_ml(ref_feat, models, thresholds)
        shadow = ref_feat[KEYS].copy()
        shadow["dec_reduction"] = np.where(ml["reduction_pred"].eq(0), "normal", "inspect")
        for s in ST:
            for domain in ("workroll", "bearing", "electrical"):
                shadow[f"dec_{domain}_{s}"] = np.where(ml[f"{domain.replace('electrical','electric')}_pred"].eq(0), "normal", "inspect")
    else:
        raise ValueError("기준선 자동 추가에는 models와 thresholds가 필수입니다. ML 4종 정상 코일만 후보로 누적합니다.")
    drift = check_drift(feat, shadow, S)
    feat = add_campaign(feat, raw, S)
    S2, events = update_baseline(feat, shadow, S)
    for did, g in feat.groupby("data_id"):
        r = g.loc[g["row_num"].idxmax()]
        S2["last"][str(int(did))] = {
            "row_num": int(r["row_num"]), "wr_max": float(r["wr_max"]),
            "br_max": float(r["br_max"]), "el_max": float(r["el_max"]),
            "mileage": {str(s): float(r[f"mileage_{s}"]) for s in ST},
            "campaign": {str(s): int(r[f"campaign_{s}"]) for s in ST}}
    keep = KEYS + FEATURES + ["product_key", "grade_key", "input_ok", "has_baseline", "baseline_version"]
    return {"features": feat[keep], "decisions": dec, "ml_predictions": ml_result,
            "judgments": rows, "judgment_source": "statistical_rules_not_ml", "stats": S2,
            "events": events, "drift": drift}


def predict_ml(features, models, thresholds):
    """기존 학습 모델 dict(reduction,workroll,bearing,electric) 사용. 코일 단위 결과.
    reduction은 기존 multi-output RF의 첫 번째 출력. 보류는 Prediction=-1.
    """
    out = features[KEYS].copy()
    for typ in ("reduction", "workroll", "bearing", "electric"):
        valid = features["input_ok"].eq(1) & np.isfinite(features[FEATURES]).all(axis=1)
        p = np.full(len(features), np.nan)
        if valid.any():
            model = models[typ]
            prob = model.predict_proba(features.loc[valid, FEATURES])
            classes = model.classes_
            if isinstance(prob, list):
                # 압하율 MultiOutputClassifier: 첫 번째 출력 y_reduction 사용
                idx = 0
                prob, classes = prob[idx], classes[idx]
            p[valid.to_numpy()] = prob[:, np.flatnonzero(np.asarray(classes)==1)[0]]
        out[f"{typ}_prob"] = p
        out[f"{typ}_pred"] = np.where(np.isfinite(p), (p >= thresholds[typ]).astype(int), -1)
    return out


# ===========================================================================
# 7) ERD 측정 테이블(coil + coil_stand) → 한 줄짜리 코일 표
# ===========================================================================
# [가정] 물리 ERD를 보지 못해 원본 CSV 이름을 그대로 썼습니다. 실제 컬럼 이름이 다르면 여기만 고치세요.
COIL_COLS = SPEC + ["tension_0"]          # coil(+product)에서 가져올 값
STAND_COLS = ["work_roll_diam", "work_roll_mileage", "reduction", "tension",
              "roll_speed", "force", "torque", "gap", "motor_power"]   # coil_stand 측정값 9개


def wide_from_long(coil: pd.DataFrame, coil_stand: pd.DataFrame) -> pd.DataFrame:
    """
    coil 표(코일 1행, data_id·row_num·coil_id + COIL_COLS)와
    coil_stand 표(코일×스탠드 5행, coil_id·stand + STAND_COLS)를 합쳐 build_features 입력 모양으로 만듭니다.
    """
    w = coil_stand.pivot(index="coil_id", columns="stand", values=STAND_COLS)
    w.columns = [f"{c}_{int(s)}" for c, s in w.columns]
    out = coil[["data_id", "row_num", "coil_id"] + COIL_COLS].merge(w, left_on="coil_id", right_index=True, how="inner")
    return out.sort_values(["data_id", "row_num"]).reset_index(drop=True)


# ===========================================================================
# 8) PostgreSQL 연동 — 기준선 저장 (테이블은 ERD에 없음, 백엔드와 합의 필요)
# ===========================================================================
BASELINE_TABLE = "tcm.feature_baseline"   # [제안] ERD v0.7에 없는 테이블

BASELINE_DDL = f"""
-- [제안] 정상 기준선 저장 테이블. 판정 1묶음마다 새 행이 아니라 최신 1행만 덮어씀.
CREATE TABLE IF NOT EXISTS {BASELINE_TABLE} (
    baseline_id      BIGSERIAL PRIMARY KEY,
    feature_version  TEXT        NOT NULL,
    baseline_version TEXT        NOT NULL,
    stats            JSONB       NOT NULL,
    is_active        BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 활성 기준선은 1개만
CREATE UNIQUE INDEX IF NOT EXISTS feature_baseline_one_active ON {BASELINE_TABLE} (is_active) WHERE is_active;
"""


def load_baseline(conn) -> dict:
    """활성 기준선을 읽어 옵니다."""
    with conn.cursor() as cur:
        cur.execute(f"SELECT stats FROM {BASELINE_TABLE} WHERE is_active")
        row = cur.fetchone()
    if row is None:
        raise LookupError("활성 기준선이 없습니다. fit_stats → save_baseline 먼저 실행")
    return row[0] if isinstance(row[0], dict) else json.loads(row[0])


def save_baseline(conn, stats: Mapping[str, Any]) -> None:
    """
    새 기준선을 저장합니다.
    - baseline_version이 그대로면(자동 추가 없음) 활성 행의 stats만 덮어씀 (대기 코일·마지막 코일 값 갱신)
    - baseline_version이 바뀌었으면 이전 행은 비활성으로 남기고 새 행을 추가 (기준선 이력 보존)
    """
    with conn.cursor() as cur:
        cur.execute(f"SELECT baseline_id, baseline_version FROM {BASELINE_TABLE} WHERE is_active FOR UPDATE")
        row = cur.fetchone()
        if row and row[1] == stats["baseline_version"]:
            cur.execute(f"UPDATE {BASELINE_TABLE} SET stats = %s::jsonb WHERE baseline_id = %s",
                        (json.dumps(stats, ensure_ascii=False), row[0]))
        else:
            if row:
                cur.execute(f"UPDATE {BASELINE_TABLE} SET is_active = FALSE WHERE baseline_id = %s", (row[0],))
            cur.execute(f"INSERT INTO {BASELINE_TABLE} (feature_version, baseline_version, stats) "
                        f"VALUES (%s, %s, %s::jsonb)",
                        (stats["feature_version"], stats["baseline_version"], json.dumps(stats, ensure_ascii=False)))
    conn.commit()


def run_once(conn, raw: pd.DataFrame, data_id: Optional[int] = None) -> dict:
    """
    운영용 한 번 실행: DB 기준선 읽기 → process_batch → 새 기준선 저장 → 결과 반환.
    판정 행(result['judgments'])을 judgment 표에 넣는 일은 run_id가 필요해 백엔드 적재 코드가 맡습니다.
    """
    stats = load_baseline(conn)
    result = process_batch(raw, stats, data_id=data_id)
    save_baseline(conn, result["stats"])
    return result


# ===========================================================================
# 9) 명령줄 실행
# ===========================================================================
if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser(description="TCM 파생변수 30개 + 판정 + 기준선 자동 추가")
    sub = p.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("fit", help="학습 기준선 만들기 → JSON")
    a.add_argument("--csv", nargs="+", required=True, help="파일번호=경로[:앞N행] 예) 3=d3.csv 5=d5.csv:2000")
    a.add_argument("--out", default="feature_baseline.json")
    a.add_argument("--t2-stands", type=int, choices=[4,5], default=5)

    b = sub.add_parser("run", help="원본 CSV를 묶음 단위로 처리 (실시간 흉내)")
    b.add_argument("--csv", required=True)
    b.add_argument("--data-id", type=int, required=True)
    b.add_argument("--stats", default="feature_baseline.json")
    b.add_argument("--batch", type=int, default=100)
    b.add_argument("--out-prefix", default="run")

    args = p.parse_args()
    if args.cmd == "fit":
        parts = []
        for spec in args.csv:
            fid, path = spec.split("=", 1)
            limit = None
            if ":" in path and path.rsplit(":", 1)[1].isdigit():
                path, limit = path.rsplit(":", 1)
            t = pd.read_csv(path)
            t = t.iloc[: int(limit)] if limit else t
            t["data_id"] = int(fid)
            t["row_num"] = np.arange(len(t))
            parts.append(t)
        train = pd.concat(parts, ignore_index=True)
        anom = [c for c in train.columns if c.startswith("Anomaly")]
        if not anom: raise ValueError("fit CSV에 이상 라벨 필요")
        y = train[anom].apply(lambda c: c.astype(str).str.strip().str.lower().map({"true":1,"false":0,"1":1,"0":0,"1.0":1,"0.0":0}))
        if y.isna().any().any(): raise ValueError("이상 라벨 값 확인")
        normal = train[y.sum(axis=1) == 0].drop(columns=anom)
        stats = fit_stats(normal, t2_stands=args.t2_stands)
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(stats, fh, ensure_ascii=False, allow_nan=False)
        print(f"저장: {args.out}  (학습 정상 코일 {len(normal):,}개, 제품 {len(stats['products'])}종)")
    else:
        with open(args.stats, encoding="utf-8") as fh:
            stats = json.load(fh)
        raw = pd.read_csv(args.csv)
        raw = raw.drop(columns=[c for c in raw.columns if c.startswith("Anomaly")])
        raw["data_id"] = args.data_id
        raw["row_num"] = np.arange(len(raw))
        feats, judg, evs = [], [], []
        for i in range(0, len(raw), args.batch):
            r = process_batch(raw.iloc[i:i + args.batch], stats)
            stats = r["stats"]
            feats.append(r["features"]); judg.append(r["judgments"]); evs += r["events"]
        pd.concat(feats).to_csv(f"{args.out_prefix}_features.csv", index=False)
        pd.concat(judg).to_csv(f"{args.out_prefix}_judgments.csv", index=False)
        with open(f"{args.out_prefix}_baseline.json", "w", encoding="utf-8") as fh:
            json.dump(stats, fh, ensure_ascii=False, allow_nan=False)
        for e in evs:
            print(e)
        print("완료")
