# 빌드 위치: cam/ (docker-compose.yml 의 cv-worker 서비스)
FROM python:3.12-slim
WORKDIR /srv/cv
COPY worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY worker/main.py worker/surface_rules.py surface/linear_infer.py ./
CMD ["python", "main.py"]
