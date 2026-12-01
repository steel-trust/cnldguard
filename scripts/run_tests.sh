#!/bin/bash
# 사용법 (저장소 폴더에서): bash scripts/run_tests.sh
#   특정 파일만:            bash scripts/run_tests.sh tests/test_unit.py
#   이름으로 골라서:        bash scripts/run_tests.sh -k approval
# 일회용 테스트 DB를 띄워 pytest를 돌리고, 끝나면 테스트 컨테이너만 지운다 (시연 DB는 그대로)
set -uo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_BAKE=false            # 빌드가 'bake definitions'에서 멈추는 문제 회피
C="docker compose -f docker-compose.test.yml"

echo "▶ 테스트 이미지 준비 (처음 한 번은 1~2분)"
$C build -q || { echo "빌드 실패"; exit 1; }

echo "▶ 테스트 실행"
$C run --rm test pytest "$@"
code=$?

$C down --remove-orphans >/dev/null 2>&1
if [ $code -eq 0 ]; then echo "✅ 모든 테스트 통과"; else echo "❌ 실패한 테스트가 있습니다 (위 FAILED 줄 확인)"; fi
exit $code
