# demo/ — 데모 초기화

`docker compose up` 때 `init` 컨테이너가 한 번 돌고 끝납니다. 여러 번 돌아도 안전합니다.

1. DB에 파일 5가 없으면 Zenodo에서 받아(`data/`) 적재합니다. 정답 열은 잘라 냅니다.
2. 미리 계산한 판정 결과(`db_export/`)를 적재합니다. 이미 넣은 규칙 버전은 건너뜁니다.

| 경로 | 내용 |
|---|---|
| `init.sh` | 초기화 스크립트 |
| `Dockerfile` | psql · curl이 든 작은 이미지 |
| `db_export/judgment_*.csv` | 분야별 판정 결과 (확률 · 판정, 정답 라벨 없음) — 데이터팀 v2 모델 기준 |
| `db_export/rules.json` · `metrics.json` | 규칙 정보와 성능 지표 |

새 판정 결과로 바꾸려면 `db_export/`의 파일을 바꿔 커밋합니다. 다음 `docker compose up` 때 새 규칙 버전이 적재됩니다.
