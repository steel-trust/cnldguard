"""Airflow 연결 확인용 예제 DAG: 날짜 출력 → DB 판정 수 세기 → 인사 (운영과 무관)"""
import pendulum
from airflow.sdk import dag, task
from airflow.providers.postgres.hooks.postgres import PostgresHook


@dag(
    dag_id="hello_coldguard",
    description="ColdGuard 첫 DAG: Airflow와 DB 연결 확인",
    schedule=None,
    start_date=pendulum.datetime(2026, 12, 1, tz="Asia/Seoul"),
    catchup=False,
    tags=["coldguard", "study"],
)
def hello_coldguard():
    """Airflow·DB 연결이 되는지 확인하는 예제 DAG"""

    @task.bash
    def print_date():
        """bash로 날짜를 출력한다"""
        return "date"

    @task
    def count_judgments():
        """분야별 판정 행 수를 센다"""
        hook = PostgresHook(postgres_conn_id="coldguard_db")
        rows = hook.get_records(
            "SELECT domain, count(*) FROM tcm.judgment GROUP BY domain ORDER BY domain"
        )
        for domain, n in rows:
            print(f"{domain:<10} {n:,}행")
        return {domain: n for domain, n in rows}

    @task
    def say_hello(counts: dict):
        """판정 수 합계를 로그에 남긴다"""
        total = sum(counts.values())
        print(f"안녕 ColdGuard! 분야 {len(counts)}개, 판정 총 {total:,}행")

    counts = count_judgments()
    print_date() >> counts
    say_hello(counts)


hello_coldguard()