# airflow/ — 재학습 파이프라인 (Airflow 3)

라벨 데이터가 있는 **로컬 학습 PC에서만** 돌립니다 (서버에서는 돌리지 않음). `docker compose --profile airflow up -d --build` → http://localhost:8081

## DAG

| DAG | 내용 |
|---|---|
| `coldguard_week_ingest` | 주간 데이터 적재. 끝나면 재학습을 시작시키는 신호(asset)를 보냄 |
| `coldguard_ct_weekly` | 주차별 재학습: 회차 고르기 → 재학습·채점 → 게이트 → **사람 승인** → 운영 교체 → 서버 반영 → 요약 |
| `coldguard_retrain_sensor` | 드리프트를 보고(또는 수동으로) 4분야 재학습 → 평가 → 후보 등록. 운영 승격은 관리자 |
| `coldguard_judgment_load` | 판정 결과 적재 |

게이트: 같은 주에서 현행 모델과 비교해 네 분야 모두 재현율 ≥, 오경보 ≤, 놓침 ≤ 이어야 통과. 하나라도 나빠지면 탈락(v11 · v12 탈락, v13 통과).
통과해도 자동 배포하지 않습니다. 엔지니어가 승인(Approve)해야 서버로 갑니다.

## 구성

| 경로 | 내용 |
|---|---|
| `dags/` | DAG 파일 |
| `tests/test_dags.py` | DAG 읽기, 승인 단계 순서, 승인 뒤에만 서버 반영 |
| `initdb/` | MLflow용 DB 만들기 |
| `Dockerfile` | Airflow + sklearn · CatBoost · MLflow |

## 필요한 것

- 라벨 있는 파일 3·4·5 (Zenodo 공개) → `.env`의 `TRAIN_DATA_DIR`
- 기준 모델용 데이터팀 원본 모델(`ColdGuard_Final.pkl`) → `models/v2r/`
- 서버 반영은 `DEPLOY_SERVER`, `DEPLOY_KEY_DIR`을 로컬 학습 PC의 `.env`에서만 지정. 비우면 서버 반영 단계는 아무것도 하지 않습니다.

순서는 `docs/dev/ct_runbook.md`를 봅니다.
