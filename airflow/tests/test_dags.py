"""Airflow DAG 통합 테스트: DAG 파일이 오류 없이 읽히고, CT 흐름의 순서·승인 단계가 설계대로인지

맥에서 실행 (airflow 컨테이너 안):
  docker compose --profile airflow run --rm -T -v "$PWD/airflow/tests:/opt/airflow/tests:ro" airflow \
    bash -c "pip install -q pytest && python -m pytest -q -p no:cacheprovider /opt/airflow/tests"
"""
from pathlib import Path

import pytest
from airflow.models import DagBag

DAGS = Path("/opt/airflow/dags")


@pytest.fixture(scope="module")
def bag():
    return DagBag(dag_folder=str(DAGS))   # Airflow 3: include_examples 인자 없음


def test_no_import_errors(bag):
    assert bag.import_errors == {}, bag.import_errors


def test_ct_dag_order_and_human_approval(bag):
    d = bag.get_dag("coldguard_ct_weekly")
    assert d is not None
    t = d.task_dict
    assert {"which_round", "retrain_and_score", "gate_passed", "approve_candidate", "promote", "summary"} <= set(t)
    assert "retrain_and_score" in t["which_round"].downstream_task_ids
    assert "approve_candidate" in t["gate_passed"].downstream_task_ids
    assert "promote" in t["approve_candidate"].downstream_task_ids      # 승인 없이는 교체 단계로 못 감
    assert t["approve_candidate"].__class__.__name__ == "ApprovalOperator"
    assert d.max_active_runs == 1                                        # 회차가 겹쳐 돌면 안 됨


def test_ct_dag_deploys_only_after_promote(bag):
    """서버 반영은 사람 승인 → 운영 교체(promote) 뒤에만. 승인 없이 서버로 가는 길이 없어야 한다"""
    t = bag.get_dag("coldguard_ct_weekly").task_dict
    assert "deploy_to_server" in t
    up = t["deploy_to_server"].upstream_task_ids
    assert "promote" in up                                   # 운영 교체 뒤에만
    assert up <= {"promote", "retrain_and_score"}            # 재학습 결과(버전 이름)만 받아 쓴다. 승인을 건너뛰는 길 없음
    assert t["promote"].upstream_task_ids >= {"approve_candidate"}
    assert "summary" in t["deploy_to_server"].downstream_task_ids


def test_ct_dag_starts_on_week_asset(bag):
    """주 데이터 적재 DAG가 내보내는 신호(asset)와 CT DAG가 기다리는 신호가 같은 이름이어야 자동 시작"""
    ingest, ct = bag.get_dag("coldguard_week_ingest"), bag.get_dag("coldguard_ct_weekly")
    outlets = {getattr(o, "name", None) for task in ingest.tasks for o in (task.outlets or [])}
    assert "coldguard_week_landed" in outlets
    cond = getattr(ct.timetable, "asset_condition", None)          # Airflow 3: AssetTriggeredTimetable
    names = set()
    if cond is not None and hasattr(cond, "iter_assets"):
        names = {getattr(x[1] if isinstance(x, tuple) else x, "name", None) for x in cond.iter_assets()}
    assert "coldguard_week_landed" in names or "coldguard_week_landed" in repr(cond)
