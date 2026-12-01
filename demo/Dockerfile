# 데모 초기화 전용 이미지: psql(적재) + curl(공개 데이터 내려받기)
FROM postgres:18
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
