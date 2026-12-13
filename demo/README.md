# demo/ — 데모 초기화

`docker compose up` 때 `init` 컨테이너가 한 번 돌고 끝납니다. 여러 번 돌아도 안전합니다.

1. DB에 파일 5가 없으면 Zenodo에서 받아(`data/`) 적재합니다. 정답 열은 잘라 냅니다.
2. 미리 계산한 판정 결과(`db_export/`)를 적재합니다. 이미 넣은 규칙 버전은 건너뜁니다.

| 경로 | 내용 |
|---|---|
| `init.sh` | 초기화 스크립트 |
| `Dockerfile` | psql · curl이 든 작은 이미지 |
| `db_export/judgment_*.csv` | 분야별 판정 결과 (확률 · 판정 · 근거 수치, 정답 라벨 없음) — 운영 모델 **v13** (sha256 `8b8c4d…`), 판정기와 같은 방식으로 계산 |
| `db_export/rules.json` · `metrics.json` | 규칙 정보와 성능 지표 (파일 5 4주차 = v13이 학습에 쓰지 않은 구간) |

새 판정 결과로 바꾸려면 `db_export/`의 파일을 바꿔 커밋합니다. 다음 `docker compose up` 때 새 규칙 버전이 적재됩니다.

## 만드는 법

`ml/export_judgments.py`로 만듭니다 (로컬 학습 PC의 airflow 컨테이너, 모델 파일과 라벨 CSV 필요). 실행 명령은 그 파일 맨 위에 있습니다.
규칙 이름이 서버 판정기 등록과 같아서(`<분야>-<모델>-v13_8b8c4d`), 이미 v13 판정기가 돌고 있는 DB에서는 적재를 건너뜁니다.
파일 5의 1~3주차 행은 v13이 학습에 쓴 구간이라 `in_training=True`입니다.

예전 v2 결과로 띄워 둔 내 PC는 다음 `docker compose up` 때 v13이 적재되고 그쪽으로 바뀝니다.
