"""ColdGuard 주간 데이터 적재 DAG (Airflow 3.4) — CT 자동 시작 신호

land_next_week → (Asset coldguard_week_landed 갱신) → coldguard_ct_weekly 가 자동으로 시작

- 실제 현장이라면 데이터 시스템이 매주 돌리는 단계. 여기서는 5번 파일을 시간순 4주로 나눠 한 주씩 '도착'시킨다
- 도착 기록: models/<store>/landing.json (몇 주차까지 들어왔는지). 라벨 CSV는 옮기지 않는다 (맥 로컬 그대로)
- 매일 06:00 자동 실행 (데모에서는 ▶ Trigger로 바로 한 주씩 넣는다). 4주차까지 들어오면 이후 실행은 건너뜀
- 같은 store를 CT DAG가 그대로 이어받는다 (Asset 이벤트의 extra로 전달)
"""
from __future__ import annotations

import csv
import json
import os
from datetime import timedelta
from pathlib import Path

import pendulum
from airflow.sdk import Asset, Param, dag, get_current_context, task

MODEL_STORE = Path(os.getenv("MODEL_STORE", "/srv/coldguard/models"))
TRAIN_DIR = Path(os.getenv("TRAIN_DATA_DIR", "/srv/coldguard/train"))
WEEKS = 4
WEEK_LANDED = Asset(name="coldguard_week_landed", uri="file:///srv/coldguard/models/landing")


@dag(
    dag_id="coldguard_week_ingest",
    description="주간 데이터 적재: 5번 파일 다음 주 도착 → CT DAG 자동 시작",
    schedule="0 6 * * *",
    start_date=pendulum.datetime(2026, 12, 1, tz="Asia/Seoul"),
    catchup=False,
    max_active_runs=1,
    default_args={"owner": "coldguard", "retries": 0, "execution_timeout": timedelta(minutes=5)},
    params={"store": Param("ct_auto", pattern=r"^ct_[a-z0-9_]{1,20}$", description="CT 결과 폴더 models/<store>")},
    tags=["coldguard", "mlops", "ct"],
)
def coldguard_week_ingest():
    """주간 적재 DAG: 파일 5를 4주로 나눠 한 번에 한 주씩 넣고, 재학습 DAG를 깨우는 Asset 이벤트를 낸다"""

    @task.short_circuit
    def check_next_week():
        """다음에 넣을 주차를 정한다. 4주차까지 다 들어왔으면 건너뜀"""
        store = get_current_context()["params"]["store"]
        p = MODEL_STORE / store / "landing.json"
        landed = json.loads(p.read_text())["weeks"] if p.exists() else []
        w = len(landed) + 1
        if w > WEEKS:
            print(f"■ 5번 파일 {WEEKS}주차까지 모두 도착함 → 건너뜀 (새로 하려면 store 이름을 바꾸세요)")
            return False
        return {"store": store, "week": w}

    @task(outlets=[WEEK_LANDED])
    def land_next_week(nxt: dict):
        """파일 5에서 그 주차 행 범위를 store 폴더에 기록하고 도착 목록(landing.json)을 갱신한다"""
        store, w = nxt["store"], nxt["week"]
        src = TRAIN_DIR / "tcm5_dataset_5.csv"
        with open(src) as f:
            n = sum(1 for _ in csv.reader(f)) - 1
        lo, hi = (w - 1) * n // WEEKS, w * n // WEEKS
        d = MODEL_STORE / store
        d.mkdir(parents=True, exist_ok=True)
        p = d / "landing.json"
        rec = json.loads(p.read_text()) if p.exists() else {"weeks": []}
        rec["weeks"].append({"week": w, "rows": [lo, hi], "coils": hi - lo,
                             "landed_at": pendulum.now("Asia/Seoul").isoformat()})
        p.write_text(json.dumps(rec, ensure_ascii=False, indent=1))
        print(f"■ 5번 파일 {w}주차 도착: {hi - lo}코일 (행 {lo}~{hi - 1}) → models/{store}/landing.json")
        get_current_context()["outlet_events"][WEEK_LANDED].extra = {"store": store, "week": w}

    land_next_week(check_next_week())


coldguard_week_ingest()
