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

    @task.bash
    def print_date():
        return "date"

    @task
    def count_judgments():
        hook = PostgresHook(postgres_conn_id="coldguard_db")
        rows = hook.get_records(
            "SELECT domain, count(*) FROM tcm.judgment GROUP BY domain ORDER BY domain"
        )
        for domain, n in rows:
            print(f"{domain:<10} {n:,}행")
        return {domain: n for domain, n in rows}

    @task
    def say_hello(counts: dict):
        total = sum(counts.values())
        print(f"안녕 ColdGuard! 분야 {len(counts)}개, 판정 총 {total:,}행")

    counts = count_judgments()
    print_date() >> counts
    say_hello(counts)


hello_coldguard()