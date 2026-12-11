"""ColdGuard 재학습 DAG (Airflow 3)

start_jobs → check_drift → train → evaluate → register → mark_succeeded
                                     (어느 단계든 실패하면) → mark_failed

- 모델 4개(압하·작업롤·베어링·전기)는 한 파일(model.pkl)로 함께 움직인다 (판정기가 한 파일만 읽음)
  그래서 재학습도 4개 분야를 한 번에: 분야마다 작업 기록 1행, 평가 게이트도 분야마다
- 학습: ml/train.py (운영 모델의 설정을 그대로 복제해 파일 3·4로 학습, 파일 5로 판정기와 같은 방식 평가, MLflow 기록)
- 라벨이 있는 학습 CSV는 TRAIN_DATA_DIR(맥 로컬)에만 있다. 서버에는 없으므로 서버에선 이 DAG의 학습이 멈춘다 (의도)
- DB 접속은 coldguard_ml: 규칙·후보 등록과 기록만. 운영 승격은 관리자 (scripts/switch_judge.sh 또는 API)
- 파라미터: trigger(drift = 드리프트 기록을 보고 판단 / manual = 무조건), tag(새 버전 이름, 예: v4)
"""
from __future__ import annotations

import json
import os
import subprocess
from datetime import timedelta
from pathlib import Path

import pendulum
from airflow.providers.postgres.hooks.postgres import PostgresHook
from airflow.sdk import Param, dag, get_current_context, task

ML_CONN = "coldguard_ml"
DOMAINS = ["reduction", "workroll", "bearing", "electrical"]
MODEL_NAME = {"reduction": "rf", "workroll": "rf", "bearing": "catboost", "electrical": "lr"}
MODEL_KEY = {"reduction": "reduction", "workroll": "workroll", "bearing": "bearing", "electrical": "electric"}
DRIFT_MIN_FEATURES = 3          # 최근 창에서 PSI 0.2를 넘은 입력이 3개 이상이면 재학습
# 게이트: 같은 테스트셋(DS5, 판정기와 같은 묶음 평가)에서 비교 기준 모델보다 나빠지면 탈락
GATE_RULES = [("recall", ">="), ("false_alarm_per_1000_normal", "<="), ("FN", "<=")]
MODEL_STORE = Path(os.getenv("MODEL_STORE", "/srv/coldguard/models"))
TRAIN_DIR = Path(os.getenv("TRAIN_DATA_DIR", "/srv/coldguard/train"))
ML_DIR = Path(os.getenv("ML_PATH", "/opt/coldguard/ml"))


def _run(sql, args=(), fetch=False, many=False):
    """한 문장 실행 후 바로 커밋 (작업 기록이 다음 단계 실패와 상관없이 남도록)"""
    hook = PostgresHook(postgres_conn_id=ML_CONN)
    conn = hook.get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(sql, args)
            row = (cur.fetchall() if many else cur.fetchone()) if fetch else None
        conn.commit()
        return row
    finally:
        conn.close()


def gate_check(base: dict, cand: dict) -> dict:
    """게이트: 후보가 기준보다 재현율 >=, 오경보/1000 <=, 놓침 <= 이면 통과"""
    checks = []
    for key, op in GATE_RULES:
        b, c = base.get(key), cand.get(key)
        ok = b is not None and c is not None and (c >= b if op == ">=" else c <= b)
        checks.append({"metric": key, "op": op, "base": b, "candidate": c, "ok": ok})
    return {"passed": all(x["ok"] for x in checks), "checks": checks}


@dag(
    dag_id="coldguard_retrain_sensor",
    description="ColdGuard 재학습: 드리프트 확인 → 재학습(4분야) → 평가 게이트 → 후보 등록 (승격은 관리자)",
    schedule=None,
    start_date=pendulum.datetime(2026, 12, 1, tz="Asia/Seoul"),
    catchup=False,
    max_active_runs=1,
    default_args={"owner": "coldguard", "retries": 0, "execution_timeout": timedelta(minutes=30)},
    params={
        "trigger": Param("drift", enum=["drift", "manual"],
                         description="drift: 드리프트 기록을 보고 판단 / manual: 무조건 진행"),
        "tag": Param("v4", pattern=r"^v[0-9a-z_]{1,10}$", description="새 모델 버전 이름 (models/<tag>/)"),
    },
    tags=["coldguard", "mlops"],
)
def coldguard_retrain_sensor():
    """드리프트 기반 재학습 DAG (초기 설계). 운영 흐름은 coldguard_ct_weekly가 대신한다"""

    @task
    def start_jobs() -> dict:
        """운영 모델 정보를 읽고 재학습 작업 기록(retrain_job)을 만든다. 같은 tag 폴더가 있으면 거부"""
        ctx = get_current_context()
        trigger, tag = ctx["params"]["trigger"], ctx["params"]["tag"]
        if (MODEL_STORE / tag).exists():
            raise ValueError(f"models/{tag}가 이미 있습니다. 다른 tag를 쓰세요 (기존 모델 덮어쓰기 금지)")
        rows = _run("""
            SELECT v.domain, v.version_id, v.rule_version, v.artifact_path, v.sha256, r.params
              FROM tcm.model_version v JOIN tcm.rule r USING (rule_version)
             WHERE v.status = 'active' ORDER BY v.domain""", fetch=True, many=True)
        base = {r[0]: {"version_id": r[1], "rule": r[2], "artifact_path": r[3], "sha256": r[4], "params": r[5]}
                for r in rows}
        missing = [d for d in DOMAINS if d not in base]
        if missing:
            raise ValueError(f"운영(active) 모델이 없는 분야: {missing}")
        arts = {(b["artifact_path"], b["sha256"]) for b in base.values()}
        if len(arts) != 1:
            raise ValueError(f"분야들의 운영 모델 파일이 하나가 아닙니다: {arts}")
        # 게이트 비교 기준: 분야마다 지표가 있는 가장 최근 운영 이력 (수동 등록이라 지표가 비어 있으면 그 이전 것)
        for d in DOMAINS:
            m = _run("""
                SELECT version_id, rule_version, metrics FROM tcm.model_version
                 WHERE domain = %s AND status IN ('active', 'retired') AND metrics ? 'recall'
                 ORDER BY (status = 'active') DESC, updated_at DESC LIMIT 1""", (d,), fetch=True)
            base[d]["gate_base"] = {"version_id": m[0], "rule": m[1], "metrics": m[2]} if m else None
        jobs = {}
        for d in DOMAINS:
            jobs[d] = _run("INSERT INTO tcm.retrain_job (domain, trigger_type, dag_run_id, base_version_id) "
                           "VALUES (%s, %s, %s, %s) RETURNING job_id",
                           (d, trigger, ctx["run_id"], base[d]["version_id"]), fetch=True)[0]
        print(f"작업 {jobs} · 기준 모델 파일 {next(iter(arts))[0]}")
        return {"jobs": jobs, "trigger": trigger, "tag": tag, "base": base}

    @task
    def check_drift(run: dict) -> dict:
        """최근 드리프트 기록으로 재학습할지 정한다 (수동 실행이면 항상)"""
        if run["trigger"] == "manual":
            return {"retrain": True, "reason": "수동 실행"}
        vid = run["base"]["reduction"]["version_id"]        # 판정기는 운영 버전마다 같은 입력 드리프트를 기록
        flagged, total, synthetic, lo, hi = _run("""
            SELECT count(*) FILTER (WHERE flagged), count(*), bool_or(is_synthetic), min(from_row), max(to_row)
              FROM tcm.drift_check
             WHERE version_id = %s
               AND to_row = (SELECT max(to_row) FROM tcm.drift_check WHERE version_id = %s)
        """, (vid, vid), fetch=True)
        if not total:
            return {"retrain": False, "reason": "드리프트 기록 없음"}
        tag = " (생성 데이터 기준)" if synthetic else ""
        return {"retrain": flagged >= DRIFT_MIN_FEATURES,
                "reason": f"{lo}~{hi}행 PSI 0.2 초과 입력 {flagged}/{total}개{tag}"}

    @task
    def train(run: dict, drift: dict) -> dict | None:
        """학습 CSV(파일 3·4·5)로 후보 모델을 학습한다. 재학습하지 않기로 했으면 None"""
        print(f"드리프트 판단: {drift['reason']}")
        if not drift["retrain"]:
            return None
        files = {i: TRAIN_DIR / f"tcm5_dataset_{i}.csv" for i in (3, 4, 5)}
        missing = [str(p) for p in files.values() if not p.exists()]
        if missing:
            raise FileNotFoundError(f"라벨 있는 학습 CSV가 없습니다 (TRAIN_DATA_DIR): {missing}")
        b = run["base"]["reduction"]
        like = Path(b["artifact_path"])
        stats = like.parent / b["params"]["baseline_file"]
        out = MODEL_STORE / run["tag"]
        cmd = ["python", str(ML_DIR / "train.py"),
               "--train", f"3={files[3]}", "--train", f"4={files[4]}", "--eval", f"5={files[5]}",
               "--like", str(like), "--like-sha256", b["sha256"], "--stats", str(stats),
               "--out", str(out), "--version", run["tag"]]
        if b["params"].get("feature_set"):
            cmd += ["--feature-set", b["params"]["feature_set"]]      # 운영 모델과 같은 피처 세트로 학습
        print(" ".join(cmd))
        subprocess.run(cmd, check=True)
        meta = json.loads((out / "metrics.json").read_text())
        return {"artifact_path": str(out / "model.pkl"), "baseline_file": stats.name, **meta}

    @task
    def evaluate(run: dict, cand: dict | None) -> dict | None:
        """후보를 분야마다 비교 기준과 게이트 비교한다"""
        if not cand:
            return None
        gates = {}
        for d in DOMAINS:
            gb = run["base"][d]["gate_base"]
            gate = gate_check(gb["metrics"] if gb else {}, cand["metrics"][d])
            gate["against"] = gb["version_id"] if gb else None
            gate["against_rule"] = gb["rule"] if gb else None
            gates[d] = gate
            print(f"[{d}] 비교 기준 {gate['against_rule']}")
            for c in gate["checks"]:
                print(f"  {c['metric']:<30} 기준 {c['base']} {c['op']} 후보 {c['candidate']}  {'통과' if c['ok'] else '탈락'}")
        return gates

    @task
    def register(run: dict, cand: dict | None, gates: dict | None) -> dict:
        """후보를 분야별 규칙·모델 버전으로 등록한다 (통과 = candidate, 탈락 = rejected). 운영 교체는 승인 뒤"""
        if not cand or not cand.get("artifact_path") or gates is None:
            return {"versions": {}, "note": "등록 안 함 (학습 안 함)"}
        versions = {}
        for d in DOMAINS:
            thr = cand["metrics"][d]["threshold"]
            rule = f"{d}-{MODEL_NAME[d]}-{run['tag']}"
            params = {"engine": "worker", "feature_set": cand["feature_set"], "model_key": MODEL_KEY[d],
                      "threshold": thr, "baseline_file": cand["baseline_file"], "train": "DS3, DS4",
                      "stand_rule": run["base"][d]["params"].get("stand_rule"), "new_product": "hold"}
            _run("INSERT INTO tcm.rule (rule_version, domain, method, model_name, description, params) "
                 "VALUES (%s, %s, 'ml', %s, %s, %s::jsonb)",
                 (rule, d, MODEL_NAME[d].upper(), f"재학습 {run['tag']}: 이상 확률 >= {thr}이면 inspect",
                  json.dumps(params)))
            g = gates[d]
            status = "candidate" if g["passed"] else "rejected"
            vid = _run("""
                INSERT INTO tcm.model_version (rule_version, domain, status, artifact_path, sha256, train_data, test_data,
                                               code_commit, mlflow_run_id, params, metrics, gate)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb) RETURNING version_id
            """, (rule, d, status, cand["artifact_path"], cand["sha256"], cand["train_data"], cand["test_data"],
                  cand.get("code_commit"), cand.get("mlflow_run_id"), json.dumps(params),
                  json.dumps(cand["metrics"][d]), json.dumps(g)), fetch=True)[0]
            versions[d] = {"version_id": vid, "status": status}
        ok = all(v["status"] == "candidate" for v in versions.values())
        note = ("4개 분야 게이트 통과 — 운영 반영은 관리자 승인" if ok
                else "게이트 탈락 분야 있음 — 승인 불가 (모델 4개는 한 파일이라 함께만 올라감)")
        return {"versions": versions, "note": note}

    @task(trigger_rule="all_success")
    def mark_succeeded(run: dict, drift: dict, result: dict):
        """재학습 작업을 성공으로 기록한다"""
        for d, job_id in run["jobs"].items():
            v = result["versions"].get(d, {})
            note = f"{drift['reason']} · {v.get('status', '-')} · {result['note']}"
            _run("UPDATE tcm.retrain_job SET status = 'succeeded', finished_at = now(), "
                 "candidate_version_id = %s, note = %s WHERE job_id = %s", (v.get("version_id"), note, job_id))
        print(f"완료: {result['note']} {result['versions']}")

    @task(trigger_rule="one_failed")
    def mark_failed():
        """앞 단계가 실패하면 진행 중인 재학습 작업을 실패로 기록한다"""
        run_id = get_current_context()["run_id"]
        _run("UPDATE tcm.retrain_job SET status = 'failed', finished_at = now(), "
             "note = coalesce(note, '') || '실패: Airflow 로그 확인' WHERE dag_run_id = %s AND status = 'running'",
             (run_id,))

    run = start_jobs()
    drift = check_drift(run)
    cand = train(run, drift)
    gates = evaluate(run, cand)
    result = register(run, cand, gates)
    done = mark_succeeded(run, drift, result)
    [run, drift, cand, gates, result, done] >> mark_failed()


coldguard_retrain_sensor()
