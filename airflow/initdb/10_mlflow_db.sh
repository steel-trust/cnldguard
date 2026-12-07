#!/bin/sh
# airflow-db를 처음 만들 때 한 번: MLflow 전용 계정과 DB (Airflow 메타 DB와 분리)
set -e
if [ -z "$MLFLOW_DB_PASSWORD" ]; then
  echo "MLFLOW_DB_PASSWORD가 .env에 없습니다" >&2
  exit 1
fi
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v pw="$MLFLOW_DB_PASSWORD" <<'SQL'
CREATE ROLE mlflow LOGIN PASSWORD :'pw';
CREATE DATABASE mlflow OWNER mlflow;
SQL
