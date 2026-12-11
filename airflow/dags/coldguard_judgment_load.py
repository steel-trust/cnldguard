"""ColdGuard 판정 결과 적재 DAG (Airflow 3)

check_export → load_domain × 4 → verify_load
"""
import csv
import json
import re
from datetime import timedelta
from pathlib import Path

import pendulum
from airflow.providers.postgres.hooks.postgres import PostgresHook
from airflow.sdk import dag, task

EXPORT_DIR = Path("/demo/db_export")
CONN_ID = "coldguard_db"

# 파일 5 판정만 허용 (파일 6이 섞이면 여기서 막힘)
FILE_RE = re.compile(r"^judgment_(workroll|bearing|electrical|reduction)_([a-z0-9.-]+)_d5\.csv$")
# 정답 라벨 열 (Anomaly_*, y_*)
LABEL_RE = re.compile(r"^(anomaly|y_)", re.IGNORECASE)
REQUIRED_COLS = {"row_num", "stand", "score", "decision"}
# 분야별 기대 판정 행 수 (파일 5: 20,005코일)
EXPECTED_ROWS = {"workroll": 100025, "bearing": 100025, "electrical": 100025, "reduction": 20005}


@dag(
    dag_id="coldguard_judgment_load",
    description="ColdGuard 판정 결과 검사 → 적재 → 검증",
    schedule=None,
    start_date=pendulum.datetime(2026, 12, 1, tz="Asia/Seoul"),
    catchup=False,
    default_args={"owner": "coldguard", "retries": 1, "retry_delay": timedelta(seconds=30)},
    tags=["coldguard", "judgment"],
)
def coldguard_judgment_load():
    """미리 계산한 판정 결과(demo/db_export)를 DB에 적재하는 DAG (A안 재판정 적재)"""

    @task(task_id="check_export")
    def check_export() -> list[str]:
        """rules.json과 분야별 판정 파일이 있는지, 파일 이름이 규칙과 맞는지 확인하고 적재할 파일 목록을 돌려준다"""
        rules_path = EXPORT_DIR / "rules.json"
        if not rules_path.is_file():
            raise FileNotFoundError(f"rules.json이 없습니다: {rules_path}")
        rules = {r["rule_version"]: r["domain"]
                 for r in json.loads(rules_path.read_text(encoding="utf-8"))}

        files = []
        for path in sorted(EXPORT_DIR.glob("*.csv")):
            m = FILE_RE.match(path.name)
            if not m:
                raise ValueError(f"이름 규칙에 맞지 않는 파일 (파일 5만 허용): {path.name}")
            domain, rule = m.groups()
            if rules.get(rule) != domain:
                raise ValueError(f"rules.json에 없거나 분야가 다른 규칙: {path.name}")

            with path.open(newline="", encoding="utf-8") as f:
                header = [h.strip() for h in next(csv.reader(f))]
            labels = [h for h in header if LABEL_RE.match(h)]
            if labels:
                raise ValueError(f"정답 라벨 열이 있습니다: {path.name} {labels}")
            missing = REQUIRED_COLS - set(header)
            if missing:
                raise ValueError(f"필수 열이 없습니다: {path.name} {sorted(missing)}")

            print(f"[OK] {domain:<10} {rule}")
            files.append(path.name)

        if not files:
            raise FileNotFoundError("judgment_*_d5.csv 파일이 없습니다")
        return files

    # 분야마다 임시 폴더에 그 분야 파일만 두고, 기존 적재 스크립트를 그대로 부른다
    @task.bash(task_id="load_domain", max_active_tis_per_dag=1, retries=2,
               retry_delay=timedelta(seconds=30))
    def load_domain(file_name: str) -> str:
        """분야 파일 하나를 임시 폴더로 복사해 적재 스크립트로 넣는 bash 명령을 만든다"""
        return f"""
set -euo pipefail
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cp "{EXPORT_DIR}/rules.json" "$WORK/"
cp "{EXPORT_DIR}/metrics.json" "$WORK/" 2>/dev/null || true
cp "{EXPORT_DIR}/{file_name}" "$WORK/"
export PGHOST=db PGPORT=5432 PGDATABASE=coldguard
export PGUSER="$COLDGUARD_DB_USER" PGPASSWORD="$COLDGUARD_DB_PASSWORD"
echo "적재 시작: {file_name}"
PSQL="psql -v ON_ERROR_STOP=1 -q" bash /scripts/load_judgment.sh "$WORK"
"""

    # load_judgment.sql은 행 수가 틀려도 ROLLBACK 후 정상 종료(\quit)한다.
    # Airflow가 실패를 알 수 있도록 DB를 직접 보고 한 번 더 확인한다
    @task(task_id="verify_load")
    def verify_load(files: list[str]) -> dict:
        """적재 뒤 규칙별 판정 행 수와 점검(inspect) 수를 기대값과 대조한다"""
        expected = {FILE_RE.match(f).group(1): FILE_RE.match(f).group(2) for f in files}
        hook = PostgresHook(postgres_conn_id=CONN_ID)
        rows = hook.get_records("""
            SELECT r.domain, r.rule_version, r.run_id,
                   count(j.judgment_id) AS n,
                   count(j.judgment_id) FILTER (WHERE j.decision = 'inspect') AS inspect
              FROM tcm.model_run r
              LEFT JOIN tcm.judgment j ON j.run_id = r.run_id
             WHERE r.data_id = 5 AND r.is_active
             GROUP BY r.domain, r.rule_version, r.run_id
        """)
        active = {d: {"rule": rv, "run_id": rid, "rows": n, "inspect": ins}
                  for d, rv, rid, n, ins in rows}

        problems = []
        for domain, rule in expected.items():
            got = active.get(domain)
            if got is None:
                problems.append(f"{domain}: 활성 실행이 없습니다")
            elif got["rule"] != rule:
                problems.append(f"{domain}: 활성 규칙이 {got['rule']} 입니다 (기대 {rule})")
            elif got["rows"] != EXPECTED_ROWS[domain]:
                problems.append(f"{domain}: 판정 {got['rows']}행 (기대 {EXPECTED_ROWS[domain]})")
            else:
                print(f"[OK] {domain:<10} {rule:<22} run {got['run_id']}  "
                      f"판정 {got['rows']:,}행  inspect {got['inspect']:,}")

        if problems:
            raise ValueError("적재 검증 실패\n" + "\n".join(problems))
        return active

    files = check_export()
    loaded = load_domain.expand(file_name=files)
    loaded >> verify_load(files)


coldguard_judgment_load()