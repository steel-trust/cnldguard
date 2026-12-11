"""데이터팀 alpha 변경(wr_force_cal_5: Ridge alpha 1 -> 0)을 파일 5 없이 검증한다.

파일 3·4 안에서 5겹 교차검증(clean_v2.py와 같은 조각)으로 세 설정을 비교. 경보선은 데이터팀과 같은 0.5.
  A  v2 그대로 (모든 스탠드 alpha 1)
  B  데이터팀 변경 (5번 스탠드만 alpha 0)
  C  작업롤 5개 스탠드 모두 alpha 0 (5번만 특별한지 보기 위한 대조군)
파일 5는 읽지도 않는다.

실행: docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/cv_alpha.py
"""
import json

import numpy as np
import pandas as pd
from sklearn.linear_model import LinearRegression, Ridge
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

import clean_v2 as cv
from clean_v2 import fb

CONFIGS = {"A_v2(alpha1)": {}, "B_데이터팀(S5만_alpha0)": {5: 0.0},
           "C_대조(S1~5_alpha0)": {s: 0.0 for s in fb.ST}}


def fit_stats_alpha(df, alphas):
    """fb.fit_stats 뒤에 작업롤 지정 스탠드만 같은 방식으로 다시 적합 (빌더 코드 그대로, 회귀만 교체)."""
    S = fb.fit_stats(df)
    for s, a in alphas.items():
        X, y = fb.X_of(df, s, False), np.log(df[f"force_{s}"])
        reg = LinearRegression() if a == 0 else Ridge(alpha=a)
        model = make_pipeline(StandardScaler(), reg).fit(X, y)
        e = y - model.predict(X)
        res = (e - e.mean()) / e.std()
        S[f"wr_{s}"] = dict(model=model, e_mean=e.mean(), e_std=e.std(),
                            prod=fb.group_stats(res, df["product"]), grade=fb.group_stats(res, df["grade"]))
    return S


def main():
    """파일 3·4 5겹 교차검증으로 alpha 설정 A·B·C의 놓침·오경보를 비교해 출력한다 (파일 5는 읽지 않음)"""
    import joblib
    if cv.sha256(cv.PKL) != cv.PKL_SHA:
        raise SystemExit("v2 pkl sha256 불일치")
    proto = joblib.load(cv.PKL)["models"]
    r3, r4 = cv.load(3), cv.load(4)
    r34 = pd.concat([r3, r4], ignore_index=True)
    l34 = fb.make_labels(r34).reset_index(drop=True)
    c34 = fb.add_common(r34.drop(columns=fb.ANOMALY_COLUMNS))
    n_by = r34.groupby("data_id")["row_num"].transform("size")
    fold = (r34["row_num"] * cv.K // n_by).to_numpy()
    half = {t: 0.5 for t in fb.TYPES}
    out = {}
    for name, alphas in CONFIGS.items():
        oof = {t: np.zeros(len(r34)) for t in fb.TYPES}
        for k in range(cv.K):
            hold = fold == k
            S = fit_stats_alpha(c34[(~hold) & l34.n_labels.eq(0).to_numpy()], alphas)
            Xk, Yk = cv.features([r3, r4], S)
            mk = cv.fit_models(proto, Xk[~hold], Yk[~hold])
            pk = cv.probs(mk, Xk[hold])
            for t in fb.TYPES:
                oof[t][hold] = pk[t]
        r = cv.score(oof, l34, half)
        out[name] = r
        print(f"■ {name}  (파일 3·4 교차검증, 경보선 0.5)")
        for t in fb.TYPES:
            print(f"  {t:9s} 놓침 {r[t]['FN']:3d} 오경보 {r[t]['FP']:3d} 재현율 {r[t]['recall']:.4f}")
        tot = r["total"]
        kpi = "충족" if tot["normal_alarm_per_1000"] <= cv.FP_LIMIT else "미충족"
        print(f"  합계 놓침 {tot['FN']} 오경보 {tot['FP']} | 정상1000당 {tot['normal_alarm_per_1000']} -> KPI {kpi}")
    cv.OUT.parent.joinpath("diag").mkdir(parents=True, exist_ok=True)
    json.dump(out, open(cv.OUT.parent / "diag" / "cv_alpha.json", "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
