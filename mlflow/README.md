# mlflow/ — 모델 기록 서버

재학습 실험과 모델 버전을 기록하는 MLflow 서버 이미지입니다. Airflow와 같이 켜집니다(`--profile airflow`). http://localhost:5001 (macOS는 5000번을 AirPlay가 써서 5001).

- 운영 후보는 `@production` 별칭으로 표시합니다. 실제로 서버가 쓰는 모델은 서버 DB의 `model_version`이 정합니다.
- 기록 DB는 `airflow-db` 안의 MLflow용 DB(`airflow/initdb/`), 파일은 `mlflow_artifacts` 볼륨에 둡니다.
