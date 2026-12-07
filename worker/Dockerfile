FROM python:3.12-slim
WORKDIR /srv/worker
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app/ ./app/
# 맥에서 만든 파일이 600 권한이어도 worker 계정이 읽을 수 있게
RUN chmod -R a+rX /srv/worker/app
# 데이터팀 피처 코드(ml/)와 모델 파일(models/)은 compose에서 읽기 전용으로 연결한다 (이미지에 굽지 않음)
RUN useradd --system --uid 10001 worker
USER worker
ENV PYTHONUNBUFFERED=1 PYTHONPATH=/srv/worker/app
CMD ["python", "-m", "main"]
