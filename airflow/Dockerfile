# ColdGuard용 Airflow 3 이미지
# 공식 이미지에 psql만 더한다 (기존 scripts/load_judgment.sh 재사용)
FROM apache/airflow:3.4.0

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client \
 && apt-get autoremove -yqq --purge \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*
USER airflow
