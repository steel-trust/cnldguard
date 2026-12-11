"""최적화 실험 2: 새 제품이 들어온 뒤 '처음 N코일'을 보고 나면 얼마나 나아지나 (파일 3·4, 제품 단위)

실험 1 결론: 처음 보는 제품에서 오경보가 KPI의 약 10배 (작업롤이 94%). 보정 방식이 아니라 새 제품 자체가 문제.
그래서 새 제품을 빨리 받아들이는 두 방법을 비교한다. 규칙은 돌리기 전에 고정.

  base : 지금 그대로 (새 제품을 받아들이지 않음)
  stats: 새 제품 처음 N코일을 '정상으로 가정'하고 정상 기준(제품 보정)에만 넣음. 정답 라벨 안 씀
         (현장에서 라벨 없이 바로 할 수 있는 방법. 위험: 그 사이 이상이 섞이면 기준에 흡수)
  ct   : 처음 N코일을 정답 라벨과 함께 재학습에 넣음 (주간 재학습과 같은 방식, 라벨이 들어와야 가능)
채점: 각 새 제품의 N코일 이후만 (세 방법 모두 같은 코일). 경보선 0.5.
선정: 놓침 합계가 base보다 늘지 않으면서 정상 1000코일당 오경보가 가장 낮은 방법. N = 200 고정.

실행 (맥): docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/opt_warmup.py
결과: models/opt/warmup.json
"""
import gc
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

import clean_v2 as cv
from clean_v2 import fb
from opt_product_cv import K, OUT, product_folds

N = 200
METHODS = ["base", "stats", "ct"]


def main():
    """새 제품 처음 N코일을 정상으로 가정해 받아들이는 방법들을 제품 단위로 비교한다 (실험 2)"""
    if cv.sha256(cv.PKL) != cv.PKL_SHA:
        raise SystemExit("v2 pkl sha256 불일치")
    proto = joblib.load(cv.PKL)["models"]
    raw = pd.concat([cv.load(3), cv.load(4)], ignore_index=True)
    labels = fb.make_labels(raw)
    common = fb.add_common(raw.drop(columns=fb.ANOMALY_COLUMNS))
    normal = labels.n_labels.eq(0).to_numpy()
    fold = product_folds(common)
    # 제품마다 시간순 처음 N코일 = 받아들이는 구간, 그 뒤 = 채점
    order = common.groupby("product").cumcount().to_numpy()   # raw는 파일·행 순서 = 시간순
    warm_all, post_all = order < N, order >= N
    oof = {m: {t: np.full(len(raw), np.nan) for t in fb.TYPES} for m in METHODS}
    scored = np.zeros(len(raw), bool)
    for k in range(K):
        hold = fold == k
        train, warm, post = ~hold, hold & warm_all, hold & post_all
        scored |= post
        plan = {
            "base": (train & normal, train),
            "stats": ((train & normal) | warm, train),          # 기준에만 넣음 (라벨 안 봄)
            "ct": ((train | warm) & normal, train | warm),       # 라벨과 함께 재학습
        }
        for m, (stat_rows, fit_rows) in plan.items():
            S = fb.fit_stats(common[stat_rows])
            X, Y = cv.features([raw], S)
            models = cv.fit_models(proto, X[fit_rows], Y[fit_rows])
            p = cv.probs(models, X[post])
            for t in fb.TYPES:
                oof[m][t][post] = p[t]
            del S, X, Y, models
            gc.collect()
        print(f"  묶음 {k + 1}/{K} 완료 (새 제품 {common.loc[hold, 'product'].nunique()}종, 채점 {post.sum()}코일)")
    Ys = labels[scored].reset_index(drop=True)
    res = {m: cv.score({t: v[scored] for t, v in oof[m].items()}, Ys, {t: 0.5 for t in fb.TYPES}) for m in METHODS}
    for m in METHODS:
        t = res[m]["total"]
        print(f"■ {m:5s}: 놓침 {t['FN']} 오경보 {t['FP']} 정상1000당 {t['normal_alarm_per_1000']}  "
              + " ".join(f"{x}({res[m][x]['FN']}/{res[m][x]['FP']})" for x in fb.TYPES))
    base_fn = res["base"]["total"]["FN"]
    ok = [m for m in METHODS if res[m]["total"]["FN"] <= base_fn]
    pick = min(ok, key=lambda m: res[m]["total"]["normal_alarm_per_1000"])
    OUT.mkdir(parents=True, exist_ok=True)
    json.dump({"N": N, "rule": "score coils after first N per new product; pick lowest alarm/1000 with FN <= base",
               "scored_coils": int(scored.sum()), "results": res, "pick": pick},
              open(OUT / "warmup.json", "w"), ensure_ascii=False, indent=1)
    print(f"■ 선정: {pick}  (채점 코일 {scored.sum()}, 새 제품마다 처음 {N}코일 이후)")


if __name__ == "__main__":
    main()
