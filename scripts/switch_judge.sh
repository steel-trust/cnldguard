#!/usr/bin/env bash
# 판정 방식 전환 (파일 5 재생 기준)
#   worker [태그=v3] : 태그 모델을 관리자 이름으로 승인(promote) → 분야별 새 실행을 켬 → 판정기가 처음부터 판정
#   a                : 직전 모델로 되돌림(rollback) → 미리 적재된 판정 실행(A안)을 다시 켬
# .env의 JUDGE_MODE도 같이 바꾸고 api를 다시 띄워야 한다 (안내가 마지막에 나온다)
set -euo pipefail
cd "$(dirname "$0")/.."
MODE="${1:-}"; TAG="${2:-v3}"
case "$MODE" in worker|a) ;; *) echo "사용: bash scripts/switch_judge.sh worker [태그] | a" >&2; exit 1;; esac
docker compose exec -T db sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' _ \
  -v mode="$MODE" -v tag="$TAG" < scripts/switch_judge.sql
if [ "$MODE" = worker ]; then
  echo "다음: .env에 JUDGE_MODE=worker → docker compose --profile worker up -d --build api worker"
else
  echo "다음: .env에 JUDGE_MODE=a → docker compose up -d api && docker compose stop worker"
fi
