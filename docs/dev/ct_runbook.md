# 기준 모델 v10과 주차별 CT 실행 안내 (맥 로컬)

학습·채점·CT는 **라벨 데이터가 있는 맥에서만** 돌린다. 서버(EC2)에는 라벨 CSV를 두지 않으므로 서버에서 CT DAG를 돌리면 "라벨 있는 CSV가 없습니다"에서 멈춘다 (의도한 동작).

## 0. 규칙

- 파일 3·4: 학습과 설정 선정. 파일 5: 채점(그리고 주차별 CT의 운영 데이터). 파일 6: 최종 QA 한 번, 맥에서만.
- 저장소에 올리지 않는 것: 라벨 CSV, pkl, `models/`, `.env`.
- 받은 pkl은 **sha256을 확인한 뒤에만** 연다. 스크립트도 다르면 멈춘다.

## 1. 준비물 (팀 공유 드라이브에서 받기)

| 파일 | 둘 곳 | 비고 |
|---|---|---|
| `tcm5_dataset_3.csv`, `_4.csv`, `_5.csv` | `.env`의 `TRAIN_DATA_DIR` 폴더 (예: `~/coldguard-train`) | 라벨 포함. 다운로드 폴더 전체를 마운트하지 말 것 |
| `ColdGuard_Final.pkl` (모델팀 v2 재현) | `models/v2r/` | sha256 `2786b83c65f4575faa5f6ca3953f8c88a0f699a6e048daf0c64cfdacc82573b9` |
| `ColdGuard_feature_builder.py` (모델팀 피처 코드) | `models/v2r/` | 위 pkl과 한 묶음 |

```bash
cd ~/Desktop/project/cnldguard
mkdir -p models/v2r models/diag
shasum -a 256 models/v2r/ColdGuard_Final.pkl   # 위 값과 같은지 확인
chmod 644 models/v2r/*
```

Docker Desktop 메모리는 **6GB 이상** (그 아래면 학습이 SIGKILL로 꺼진다).

## 2. 기준 모델 v10 만들기

모델팀 v2 pkl 그대로 + 경보선 0.5. 파일 5는 채점에만 쓴다.

```bash
docker compose --profile airflow up -d
docker compose --profile airflow run --rm -T airflow python /opt/coldguard/ml/clean_v2.py --fixed
```

기대 결과 (파일 5): 놓침 5, 오경보 51, 정상 1000코일당 2.48. 결과는 `models/v10/{model.pkl, metrics.json}`.

참고 실험 (필요할 때만):
- `clean_v2.py` (옵션 없이): 파일 3·4 교차검증으로 경보선 선정 → 파일 5 오경보 95건으로 기각된 방식
- `cv_alpha.py`: 5번 스탠드 alpha 변경 검증 (파일 5 사용 안 함)

## 3. 주차별 CT

규칙: 5번 파일을 행 순서로 4주로 나눈다. 회차 k는 학습 = 파일 3·4 + 1~k주차, 채점 = k+1주차. 경보선 0.5 고정. 게이트 = 같은 주에서 운영 모델과 비교해 4개 분야 모두 재현율 >=, 오경보/1000 <=, 놓침 <=.

### 방법 A. Airflow (자동 시작 + 사람 승인)

1. `http://localhost:8081`에서 `coldguard_week_ingest`, `coldguard_ct_weekly` 두 DAG를 켠다.
2. `coldguard_week_ingest`를 Trigger (store 기본 `ct_auto`) → 1주차 도착 (학습용으로 쌓임).
3. 다시 Trigger → 2주차 도착 → `coldguard_ct_weekly`가 **자동으로** 1회차를 돈다.
4. 3·4주차도 같은 방식. 게이트를 통과한 회차는 `approve_candidate` 단계에서 멈춘다.
5. 그 단계 → Required Actions → Approve (운영 교체) / Reject (유지). 2시간 응답 없으면 Reject.
6. 다시 하려면 Trigger 화면에서 store를 새 이름으로 (`ct_auto2` 등).

### 방법 B. 터미널 (한 회차씩)

```bash
for k in 1 2 3; do
  docker compose --profile airflow run --rm -T -e PYTHONUNBUFFERED=1 airflow \
    python /opt/coldguard/ml/ct_weekly.py --round $k --dir ct_cli --auto-approve
done
```

한 프로세스로 여러 회차를 돌리면(`--all`) 메모리가 쌓여 꺼질 수 있다. 회차마다 따로 실행한다.

## 4. 결과 보기

- 파일: `models/<store>/state.json` (운영 모델, 회차별 게이트·승인), `models/<store>/v11~v13/metrics.json`
- MLflow `http://localhost:5001`
  - Experiments → `coldguard-<store>`: v10, v11, v12, v13 회차별 성적 (`cand.*` = 새 모델, `active.*` = 같은 주 운영 모델)
  - Model registry → `coldguard-<store>`: v10 `@production`에서 시작, 게이트 통과 모델 `@candidate`, 승인하면 `@production` 이동
  - 화면은 자동 갱신되지 않는다. 승인 뒤에는 새로고침

12/8 기록 결과: v11 탈락(압하 놓침 +1), v12 탈락(작업롤 놓침 +1), v13 통과(놓침 1, 오경보 1, 1000당 0.21 vs v10 1.47).

## 5. 아직 연결되지 않은 것

- 판정기(worker)는 v10 계열 모델을 아직 돌리지 못한다. 그래서 CT DAG는 DB(`tcm.model_version`)와 대시보드를 건드리지 않는다. 연결하려면 worker에 v10 어댑터가 필요하다.
- 게이트는 놓침 1건 증가에도 탈락시킨다. 주 단위 표본이 작으므로 통계적 허용 오차는 다음 버전 과제.

## 관련 문서

- 기준 모델 재검증 보고서: https://claude.ai/artifact/BGRsq2iFwT2sg3FkVJZxYC
- 모델 선택 보고서 (CT 규칙·결과·실험 B): https://claude.ai/artifact/Gmjn7UtxMCrVkcfbHFzESr
