"""ColdGuard 주차별 CT (지속 학습) DAG (Airflow 3.4) — 데이터 도착 시 자동 시작

[coldguard_week_ingest가 k+1주차 적재] → 이 DAG 자동 시작 →
  retrain_and_score(회차 k) → 게이트 통과? → 승인 대기(사람) → 운영 교체 → summary

- 자동 시작: Asset coldguard_week_landed 가 갱신될 때마다 (사람이 누르는 단계는 승인 하나)
- 회차 k = (k+1)주차가 도착했을 때: 학습 = 파일 3·4 + 5번 1~k주차, 채점 = 방금 도착한 k+1주차 (학습에 없는 데이터)
  1주차 도착 때는 채점할 다음 주가 없으므로 학습 대기만 기록하고 끝난다
- 규칙 (모델 선택 보고서 부록에 실행 전 고정): 모델 설정 = v10(모델팀 v2) 그대로, 경보선 0.5 고정
  게이트 = 같은 주에서 운영 모델과 비교, 4개 분야 모두 재현율 >=, 오경보/1000 <=, 놓침 <=
- 승인: 게이트 통과 회차만 HITL 승인 단계에서 멈춘다. Airflow → 그 단계 → Required Actions → Approve/Reject
  (현장 대시보드에는 넣지 않음: 모델 교체는 파이프라인 엔지니어의 일). 2시간 응답 없으면 Reject
- 학습은 별도 프로세스(ml/ct_weekly.py): 회차마다 메모리를 비우기 위해
- 결과: models/<store>/, MLflow 실험·등록 모델 coldguard-<store> (v10 @production 에서 시작, 통과 = @candidate,
  승인 시 @production 이동)
- 서버 반영 (deploy_to_server): 승인된 모델 파일 + 지표 숫자만 운영 서버로 보내 등록·전환 (scripts/publish_ct_model.sh)
  .env의 DEPLOY_SERVER가 비어 있으면 건너뜀. 서버 판정기는 sha256을 확인하고 새 모델로 판정. 되돌리기는 대시보드 모델 관리
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import timedelta
from pathlib import Path

import pendulum
from airflow.providers.standard.operators.hitl import ApprovalOperator
from airflow.sdk import Asset, dag, get_current_context, task

MODEL_STORE = Path(os.getenv("MODEL_STORE", "/srv/coldguard/models"))
ML_DIR = Path(os.getenv("ML_PATH", "/opt/coldguard/ml"))
TYPES = ["reduction", "workroll", "bearing", "electric"]
NAME_KO = {"reduction": "압하", "workroll": "작업롤", "bearing": "베어링", "electric": "전기"}
WEEK_LANDED = Asset(name="coldguard_week_landed", uri="file:///srv/coldguard/models/landing")


def _ct(args: list[str]):
    """ml/ct_weekly.py를 하위 프로세스로 실행한다 (stderr를 stdout으로 합쳐 Airflow 로그에 ERROR로 찍히지 않게)"""
    cmd = ["python", str(ML_DIR / "ct_weekly.py"), *args]
    print(" ".join(cmd))
    # stderr를 stdout으로 합친다: MLflow 안내 메시지(INFO)가 stderr로 나와 Airflow 로그에 ERROR로 찍히는 것 방지
    subprocess.run(cmd, check=True, stderr=subprocess.STDOUT, env={**os.environ, "PYTHONUNBUFFERED": "1"})


@dag(
    dag_id="coldguard_ct_weekly",
    description="주차별 CT: 주 데이터 도착 시 자동 → 재학습 → 새 주 채점 → 게이트 → 사람 승인",
    schedule=[WEEK_LANDED],
    start_date=pendulum.datetime(2026, 12, 1, tz="Asia/Seoul"),
    catchup=False,
    max_active_runs=1,
    default_args={"owner": "coldguard", "retries": 0, "execution_timeout": timedelta(minutes=40)},
    tags=["coldguard", "mlops", "ct"],
)
def coldguard_ct_weekly():
    """주차별 재학습(CT) DAG: 주차 데이터가 들어오면 재학습 → 게이트 → 사람 승인 → MLflow 승격 → 서버 반영"""

    @task.short_circuit
    def which_round():
        """들어온 주차(Asset 이벤트)로 이번 회차를 정한다. 할 회차가 없으면 건너뜀"""
        ctx = get_current_context()
        extra = {}
        for evs in (ctx.get("triggering_asset_events") or {}).values():
            if evs:
                extra = dict(evs[-1].extra or {})
        store = extra.get("store", "ct_auto")
        landing = json.loads((MODEL_STORE / store / "landing.json").read_text())
        w = len(landing["weeks"])
        state_p = MODEL_STORE / store / "state.json"
        done = [int(r) for r in json.loads(state_p.read_text())["rounds"]] if state_p.exists() else []
        sys.path.insert(0, str(ML_DIR))
        import ct_rules  # 회차 규칙 (테스트: ml/tests/test_ct_rules.py)
        k = ct_rules.next_round(w, done)            # 순서가 어긋나면 ValueError로 멈춤
        if k is None:
            print("■ 1주차만 도착 → 학습 데이터로 쌓아 둠" if w <= 1 else f"■ {w - 1}회차는 이미 했습니다 → 건너뜀")
            return False
        print(f"■ 5번 파일 {w}주차 도착 → 회차 {k}: 학습 3·4 + 1~{k}주차, 채점 {w}주차")
        return {"store": store, "round": k}

    @task
    def retrain_and_score(run: dict) -> dict:
        """회차 k 재학습과 다음 주차 채점. 후보와 운영 모델의 분야별 놓침·오경보를 로그에 남긴다"""
        k, ver = run["round"], f"v{10 + run['round']}"
        _ct(["--round", str(k), "--dir", run["store"]])
        m = json.loads((MODEL_STORE / run["store"] / ver / "metrics.json").read_text())
        print(f"■ {ver} vs 운영 {m['active_before']} ({m['test']})")
        for t in TYPES:
            c, a = m["candidate"][t], m["active"][t]
            print(f"  {NAME_KO[t]:4s} 놓침 {a['FN']:2d}→{c['FN']:2d}  오경보 {a['FP']:2d}→{c['FP']:2d}")
        ct, at = m["candidate"]["total"], m["active"]["total"]
        print(f"  정상 1000코일당 오경보 {at['normal_alarm_per_1000']} → {ct['normal_alarm_per_1000']} (KPI 2 이하)")
        print(f"  게이트 {'통과 → 승인 대기' if m['gate_pass'] else '탈락 ' + str(m['gate_reasons']) + ' → 운영 유지'}")
        lines = [f"{NAME_KO[t]} 놓침 {m['active'][t]['FN']}→{m['candidate'][t]['FN']}, "
                 f"오경보 {m['active'][t]['FP']}→{m['candidate'][t]['FP']}" for t in TYPES]
        return {**run, "version": ver, "test": m["test"], "gate_pass": m["gate_pass"],
                "active_before": m["active_before"], "kpi": [at["normal_alarm_per_1000"], ct["normal_alarm_per_1000"]],
                "lines": lines}

    @task.short_circuit(ignore_downstream_trigger_rules=False)
    def gate_passed(r: dict) -> bool:
        """게이트를 통과했을 때만 승인 단계로 간다"""
        return bool(r["gate_pass"])

    x = "ti.xcom_pull(task_ids='retrain_and_score')"
    approval = ApprovalOperator(
        task_id="approve_candidate",
        subject=f"[ColdGuard] {{{{ {x}['version'] }}}}를 운영 모델로 교체할까요? (게이트 통과)",
        body=(f"**운영 {{{{ {x}['active_before'] }}}} → 후보 {{{{ {x}['version'] }}}}** "
              f"(채점 {{{{ {x}['test'] }}}}, 학습에 없는 데이터)\n\n"
              f"- {{{{ {x}['lines'] | join('\\n- ') }}}}\n\n"
              f"정상 1000코일당 오경보 (운영, 후보): {{{{ {x}['kpi'] }}}} · KPI 2 이하\n\n"
              f"Approve = 운영 교체 (MLflow @production) / Reject = 유지"),
        defaults="Reject",
        response_timeout=timedelta(hours=2),
        execution_timeout=None,
    )

    @task
    def promote(r: dict):
        """승인된 후보를 운영 모델로 기록하고 MLflow @production으로 지정한다"""
        _ct(["--promote", r["version"], "--dir", r["store"]])

    @task
    def deploy_to_server(r: dict):
        """승격된 모델을 서버로 보내 등록·전환한다 (publish_ct_model.sh). DEPLOY_SERVER가 없으면 건너뜀"""
        if not os.getenv("DEPLOY_SERVER"):
            print("■ DEPLOY_SERVER 비어 있음 → 서버 반영 건너뜀 (맥 MLflow·state.json만 바뀜)")
            return
        subprocess.run(["bash", "/scripts/publish_ct_model.sh", r["store"], r["version"]], check=True,
                       stderr=subprocess.STDOUT, env={**os.environ, "ML_PATH": str(ML_DIR)})

    @task(trigger_rule="none_failed")
    def summary(r: dict):
        """이번 회차 결과(교체·유지)와 현재 운영 모델을 로그에 남긴다"""
        state = json.loads((MODEL_STORE / r["store"] / "state.json").read_text())
        rr = state["rounds"][str(r["round"])]
        how = ("승인 → 교체" if rr["active_after"] == rr["version"] else
               "승인 거절 → 유지" if rr["gate_pass"] else "게이트 탈락 → 유지")
        print(f"■ {r['version']} ({r['test']}): {how} · 현재 운영 모델 {state['active']}")

    run = which_round()
    r = retrain_and_score(run)
    p = promote(r)
    d = deploy_to_server(r)
    gate_passed(r) >> approval >> p >> d
    d >> summary(r)


coldguard_ct_weekly()
