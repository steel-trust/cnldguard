#!/bin/bash
# 사용법 (저장소 폴더에서): bash scripts/load_tcm.sh 5 ~/Downloads/tcm5_dataset_5.csv
# - CSV 앞 51열(센서·조건)만 DB로 보낸다. 정답(Anomaly) 열 16개는 여기서 잘려서 DB에 들어가지 않는다.
# - 데이터셋 6은 QA 전용이라 거부한다.
set -euo pipefail

ID="${1:-}"; CSV="${2:-}"
case "$ID" in
  3|4|5) ;;
  *) echo "데이터셋 번호는 3, 4, 5만 됩니다 (6은 QA 전용이라 적재 금지)"; exit 1 ;;
esac
[ -f "$CSV" ] || { echo "파일이 없습니다: $CSV"; exit 1; }

# 열 순서 확인: 51번째 열이 motor_power_5, 52번째부터 정답 열이어야 한다
COL51=$(head -1 "$CSV" | cut -d, -f51 | tr -d '\r')
[ "$COL51" = "motor_power_5" ] || { echo "열 순서가 예상과 다릅니다 (51번째 열: $COL51)"; exit 1; }

PSQL="${PSQL:-docker compose exec -T db psql -v ON_ERROR_STOP=1 -U coldguard -d coldguard -q}"
DIR="$(cd "$(dirname "$0")" && pwd)"
# 성공·실패와 관계없이 끝나면 임시 표를 지운다 (CSV 원본이 DB에 남지 않게)
trap '$PSQL -c "DROP TABLE IF EXISTS stg.raw" >/dev/null 2>&1 || true' EXIT

echo "1/3 임시 표 만들기"
$PSQL < "$DIR/load_tcm_stage.sql"
echo "2/3 CSV 보내기 (센서·조건 51열만)"
cut -d, -f1-51 "$CSV" | tr -d '\r' | $PSQL -c "\copy stg.raw FROM pstdin WITH (FORMAT csv, HEADER true)"
echo "3/3 나눠 넣기 + 검증"
$PSQL -v data_id="$ID" < "$DIR/load_tcm.sql"
