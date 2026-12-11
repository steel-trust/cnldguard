"""모델 최적화 실험: 파일 3·4 안에서 '제품 단위' 교차검증 (파일 5는 보지 않는다)

왜 제품 단위인가
  파일 5는 학습에 없던 새 제품 5종뿐이다. 기존 교차검증(clean_v2)은 시간 토막으로 나눠서 같은 제품이
  학습·검증에 모두 들어가 새 제품 상황을 재현하지 못했다. 여기서는 제품을 통째로 빼서 검증한다.

비교하는 설정 (미리 정함, 결과를 보고 설정을 추가·수정하지 않는다)
  base   : 지금 v10 그대로 (작업롤·베어링 잔차를 '제품' 평균으로 보정, 없으면 강종)
  grade  : 보정을 '강종'으로만. 학습 때도 새 제품과 같은 조건(제품 보정 없음)으로 피처를 만든다
           -> 학습(제품 보정)과 실제(새 제품=강종 보정)의 피처 차이를 없애는 가설
선정 규칙: 제품 교차검증에서 놓침 합계가 base보다 늘지 않으면서 정상 1000코일당 오경보가 더 낮은 설정
           (둘 다 못 넘으면 base 유지). 고른 설정만 --final 로 파일 3·4 전체 학습 -> 파일 5를 한 번 채점

실행 (맥, 저장소 폴더):
  docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/opt_product_cv.py
  docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/opt_product_cv.py --final grade
결과: models/opt/product_cv.json, (--final) models/v14/{model.pkl, metrics.json}
"""
import argparse
import gc
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

import clean_v2 as cv
from clean_v2 import fb

OUT = Path("/srv/coldguard/models/opt")
V14 = Path("/srv/coldguard/models/v14")
K = 5
CONFIGS = ["base", "grade"]
_orig_calibrate = fb.calibrate


def use(config):
    """피처 보정 방식 바꾸기 (원본 함수는 그대로 두고 감싼다)."""
    if config == "base":
        fb.calibrate = _orig_calibrate
    elif config == "grade":
        def grade_only(res, df, st):
            st2 = dict(st)
            st2["prod"] = st["prod"].iloc[0:0]          # 제품 보정 비움 -> 강종 보정만
            return _orig_calibrate(res, df, st2)
        fb.calibrate = grade_only
    else:
        raise SystemExit(f"모르는 설정: {config}")


def product_folds(common, k=K):
    """제품을 코일 수가 고르게 k묶음으로 나눈다 (같은 제품은 한 묶음에만)."""
    sizes = common["product"].value_counts()
    fold_of, load = {}, [0] * k
    for prod, n in sizes.items():                       # 큰 제품부터 가장 가벼운 묶음에
        i = int(np.argmin(load))
        fold_of[prod] = i
        load[i] += n
    return common["product"].map(fold_of).to_numpy()


def run_cv(config, raw, labels, common, proto):
    """설정 하나를 파일 3·4 제품 단위 교차검증(제품을 통째로 빼서 검증)으로 채점한다"""
    use(config)
    fold = product_folds(common)
    oof = {t: np.zeros(len(raw)) for t in fb.TYPES}
    normal = labels.n_labels.eq(0).to_numpy()
    for k in range(K):
        hold = fold == k
        S = fb.fit_stats(common[(~hold) & normal])
        X, Y = cv.features([raw], S)
        m = cv.fit_models(proto, X[~hold], Y[~hold])
        p = cv.probs(m, X[hold])
        for t in fb.TYPES:
            oof[t][hold] = p[t]
        print(f"  [{config}] 제품 묶음 {k + 1}/{K} (검증 제품 {common.loc[hold, 'product'].nunique()}종, {hold.sum()}코일)")
        del S, X, Y, m
        gc.collect()
    r = cv.score(oof, labels.reset_index(drop=True), {t: 0.5 for t in fb.TYPES})
    return r


def main():
    """미리 정한 설정들을 제품 단위 교차검증으로 비교해 출력한다 (파일 5는 보지 않음)"""
    ap = argparse.ArgumentParser()
    ap.add_argument("--final", choices=CONFIGS, default=None, help="고른 설정으로 3·4 전체 학습 후 파일 5 한 번 채점")
    a = ap.parse_args()
    if cv.sha256(cv.PKL) != cv.PKL_SHA:
        raise SystemExit("v2 pkl sha256 불일치")
    b = joblib.load(cv.PKL)
    proto = b["models"]
    r3, r4 = cv.load(3), cv.load(4)
    raw = pd.concat([r3, r4], ignore_index=True)
    labels = fb.make_labels(raw)
    common = fb.add_common(raw.drop(columns=fb.ANOMALY_COLUMNS))
    OUT.mkdir(parents=True, exist_ok=True)

    if not a.final:
        res = {}
        for c in CONFIGS:
            res[c] = run_cv(c, raw, labels, common, proto)
            t = res[c]["total"]
            print(f"■ {c}: 놓침 {t['FN']} 오경보 {t['FP']} 정상1000당 {t['normal_alarm_per_1000']}  "
                  + " ".join(f"{x}({res[c][x]['FN']}/{res[c][x]['FP']})" for x in fb.TYPES))
        b0, g = res["base"]["total"], res["grade"]["total"]
        pick = "grade" if (g["FN"] <= b0["FN"] and g["normal_alarm_per_1000"] < b0["normal_alarm_per_1000"]) else "base"
        out = {"rule": "product-level 5-fold on files 3,4; threshold 0.5; pick = no more FN and lower alarm/1000",
               "results": res, "pick": pick}
        json.dump(out, open(OUT / "product_cv.json", "w"), ensure_ascii=False, indent=1)
        print(f"■ 선정: {pick}  (다음: --final {pick})")
        return

    # 최종: 고른 설정으로 3·4 전체 학습 -> 파일 5 한 번 채점
    prev = json.load(open(OUT / "product_cv.json"))
    if prev["pick"] != a.final:
        raise SystemExit(f"제품 교차검증에서 고른 설정은 {prev['pick']} 입니다 (--final {a.final} 거부)")
    use(a.final)
    r5 = cv.load(5)
    all_raw = pd.concat([r3, r4, r5], ignore_index=True)
    c_all = fb.add_common(all_raw.drop(columns=fb.ANOMALY_COLUMNS))
    l_all = fb.make_labels(all_raw)
    tr = all_raw.data_id.isin([3, 4]).to_numpy()
    S = fb.fit_stats(c_all[tr & l_all.n_labels.eq(0).to_numpy()])
    X, Y = cv.features([all_raw], S)
    m = cv.fit_models(proto, X[tr], Y[tr])
    thr = {t: 0.5 for t in fb.TYPES}
    r = cv.score(cv.probs(m, X[~tr]), Y[~tr].reset_index(drop=True), thr)
    V14.mkdir(parents=True, exist_ok=True)
    joblib.dump({**b, "models": m, "stats": S, "thresholds": thr, "train_datasets": [3, 4],
                 "feature_config": a.final, "version": "ColdGuard_v14"}, V14 / "model.pkl")
    meta = {"version": "v14", "config": a.final, "selected_by": "product-level CV on files 3,4 (opt/product_cv.json)",
            "results_file5": r, "sha256": cv.sha256(V14 / "model.pkl")}
    json.dump(meta, open(V14 / "metrics.json", "w"), ensure_ascii=False, indent=1)
    print(f"■ v14 ({a.final}) 파일 5: 놓침 {r['total']['FN']} 오경보 {r['total']['FP']} 정상1000당 {r['total']['normal_alarm_per_1000']}")
    for t in fb.TYPES:
        print(f"  {t:9s} 놓침 {r[t]['FN']:2d} 오경보 {r[t]['FP']:3d} 재현율 {r[t]['recall']}")
    print("  비교 v10: 놓침 5 오경보 51 정상1000당 2.477")


if __name__ == "__main__":
    main()
