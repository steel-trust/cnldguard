# 빌드 위치: cam/ (docker-compose.yml 의 cam-ai 서비스 참고)
FROM python:3.12-slim
WORKDIR /srv
COPY detector/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY detector/app.py surface/linear_infer.py ./
EXPOSE 8100
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8100"]
