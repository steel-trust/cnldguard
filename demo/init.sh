#!/bin/bash
# docker compose up 때 한 번 돌고 끝나는 데모 초기화
# 1) 파일 5가 DB에 없으면: Zenodo에서 내려받아 적재 (공개 데이터, CC BY 4.0)
# 2) 판정 결과(demo/db_export) 적재 — 이미 넣은 규칙 버전은 건너뜀
# 여러 번 돌아도 안전하다. 정답 라벨은 load_tcm.sh·load_judgment.sh가 잘라내거나 거부한다
set -euo pipefail
export PGHOST=db PGDATABASE=coldguard PGUSER="$POSTGRES_USER" PGPASSWORD="$POSTGRES_PASSWORD"
export PSQL="psql -v ON_ERROR_STOP=1 -q"
CSV=/data/tcm5_dataset_5.csv
ZENODO="https://zenodo.org/records/11469702/files/tcm5_dataset_5.csv?download=1"

until pg_isready -q; do sleep 1; done

N=$(psql -tAc "SELECT count(*) FROM tcm.coil WHERE data_id = 5")
if [ "$N" = "0" ]; then
  if [ ! -f "$CSV" ]; then
    echo "[init] Zenodo에서 파일 5 내려받는 중"
    curl -fL --retry 3 -o "$CSV.part" "$ZENODO"
    mv "$CSV.part" "$CSV"
  fi
  echo "[init] 파일 5 적재"
  bash /scripts/load_tcm.sh 5 "$CSV"
else
  echo "[init] 파일 5 이미 적재됨 (${N}코일)"
fi

echo "[init] 판정 결과 적재"
bash /scripts/load_judgment.sh /demo/db_export
echo "[init] 완료"
