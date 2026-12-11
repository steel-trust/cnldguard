"""주차별 CT (지속 학습). 파일 5를 시간순 4주로 나눠 운영 데이터처럼 하나씩 넣는다.

고정 규칙 (돌리기 전에 정함, 결과를 보고 바꾸지 않는다)
  - 모델 설정: v10(모델팀 v2)과 같음. 하이퍼파라미터는 v2 pkl에서 복제, 경보선 0.5
  - 회차 k (1~3): 학습 = 파일 3·4 + 5번 파일 1~k주차 / 채점 = k+1주차 (학습에 없는 다음 주)
  - 정상 기준(제품·강종별 통계)도 매 회차 학습 데이터의 정상 코일로 다시 만든다 -> 새 제품 등록
  - 게이트: 같은 주 데이터로 운영 모델과 비교, 4개 분야 모두 재현율 >=, 오경보/1000 <=, 놓침 <= 이면 통과
  - 통과 = 후보. 운영 교체는 반장 승인 후 (--auto-approve 는 오프라인 시뮬레이션용)
  - 4주차 채점 뒤에는 학습할 다음 주가 없으므로 회차는 3번

실행
  전체 시뮬레이션: python /opt/coldguard/ml/ct_weekly.py --all --auto-approve
  한 회차 (DAG):  python /opt/coldguard/ml/ct_weekly.py --round 1
결과: /srv/coldguard/models/ct/{state.json, v11..v13/}   (models/는 git 제외)
"""
import argparse
import gc
import json
import os
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

import clean_v2 as cv
import ct_rules
from clean_v2 import fb

CT = Path("/srv/coldguard/models/ct")  # --tune 이면 models/ct_tune
V10 = Path("/srv/coldguard/models/v10/model.pkl")
WEEKS = 4


def week_of(r5):
    """파일 5 행마다 주차(0~3)를 붙인다 (규칙은 ct_rules.week_of)"""
    return ct_rules.week_of(r5["row_num"].to_numpy(), WEEKS)  # 0~3 (규칙은 ct_rules.py, 테스트 tests/test_ct_rules.py)


def load_all():
    """파일 3·4·5를 읽고 파일 5 주차 배열을 함께 돌려준다"""
    r3, r4, r5 = cv.load(3), cv.load(4), cv.load(5)
    return r3, r4, r5, week_of(r5)


def judge(bundle, raw_all, rows):
    """bundle의 정상 기준으로 전체 피처를 만들고(직전 코일 값 때문) rows만 채점용 확률로 돌려준다."""
    X, Y = cv.features([raw_all], bundle["stats"])
    return cv.probs(bundle["models"], X[rows]), Y[rows].reset_index(drop=True)


def gate(cand, act):
    """게이트 비교 (ct_rules.gate): 4개 분야 모두 재현율 >=, 오경보/1000 <=, 놓침 <= 이면 통과"""
    return ct_rules.gate(cand, act, fb.TYPES)


def load_state():
    """운영 모델 경로와 함께 sha256을 기록해 두고, 열기 전에 대조한다 (바꿔치기 방지)."""
    p = CT / "state.json"
    if p.exists():
        state = json.load(open(p))
        if not state.get("active_sha256"):          # 12/10 이전 state.json: 처음 한 번 기록
            if state["active"] == "v10":
                state["active_sha256"] = cv.sha256(V10)
            else:
                state["active_sha256"] = json.load(open(CT / state["active"] / "metrics.json"))["sha256"]
        return state
    if cv.sha256(cv.PKL) != cv.PKL_SHA:
        raise SystemExit("v2 pkl sha256 불일치")
    return {"active": "v10", "active_path": str(V10), "active_sha256": cv.sha256(V10), "rounds": {}}


def exp_name():
    """MLflow 실험 이름 (store 폴더 이름으로 구분)"""
    return "coldguard-ct-tune" if CT.name == "ct_tune" else f"coldguard-{CT.name}"


def registry(run_id, ver, alias, tags):
    """MLflow 모델 레지스트리에 버전 등록 + 별칭(candidate/production). 실패해도 파이프라인은 계속."""
    try:
        from mlflow import MlflowClient
        c = MlflowClient()
        name = exp_name()
        try:
            c.get_registered_model(name)
        except Exception:
            c.create_registered_model(name, description="ColdGuard 주차별 CT 모델 (모델 4개 묶음 pkl)")
        src = f"{c.get_run(run_id).info.artifact_uri}/model"
        mv = c.create_model_version(name, src, run_id=run_id, tags={"ct_version": ver, **tags})
        if alias:
            c.set_registered_model_alias(name, alias, mv.version)
        print(f"  MLflow 모델 레지스트리: {name} 버전 {mv.version} ({ver}){' @' + alias if alias else ''}")
        return mv.version
    except Exception as e:  # noqa: BLE001
        print(f"  (MLflow 레지스트리 등록 건너뜀: {e})")
        return None


def set_alias(version, alias, run_id=None, tag=None):
    """MLflow 레지스트리 버전에 별칭(@production 등)을 붙인다. MLflow가 없으면 건너뜀"""
    try:
        from mlflow import MlflowClient
        c = MlflowClient()
        c.set_registered_model_alias(exp_name(), alias, version)
        if alias == "production":
            try:
                c.delete_registered_model_alias(exp_name(), "candidate")
            except Exception:
                pass
        if run_id and tag:
            c.set_tag(run_id, "approved", tag)
        print(f"  MLflow: {exp_name()} 버전 {version} -> @{alias}")
    except Exception as e:  # noqa: BLE001
        print(f"  (MLflow 별칭 변경 건너뜀: {e})")


def log_v10(state):
    """처음 회차에서 출발점 v10을 MLflow에 남기고 @production 으로 둔다."""
    if not os.getenv("MLFLOW_TRACKING_URI") or state.get("v10_registry_version"):
        return
    import mlflow
    mlflow.set_experiment(exp_name())
    with mlflow.start_run(run_name="v10") as run:
        mlflow.log_params({"model": "모델팀 v2 그대로", "threshold_mode": "fixed 0.5", "train": "files 3,4",
                           "store": CT.name})
        mlflow.set_tag("role", "baseline")
        mlflow.log_artifact(str(V10), artifact_path="model")
        rid = run.info.run_id
    state["v10_registry_version"] = registry(rid, "v10", "production", {"role": "baseline"})


def run_round(k, state, data, auto_approve, tune=False):
    """CT 회차 k: 학습(파일 3·4 + 5번 1~k주차, 정상 기준 다시 만듦) → k+1주차 채점 → 운영 모델과 게이트 비교 → 결과·상태 저장"""
    r3, r4, r5, wk = data
    if not state["rounds"]:
        log_v10(state)
    raw_all = pd.concat([r3, r4, r5], ignore_index=True)
    is5 = (raw_all.data_id == 5).to_numpy()
    wk_all = np.full(len(raw_all), -1)
    wk_all[is5] = wk
    train, test = ct_rules.round_masks(raw_all.data_id.to_numpy(), wk_all, k, WEEKS)
    labels = fb.make_labels(raw_all)
    common = fb.add_common(raw_all.drop(columns=fb.ANOMALY_COLUMNS))

    proto = joblib.load(cv.PKL)["models"]
    thr = {t: 0.5 for t in fb.TYPES}
    sel = {"method": "fixed 0.5"}
    if tune:
        # 실험 B: 직전까지(1~k-1주차) 학습한 모델로 가장 최근 주(k주차)를 검증 -> 노트북 셀 28 규칙으로 경보선 선택
        tr_v = (~is5) | ((wk_all >= 0) & (wk_all < k - 1))
        val = wk_all == k - 1
        S_v = fb.fit_stats(common[tr_v & labels.n_labels.eq(0).to_numpy()])
        Xv, Yv = cv.features([raw_all], S_v)
        mv = cv.fit_models(proto, Xv[tr_v], Yv[tr_v])
        thr, sel = cv.select(cv.probs(mv, Xv[val]), Yv[val].reset_index(drop=True))
        del S_v, Xv, Yv, mv  # 메모리: 검증용 모델을 버리고 본 학습으로
        gc.collect()
        sel["method"] = f"tuned on file5 week {k} (models trained without it), notebook cell 28 rule"
        print(f"  경보선 자동 선택 ({k}주차 검증): {{{', '.join(f'{t}: {v:.3f}' for t, v in thr.items())}}} {sel}")
    S = fb.fit_stats(common[train & labels.n_labels.eq(0).to_numpy()])
    X, Y = cv.features([raw_all], S)
    models = cv.fit_models(proto, X[train], Y[train])
    p_c = cv.probs(models, X[test])
    Yt = Y[test].reset_index(drop=True)
    cand = cv.score(p_c, Yt, thr)

    ver = f"v{10 + k}"
    out = CT / ver
    out.mkdir(parents=True, exist_ok=True)
    n_prod = len(S["products"])
    bundle = {**joblib.load(cv.PKL), "models": models, "stats": S, "thresholds": thr,
              "train_datasets": [3, 4], "train_weeks_file5": list(range(1, k + 1)),
              "threshold_source": sel["method"], "version": f"ColdGuard_ct_{ver}"}
    joblib.dump(bundle, out / "model.pkl")
    del bundle, models, S, X, Y, p_c  # 메모리: 후보 모델은 저장했으니 버리고 운영 모델 채점으로
    gc.collect()

    ct_rules.check_sha256(state["active_path"], state.get("active_sha256"))
    active = joblib.load(state["active_path"])
    p_a, _ = judge(active, raw_all, test)
    act = cv.score(p_a, Yt, active["thresholds"])
    ok, why = gate(cand, act)

    rec = {"version": ver, "round": k, "thresholds": thr, "threshold_selection": sel, "train": f"files 3,4 + file5 weeks 1..{k}", "test": f"file5 week {k + 1}",
           "n_products_registered": n_prod, "active_before": state["active"], "candidate": cand, "active": act,
           "gate_pass": ok, "gate_reasons": why, "sha256": cv.sha256(out / "model.pkl")}
    if ok and auto_approve:
        state["active"], state["active_path"] = ver, str(out / "model.pkl")
        state["active_sha256"] = rec["sha256"]
        rec["approved"] = "auto (simulation)"
    rec["active_after"] = state["active"]
    json.dump(rec, open(out / "metrics.json", "w"), ensure_ascii=False, indent=1)
    state["rounds"][str(k)] = {kk: rec[kk] for kk in ("version", "gate_pass", "active_before", "active_after")}
    json.dump(state, open(CT / "state.json", "w"), ensure_ascii=False, indent=1)

    print(f"■ 회차 {k}: 학습 파일3·4 + 5번 1~{k}주차 (등록 제품 {n_prod}종) -> 채점 {k + 1}주차")
    for t in fb.TYPES:
        c, a = cand[t], act[t]
        print(f"  {t:9s} {ver} 놓침 {c['FN']:2d} 오경보 {c['FP']:2d} | {state['rounds'][str(k)]['active_before']} "
              f"놓침 {a['FN']:2d} 오경보 {a['FP']:2d}")
    print(f"  합계 {ver} 놓침 {cand['total']['FN']} 오경보 {cand['total']['FP']} (1000당 {cand['total']['normal_alarm_per_1000']})"
          f" | 운영 놓침 {act['total']['FN']} 오경보 {act['total']['FP']} (1000당 {act['total']['normal_alarm_per_1000']})")
    print(f"  게이트 {'통과' if ok else '탈락'} {why if why else ''} -> 운영 모델 {state['active']}")

    if os.getenv("MLFLOW_TRACKING_URI"):
        import mlflow
        mlflow.set_experiment(exp_name())
        with mlflow.start_run(run_name=ver) as run:
            mlflow.log_params({"round": k, "train": rec["train"], "test": rec["test"],
                               "threshold_mode": "tuned" if tune else "fixed 0.5", "store": CT.name,
                               "active_before": rec["active_before"], "gate": "pass" if ok else "reject",
                               "n_products": n_prod})
            mlflow.set_tag("role", "candidate" if ok else "rejected")
            for name, r in (("cand", cand), ("active", act)):
                for t in fb.TYPES:
                    for m in ("FN", "FP", "recall", "FA_per_1000"):
                        mlflow.log_metric(f"{name}.{t}.{m}", float(r[t][m]))
                mlflow.log_metric(f"{name}.total.FP", r["total"]["FP"])
                mlflow.log_metric(f"{name}.total.FN", r["total"]["FN"])
                mlflow.log_metric(f"{name}.normal_alarm_per_1000", r["total"]["normal_alarm_per_1000"])
            for t, v in thr.items():
                mlflow.log_metric(f"thr.{t}", float(v))
            mlflow.log_metric("gate_pass", int(ok))
            mlflow.log_artifact(str(out / "metrics.json"))
            if ok:
                mlflow.log_artifact(str(out / "model.pkl"), artifact_path="model")
            rec["mlflow_run_id"] = run.info.run_id
        if ok:
            rec["registry_version"] = registry(rec["mlflow_run_id"], ver,
                                               "production" if state["active"] == ver else "candidate",
                                               {"gate": "pass", "test": rec["test"]})
        json.dump(rec, open(out / "metrics.json", "w"), ensure_ascii=False, indent=1)
        json.dump(state, open(CT / "state.json", "w"), ensure_ascii=False, indent=1)
    return rec


def main():
    """명령줄: --round(한 회차) / --all(전체 시뮬레이션) / --promote(승인된 후보를 운영으로)"""
    ap = argparse.ArgumentParser()
    ap.add_argument("--round", type=int, choices=[0, 1, 2, 3], help="0 = 다음 회차 자동")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--auto-approve", action="store_true")
    ap.add_argument("--tune", action="store_true", help="실험 B: 경보선 자동 조정 (결과는 models/ct_tune)")
    ap.add_argument("--dir", default=None, help="결과 폴더 이름 (models/<dir>), 예: ct_dag")
    ap.add_argument("--promote", default=None, help="승인: 게이트를 통과한 버전(v11~v13)을 운영 모델로 (state.json만 바꿈)")
    a = ap.parse_args()
    global CT
    if a.dir:
        CT = CT.parent / a.dir
    elif a.tune:
        CT = CT.parent / "ct_tune"
    CT.mkdir(parents=True, exist_ok=True)
    if a.all and (CT / "state.json").exists():
        raise SystemExit(f"{CT}/state.json 이 이미 있습니다. 새로 돌리려면 ct 폴더를 옮겨 두세요")
    state = load_state()
    if a.promote:
        m = json.load(open(CT / a.promote / "metrics.json"))
        if not m["gate_pass"]:
            raise SystemExit(f"{a.promote}는 게이트 탈락이라 승인할 수 없습니다")
        prev = state["active"]
        ct_rules.check_sha256(CT / a.promote / "model.pkl", m.get("sha256"))   # 채점한 그 파일인지
        state["active"], state["active_path"] = a.promote, str(CT / a.promote / "model.pkl")
        state["active_sha256"] = m["sha256"]
        state["rounds"][str(m["round"])]["active_after"] = a.promote
        state["rounds"][str(m["round"])]["approved"] = "human (Airflow)"
        json.dump(state, open(CT / "state.json", "w"), ensure_ascii=False, indent=1)
        print(f"■ 승인: 운영 모델 {prev} -> {a.promote}")
        if os.getenv("MLFLOW_TRACKING_URI") and m.get("registry_version"):
            set_alias(m["registry_version"], "production", m.get("mlflow_run_id"), "human (Airflow)")
        return
    data = load_all()
    if a.all:
        rounds = [1, 2, 3]
    elif a.round == 0:
        done = [int(r) for r in state["rounds"]]
        nxt = max(done, default=0) + 1
        if nxt > 3:
            raise SystemExit("3회차까지 끝났습니다 (4주차 다음 데이터 없음)")
        rounds = [nxt]
    else:
        rounds = [a.round]
    for k in rounds:
        run_round(k, state, data, a.auto_approve, a.tune)


if __name__ == "__main__":
    main()
