# MLflow 추적 서버 (실험 기록·비교 화면). 기록은 airflow-db의 mlflow DB, 파일은 mlflow_artifacts 볼륨
FROM python:3.12-slim
RUN pip install --no-cache-dir "mlflow==3.16.*" "psycopg2-binary==2.9.*"
EXPOSE 5000
