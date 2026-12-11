"""v2를 파일 5를 보지 않는 규칙으로 다시 만든다 (데이터팀 v2 재현 코드·하이퍼파라미터 그대로).

규칙
  1단계  파일 3·4 안에서 5겹 교차검증 -> 경보선 선정 (노트북 셀 28과 같은 선정 규칙, 파일 5 대신 교차검증 확률)
  2단계  파일 3·4 전체로 다시 학습, 경보선은 1단계 값 그대로
  3단계  파일 5는 마지막에 한 번만 채점
같이 출력: 운영 v2(파일 5로 고른 경보선), 같은 모델의 기본 경보선 0.5

실행 (맥):
  docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/clean_v2.py
결과: /srv/coldguard/models/v10/{model.pkl, metrics.json}  (models/는 git 제외)
"""
import hashlib
import json
import sys
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.base import clone

V2R = Path("/srv/coldguard/models/v2r")
sys.path.insert(0, str(V2R))
import ColdGuard_feature_builder as fb  # noqa: E402

TRAIN = Path("/srv/coldguard/train")
OUT = Path("/srv/coldguard/models/v10")
PKL = V2R / "ColdGuard_Final.pkl"
PKL_SHA = "2786b83c65f4575faa5f6ca3953f8c88a0f699a6e048daf0c64cfdacc82573b9"
FP_LIMIT = 2.0  # 정상 1000코일당 통합 오경보 허용 (노트북과 같음)
K = 5  # 교차검증 겹 수
FIXED = "--fixed" in sys.argv  # 경보선 0.5 고정 (v10 확정 규칙)


def sha256(p):
    """파일 sha256 (모델팀 v2 pkl을 열기 전에 대조)"""
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for c in iter(lambda: f.read(1 << 20), b""):
            h.update(c)
    return h.hexdigest()


def load(fid):
    """학습 CSV(파일 번호 fid)를 읽고 data_id·row_num·coil_id 열을 붙인다 (맥 로컬 라벨 포함 파일)"""
    raw = pd.read_csv(TRAIN / f"tcm5_dataset_{fid}.csv")
    raw.insert(0, "data_id", fid)
    raw.insert(1, "row_num", np.arange(len(raw)))
    raw.insert(2, "coil_id", fid * 1_000_000 + raw["row_num"])
    return raw


def features(raws, S):
    """여러 파일을 이어 붙여 정상 기준 S로 판정 피처(X)와 정답(Y)을 만든다 (직전 코일 값 때문에 이어서 계산)"""
    raw = pd.concat(raws, ignore_index=True)
    _, _, master = fb.build_model_features(raw.drop(columns=fb.ANOMALY_COLUMNS), S)
    return master[fb.FEATURES], fb.make_labels(raw).reset_index(drop=True)


def fit_models(proto, X, Y):
    """모델팀 v2 모델 설정을 복제해 분야별로 다시 학습한다 (압하는 4개 라벨 함께, 나머지는 분야 라벨)"""
    m = {}
    for typ in fb.TYPES:
        m[typ] = clone(proto[typ])
        m[typ].fit(X, Y[fb.TARGETS] if typ == "reduction" else Y[f"y_{typ}"])
    return m


def probs(models, X):
    """분야별 이상 확률 (압하는 다중 출력 모델에서 압하 출력만)"""
    out = {}
    for typ, m in models.items():
        if typ == "reduction":
            i = fb.TARGETS.index("y_reduction")
            out[typ] = m.predict_proba(X)[i][:, list(m.classes_[i]).index(1)]
        else:
            out[typ] = np.asarray(m.predict_proba(X))[:, list(m.classes_).index(1)]
    return out


def score(p, Y, thr):
    """경보선 thr로 분야별 TP·FN·FP·재현율·오경보/1000과 합계(정상 1000코일당 통합 오경보)를 계산한다"""
    r = {}
    normal = Y[fb.TARGETS].eq(0).all(axis=1).to_numpy()
    any_alarm = np.zeros(len(Y), bool)
    for typ in fb.TYPES:
        y = Y[f"y_{typ}"].to_numpy(int)
        pred = p[typ] >= thr[typ]
        any_alarm |= pred
        tp, fn = int((pred & (y == 1)).sum()), int((~pred & (y == 1)).sum())
        fp = int((pred & (y == 0)).sum())
        r[typ] = {"thr": float(thr[typ]), "TP": tp, "FN": fn, "FP": fp,
                  "recall": round(tp / max(tp + fn, 1), 4), "FA_per_1000": round(fp / max((y == 0).sum(), 1) * 1000, 3)}
    r["total"] = {"FN": sum(r[t]["FN"] for t in fb.TYPES), "FP": sum(r[t]["FP"] for t in fb.TYPES),
                  "normal_alarm_per_1000": round((any_alarm & normal).sum() / normal.sum() * 1000, 3)}
    return r


def table(p, Y, typ):
    """노트북 셀 27과 같은 임계값 표 (데이터만 다름)."""
    y, pr = Y[f"y_{typ}"].to_numpy(int), np.asarray(p[typ])
    cand = np.unique(np.r_[0.0, 0.5, pr, 1.0, np.nextafter(pr.max(), np.inf)])
    o = np.argsort(pr)
    pos = np.searchsorted(pr[o], cand, side="left")
    cum = np.r_[0, np.cumsum(y[o])]
    fn = cum[pos]
    tn = pos - fn
    tp, fp = y.sum() - fn, (y == 0).sum() - tn
    return pd.DataFrame({"Threshold": cand, "FP": fp, "FN": fn, "TP": tp,
                         "Recall": tp / np.maximum(tp + fn, 1), "Precision": tp / np.maximum(tp + fp, 1),
                         "F1": 2 * tp / np.maximum(2 * tp + fp + fn, 1)})


def select(p, Y):
    """노트북 셀 28 find_threshold_combination 그대로. 파일 5 없이 고른다."""
    budget = int(np.floor(Y[fb.TARGETS].eq(0).all(axis=1).sum() * FP_LIMIT / 1000))
    tabs = {t: table(p, Y, t) for t in fb.TYPES}
    base_fn = {t: int(((np.asarray(p[t]) < 0.5) & (Y[f"y_{t}"] == 1)).sum()) for t in fb.TYPES}
    for keep_fn in (True, False):
        states = {0: (0, 0.0, {})}
        for t in fb.TYPES:
            d = tabs[t]
            d = d[(d.Precision >= 0.30) & (d.Recall >= 0.70) & (d.FP <= budget)]
            if keep_fn:
                d = d[d.FN <= base_fn[t]]
            d = d.sort_values(["FN", "F1", "Threshold"], ascending=[True, False, True]).drop_duplicates("FP")
            nxt = {}
            for ufp, (ufn, uf1, sel) in states.items():
                for row in d.itertuples(index=False):
                    tfp = ufp + int(row.FP)
                    if tfp > budget:
                        continue
                    c = (ufn + int(row.FN), uf1 + row.F1, {**sel, t: float(row.Threshold)})
                    cur = nxt.get(tfp)
                    if cur is None or (c[0], -c[1]) < (cur[0], -cur[1]):
                        nxt[tfp] = c
            states = nxt
            if not states:
                break
        if states:
            best = min(states.items(), key=lambda x: (x[1][0], x[0], -x[1][1]))
            return best[1][2], {"budget_fp": budget, "keep_fn": keep_fn}
    # 통합 KPI(정상 1000코일당 2건)를 교차검증에서 못 맞추면: 분야별로 교차검증 F1이 가장 높은 경보선
    # (파일 5를 보기 전에 정해 둔 대체 규칙. 어느 규칙을 썼는지 metrics에 남긴다)
    print(f"■ 교차검증에서 통합 KPI(오경보 합계 ≤ {budget}) 조합 없음 -> 분야별 F1 최대로 대체")
    thr = {}
    for t in fb.TYPES:
        d = tabs[t]
        ok = d[(d.Recall >= 0.70) & (d.Precision >= 0.30)]
        print(f"  {t:9s} 재현율≥0.7에서 최소 오경보 {int(ok.FP.min()) if len(ok) else '없음'}"
              f" | 0.5일 때 놓침 {base_fn[t]}")
        best = d.sort_values(["F1", "Threshold"], ascending=[False, True]).iloc[0]
        thr[t] = float(best.Threshold)
    return thr, {"budget_fp": budget, "rule": "per-type max F1 on CV (KPI infeasible on CV)"}


def main():
    """기준 모델 v10 만들기: v2 pkl을 sha256 확인 후 열고, 파일 3·4로 학습·경보선(0.5 고정 또는 교차검증) → 파일 5 채점 → models/v10 저장"""
    if sha256(PKL) != PKL_SHA:
        raise SystemExit("v2 pkl sha256 불일치")
    b = joblib.load(PKL)
    proto = b["models"]  # 하이퍼파라미터만 가져옴 (가중치는 다시 학습)
    r3, r4, r5 = load(3), load(4), load(5)

    # 1단계: 파일 3·4 안에서 5겹 교차검증 -> 모든 코일의 "처음 보는" 확률(OOF)로 경보선 선정
    # 조각: 각 파일을 시간순 5토막, k번째 토막끼리 묶어 1겹 (기준선 통계도 매 겹 학습 부분만으로)
    r34 = pd.concat([r3, r4], ignore_index=True)
    l34 = fb.make_labels(r34)
    c34 = fb.add_common(r34.drop(columns=fb.ANOMALY_COLUMNS))
    if FIXED:
        thr = {t: 0.5 for t in fb.TYPES}
        how = {"method": "fixed 0.5 (no tuning). 교차검증 경보선은 아는 제품 기준이라 새 제품에서 오경보 예산이 맞지 않음"}
        print("■ 1단계 경보선 0.5 고정")
    n_by = r34.groupby("data_id")["row_num"].transform("size")
    fold = (r34["row_num"] * K // n_by).to_numpy()
    oof = {t: np.zeros(len(r34)) for t in fb.TYPES}
    for k in range(0 if FIXED else K):
        hold = fold == k
        S = fb.fit_stats(c34[(~hold) & l34.n_labels.eq(0).to_numpy()])
        Xk, Yk = features([r3, r4], S)
        mk = fit_models(proto, Xk[~hold], Yk[~hold])
        pk = probs(mk, Xk[hold])
        for t in fb.TYPES:
            oof[t][hold] = pk[t]
        print(f"  교차검증 {k + 1}/{K} 완료")
    if not FIXED:
        thr, how = select(oof, l34.reset_index(drop=True))
        how["method"] = f"{K}-fold OOF on files 3+4 (time blocks)"
        print("■ 1단계 파일 3·4 교차검증으로 고른 경보선:", {k: round(v, 6) for k, v in thr.items()}, how)
        print("  (참고) 교차검증 성적:", {t: (v["FN"], v["FP"]) for t, v in score(oof, l34, thr).items() if t != "total"})

    # 2단계: 파일 3·4 전체 재학습 (데이터팀 v2와 같은 학습 데이터)
    S34 = fb.fit_stats(c34[l34.n_labels.eq(0).to_numpy()])
    Xall, Yall = features([r3, r4, r5], S34)
    tr = Yall.data_id.isin([3, 4]).to_numpy()
    m34 = fit_models(proto, Xall[tr], Yall[tr])

    # 3단계: 파일 5 채점 1회
    X5, Y5 = Xall[~tr], Yall[~tr].reset_index(drop=True)
    p_new = probs(m34, X5)
    p_old = probs(b["models"], X5)
    same = {t: float(np.abs(p_new[t] - p_old[t]).max()) for t in fb.TYPES}
    print("■ 재학습 모델과 운영 v2 확률 차이(최대):", {k: round(v, 6) for k, v in same.items()})
    res = {
        "v2_운영(파일5로_고른_경보선)": score(p_old, Y5, b["thresholds"]),
        "v2_기본경보선_0.5": score(p_old, Y5, {t: 0.5 for t in fb.TYPES}),
        ("v10_경보선0.5" if FIXED else "v10_깨끗한_규칙(교차검증_경보선)"): score(p_new, Y5, thr),
    }
    for name, r in res.items():
        print(f"■ {name}")
        for t in fb.TYPES:
            x = r[t]
            print(f"  {t:9s} 경보선 {x['thr']:.4f} 놓침 {x['FN']:3d} 오경보 {x['FP']:3d} 재현율 {x['recall']:.4f}")
        print(f"  합계 놓침 {r['total']['FN']} 오경보 {r['total']['FP']} 정상1000당 {r['total']['normal_alarm_per_1000']}")

    OUT.mkdir(parents=True, exist_ok=True)
    # --fixed: 모델팀 v2 산출물(모델·기준선) 그대로, 경보선만 0.5. 재학습본은 베어링(CatBoost) 확률이 미세하게 달라 쓰지 않음
    keep_models, keep_stats = (b["models"], b["stats"]) if FIXED else (m34, S34)
    if FIXED:
        res["v10_경보선0.5"] = score(p_old, Y5, thr)
    bundle = {**b, "models": keep_models, "stats": keep_stats, "thresholds": thr,
              "threshold_source": "5-fold OOF on files 3+4, notebook cell 28 rule; file 5 scored once",
              "train_datasets": [3, 4], "threshold_datasets": [3, 4], "test_datasets": [5],
              "version": "ColdGuard_clean_v10"}
    joblib.dump(bundle, OUT / "model.pkl")
    meta = {"version": "v10", "based_on": "v2 (데이터팀 재현 코드, 하이퍼파라미터 동일)",
            "rule": "5-fold CV on 3+4 -> thresholds -> retrain 3+4 -> score 5 once",
            "selection": how, "thresholds": thr, "retrain_vs_v2_max_prob_diff": same,
            "results_file5": res, "sha256": sha256(OUT / "model.pkl")}
    json.dump(meta, open(OUT / "metrics.json", "w"), ensure_ascii=False, indent=1)
    print("■ 저장:", OUT / "model.pkl", meta["sha256"][:12])


if __name__ == "__main__":
    main()
