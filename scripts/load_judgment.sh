#!/bin/bash
# 사용법 (저장소 폴더에서): bash scripts/load_judgment.sh ~/Downloads/db_export
# 데이터팀 db_export 폴더의 판정 결과를 DB에 넣는다 (파일 5, 분야별 규칙·실행·판정·성능 요약)
# - 파일 5가 먼저 적재되어 있어야 한다 (scripts/load_tcm.sh 5 ...)
# - 같은 규칙 버전을 두 번 넣으면 건너뛴다
# - 정답 라벨 열(Anomaly_*, y_*)이 있으면 거부한다
set -euo pipefail

IN="${1:-}"
[ -d "$IN" ] || { echo "폴더가 없습니다: $IN"; exit 1; }
[ -f "$IN/rules.json" ] || { echo "rules.json이 없습니다: $IN"; exit 1; }

PSQL="${PSQL:-docker compose exec -T db psql -v ON_ERROR_STOP=1 -U coldguard -d coldguard -q}"
HERE="$(cd "$(dirname "$0")" && pwd)"
trap '$PSQL -c "DROP TABLE IF EXISTS stg.jd" >/dev/null 2>&1 || true' EXIT

RULES="$(cat "$IN/rules.json")"
METRICS="$(cat "$IN/metrics.json" 2>/dev/null || echo '{}')"

shopt -s nullglob
FILES=("$IN"/judgment_*_d5.csv)
[ ${#FILES[@]} -gt 0 ] || { echo "judgment_*_d5.csv 파일이 없습니다"; exit 1; }

for f in "${FILES[@]}"; do
  base=$(basename "$f" .csv)              # judgment_bearing_bearing-catboost-v1_d5
  rest=${base#judgment_}; rest=${rest%_d5}
  domain=${rest%%_*}; rule=${rest#*_}
  header=$(head -1 "$f" | tr -d '\r')

  if echo ",$header" | grep -Eq ',(Anomaly|y_)'; then echo "정답 라벨 열이 들어 있습니다: $f"; exit 1; fi
  for need in row_num stand score decision; do
    echo ",$header," | grep -q ",$need," || { echo "필수 열 $need 가 없습니다: $f"; exit 1; }
  done

  cols=$(echo "$header" | awk -F, '{for(i=1;i<=NF;i++){gsub(/[^A-Za-z0-9_]/,"",$i); printf "%s\"%s\" text", (i>1?", ":""), $i}}')
  echo "[$domain] $rule"
  $PSQL -c "SET client_min_messages = warning; DROP TABLE IF EXISTS stg.jd; CREATE TABLE stg.jd ($cols)"
  tr -d '\r' < "$f" | $PSQL -c "\copy stg.jd FROM pstdin WITH (FORMAT csv, HEADER true)"
  $PSQL -v domain="$domain" -v rule="$rule" -v rules="$RULES" -v metrics="$METRICS" < "$HERE/load_judgment.sql"
done
echo "판정 적재 끝. 경보 만들기: docker compose exec -T db psql -U coldguard -d coldguard -c \"SELECT * FROM tcm.feed_alarms(5::smallint, 1999, 2999)\""
