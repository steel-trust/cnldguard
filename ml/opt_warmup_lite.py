"""최적화 실험 3: 서버에서 바로 할 수 있는 '가벼운' 새 제품 등록이 실험 2의 stats만큼 되나

실험 2의 stats는 정상 기준 전체(Ridge 회귀 포함)를 학습 데이터 + 새 제품 200코일로 다시 만들었다.
서버(판정기)에는 학습 데이터·라벨이 없어서 그렇게 할 수 없다. 서버에서 가능한 것은:
  lite: Ridge 회귀는 그대로 두고, 새 제품 처음 200코일의 잔차 평균·표준편차만 '제품 보정'에 추가
        (작업롤 압연력·베어링 토크, 스탠드별). 라벨 안 씀, 모델 재학습 없음
규칙(고정): 실험 2와 같은 채점 코일(새 제품마다 200코일 이후)에서
            놓침 합계 <= base 이고 정상 1000코일당 오경보 <= 2.0 이면 채택 -> 판정기용 새 피처 세트로 구현

실행 (맥): docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/opt_warmup_lite.py
결과: models/opt/warmup_lite.json
"""
import gc
import json

import joblib
import numpy as np
import pandas as pd

import clean_v2 as cv
from clean_v2 import fb
from opt_product_cv import K, OUT, product_folds
from opt_warmup import N


def register_products(S, df):
    """df(새 제품 첫 N코일)의 잔차 통계를 S의 제품 보정 표에 추가한 새 S."""
    S2 = dict(S)
    for name, y_col, with_force in [("wr", "force", False), ("br", "torque", True)]:
        for s in fb.ST:
            st = dict(S[f"{name}_{s}"])
            e = np.log(df[f"{y_col}_{s}"]) - st["model"].predict(fb.X_of(df, s, with_force))
            res = (e - st["e_mean"]) / st["e_std"]
            new = fb.group_stats(res, df["product"])
            st["prod"] = pd.concat([st["prod"].drop(index=new.index, errors="ignore"), new])
            S2[f"{name}_{s}"] = st
    return S2


def main():
    """판정기에서 바로 할 수 있는 가벼운 새 제품 등록(lite)을 실험 2와 비교한다 (실험 3)"""
    if cv.sha256(cv.PKL) != cv.PKL_SHA:
        raise SystemExit("v2 pkl sha256 불일치")
    proto = joblib.load(cv.PKL)["models"]
    raw = pd.concat([cv.load(3), cv.load(4)], ignore_index=True)
    labels = fb.make_labels(raw)
    common = fb.add_common(raw.drop(columns=fb.ANOMALY_COLUMNS))
    normal = labels.n_labels.eq(0).to_numpy()
    fold = product_folds(common)
    order = common.groupby("product").cumcount().to_numpy()
    warm_all, post_all = order < N, order >= N
    oof = {m: {t: np.full(len(raw), np.nan) for t in fb.TYPES} for m in ["base", "lite"]}
    scored = np.zeros(len(raw), bool)
    for k in range(K):
        hold = fold == k
        train, warm, post = ~hold, hold & warm_all, hold & post_all
        scored |= post
        S = fb.fit_stats(common[train & normal])
        X, Y = cv.features([raw], S)
        models = cv.fit_models(proto, X[train], Y[train])          # 모델은 하나 (lite는 재학습 없음)
        p = cv.probs(models, X[post])
        for t in fb.TYPES:
            oof["base"][t][post] = p[t]
        S2 = register_products(S, common[warm])
        X2, _ = cv.features([raw], S2)
        p2 = cv.probs(models, X2[post])
        for t in fb.TYPES:
            oof["lite"][t][post] = p2[t]
        del S, S2, X, X2, Y, models
        gc.collect()
        print(f"  묶음 {k + 1}/{K} 완료")
    Ys = labels[scored].reset_index(drop=True)
    res = {m: cv.score({t: v[scored] for t, v in oof[m].items()}, Ys, {t: 0.5 for t in fb.TYPES}) for m in oof}
    for m in res:
        t = res[m]["total"]
        print(f"■ {m:5s}: 놓침 {t['FN']} 오경보 {t['FP']} 정상1000당 {t['normal_alarm_per_1000']}  "
              + " ".join(f"{x}({res[m][x]['FN']}/{res[m][x]['FP']})" for x in fb.TYPES))
    b, l = res["base"]["total"], res["lite"]["total"]
    adopt = bool(l["FN"] <= b["FN"] and l["normal_alarm_per_1000"] <= 2.0)
    json.dump({"N": N, "rule": "adopt lite if FN <= base and alarm/1000 <= 2.0 on coils after first N",
               "results": res, "adopt_lite": adopt}, open(OUT / "warmup_lite.json", "w"), ensure_ascii=False, indent=1)
    print(f"■ lite 채택: {'예' if adopt else '아니오'}")


if __name__ == "__main__":
    main()
