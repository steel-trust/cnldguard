"""ColdGuard 재학습 DAG (Airflow 3)

start_job → check_drift → train → evaluate → register → mark_succeeded
                                    (어느 단계든 실패하면) → mark_failed

- DB 접속은 coldguard_ml 계정: 후보 등록·기록만 가능, 운영 승격은 못 한다 (승격은 관리자 → API)
- 뼈대 단계: train은 아직 ml/train.py가 없어서 '학습 안 함'으로 끝난다.
  모델 파일(artifact_path)이 없는 결과는 레지스트리에 절대 등록하지 않는다
- 파라미터: domain(분야), trigger(drift = 드리프트 기록을 보고 판단 / manual = 무조건 진행)
"""
from datetime import timedelta

import pendulum
from airflow.providers.postgres.hooks.postgres import PostgresHook
from airflow.sdk import Param, dag, get_current_context, task

ML_CONN = "coldguard_ml"
DOMAINS = ["workroll", "bearing", "electrical", "reduction"]
DRIFT_MIN_FEATURES = 3          # 제안값: PSI 기준을 넘은 피처가 3개 이상이면 재학습 (12/6 확정 대상)
# 게이트: 같은 테스트셋(DS5)에서 현행 운영 모델보다 나빠지면 탈락
GATE_RULES = [("recall", ">="), ("false_alarm_per_1000_normal", "<="), ("FN", "<=")]


def _run(sql, args=(), fetch=False):
    """한 문장 실행 후 바로 커밋 (작업 기록이 다음 단계 실패와 상관없이 남도록)"""
    hook = PostgresHook(postgres_conn_id=ML_CONN)
    conn = hook.get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(sql, args)
            row = cur.fetchone() if fetch else None
        conn.commit()
        return row
    finally:
        conn.close()


def gate_check(base: dict, cand: dict) -> dict:
    checks = []
    for key, op in GATE_RULES:
        b, c = base.get(key), cand.get(key)
        ok = b is not None and c is not None and (c >= b if op == ">=" else c <= b)
        checks.append({"metric": key, "op": op, "base": b, "candidate": c, "ok": ok})
    return {"passed": all(x["ok"] for x in checks), "checks": checks}


@dag(
    dag_id="coldguard_retrain_sensor",
    description="ColdGuard 재학습: 드리프트 확인 → 재학습 → 평가 게이트 → 후보 등록 (승격은 관리자)",
    schedule=None,                      # 지금은 수동 실행. 운영 시 드리프트 계산 뒤 자동 실행
    start_date=pendulum.datetime(2026, 12, 1, tz="Asia/Seoul"),
    catchup=False,
    max_active_runs=1,
    default_args={"owner": "coldguard", "retries": 0, "execution_timeout": timedelta(minutes=30)},
    params={
        "domain": Param("workroll", enum=DOMAINS, description="재학습할 분야"),
        "trigger": Param("drift", enum=["drift", "manual"],
                         description="drift: 드리프트 기록을 보고 판단 / manual: 무조건 진행"),
    },
    tags=["coldguard", "mlops"],
)
def coldguard_retrain_sensor():

    @task
    def start_job() -> dict:
        ctx = get_current_context()
        domain, trigger = ctx["params"]["domain"], ctx["params"]["trigger"]
        base = _run("SELECT version_id, rule_version, metrics FROM tcm.model_version "
                    "WHERE domain = %s AND status = 'active'", (domain,), fetch=True)
        if base is None:
            raise ValueError(f"{domain}: 운영(active) 모델이 없습니다. scripts/register_baseline.sh 먼저")
        job = _run("INSERT INTO tcm.retrain_job (domain, trigger_type, dag_run_id, base_version_id) "
                   "VALUES (%s, %s, %s, %s) RETURNING job_id",
                   (domain, trigger, ctx["run_id"], base[0]), fetch=True)
        print(f"[작업 {job[0]}] {domain} 기준 모델 {base[1]} (version {base[0]})")
        return {"job_id": job[0], "domain": domain, "trigger": trigger,
                "base_version_id": base[0], "base_rule": base[1], "base_metrics": base[2]}

    @task
    def check_drift(job: dict) -> dict:
        if job["trigger"] == "manual":
            return {"retrain": True, "reason": "수동 실행"}
        row = _run("""
            SELECT count(*) FILTER (WHERE flagged), count(*), bool_or(is_synthetic)
              FROM tcm.drift_check
             WHERE version_id = %s
               AND checked_at = (SELECT max(checked_at) FROM tcm.drift_check WHERE version_id = %s)
        """, (job["base_version_id"], job["base_version_id"]), fetch=True)
        flagged, total, synthetic = row
        if not total:
            return {"retrain": False, "reason": "드리프트 기록 없음"}
        tag = " (생성 데이터 기준)" if synthetic else ""
        retrain = flagged >= DRIFT_MIN_FEATURES
        return {"retrain": retrain, "reason": f"PSI 기준 초과 피처 {flagged}/{total}개{tag}"}

    @task
    def train(job: dict, drift: dict) -> dict | None:
        print(f"드리프트 판단: {drift['reason']}")
        if not drift["retrain"]:
            return None
        # TODO(12/7): ml/train.py 연결 → 모델 파일 저장(MODEL_STORE), sha256, MLflow 기록
        print("뼈대 단계: ml/train.py가 아직 없어 학습하지 않습니다")
        return {"skeleton": True}

    @task
    def evaluate(job: dict, cand: dict | None) -> dict | None:
        if not cand or cand.get("skeleton"):
            return None
        gate = gate_check(job["base_metrics"], cand["metrics"])
        gate["against"] = job["base_version_id"]
        for c in gate["checks"]:
            print(f"  {c['metric']:<30} 현행 {c['base']} {c['op']} 후보 {c['candidate']}  {'통과' if c['ok'] else '탈락'}")
        return gate

    @task
    def register(job: dict, cand: dict | None, gate: dict | None) -> dict:
        if not cand or not cand.get("artifact_path") or gate is None:
            return {"version_id": None, "note": "등록 안 함 (학습 안 함 또는 모델 파일 없음)"}
        _run("INSERT INTO tcm.rule (rule_version, domain, method, model_name, params) "
             "VALUES (%s, %s, 'ml', %s, %s::jsonb)",
             (cand["rule_version"], job["domain"], cand.get("model_name"), cand["params_json"]))
        status = "candidate" if gate["passed"] else "rejected"
        row = _run("""
            INSERT INTO tcm.model_version (rule_version, domain, status, artifact_path, sha256, train_data, test_data,
                                           code_commit, mlflow_run_id, params, metrics, gate)
            VALUES (%s, %s, %s, %s, %s, %s, 5, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb) RETURNING version_id
        """, (cand["rule_version"], job["domain"], status, cand["artifact_path"], cand["sha256"],
              cand["train_data"], cand.get("code_commit"), cand.get("mlflow_run_id"),
              cand["params_json"], cand["metrics_json"], cand["gate_json"]), fetch=True)
        return {"version_id": row[0], "note": f"{status} 등록 — 운영 반영은 관리자 승인 필요"}

    @task(trigger_rule="all_success")
    def mark_succeeded(job: dict, drift: dict, result: dict):
        note = f"{drift['reason']} · {result['note']}"
        _run("UPDATE tcm.retrain_job SET status = 'succeeded', finished_at = now(), "
             "candidate_version_id = %s, note = %s WHERE job_id = %s",
             (result["version_id"], note, job["job_id"]))
        print(f"[작업 {job['job_id']}] 완료: {note}")

    @task(trigger_rule="one_failed")
    def mark_failed():
        run_id = get_current_context()["run_id"]
        _run("UPDATE tcm.retrain_job SET status = 'failed', finished_at = now(), "
             "note = coalesce(note, '') || '실패: Airflow 로그 확인' WHERE dag_run_id = %s AND status = 'running'",
             (run_id,))

    job = start_job()
    drift = check_drift(job)
    cand = train(job, drift)
    gate = evaluate(job, cand)
    result = register(job, cand, gate)
    done = mark_succeeded(job, drift, result)
    [job, drift, cand, gate, result, done] >> mark_failed()


coldguard_retrain_sensor()
