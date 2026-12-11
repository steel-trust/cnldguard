# ColdGuard용 Airflow 3 이미지
# 공식 이미지에 psql(기존 scripts/load_judgment.sh 재사용) + 재학습 라이브러리(ml/train.py)를 더한다
FROM apache/airflow:3.4.0

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client openssh-client \
 && apt-get autoremove -yqq --purge \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*
USER airflow
# 데이터팀 학습 환경과 같은 버전 (판정기 worker/requirements.txt와 맞춤)
RUN pip install --no-cache-dir "scikit-learn==1.9.0" "catboost==1.2.10" "mlflow==3.16.*" joblib pandas numpy
