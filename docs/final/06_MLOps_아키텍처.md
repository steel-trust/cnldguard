# ColdGuard AI MLOps 아키텍처 (최종)

Dec 6, 2026 · @Dohyeon

AWS 서버 1대의 docker compose 위에 서비스 영역과 MLOps 영역을 나눠 올린다. MLOps는 드리프트 감지 → 재학습 → 평가 게이트 → 관리자 승인 → 재판정 적재까지 한 흐름으로 돈다.

## 최종 구성 (12/11)

재학습·승인은 맥의 Airflow·MLflow에서, 판정은 운영 서버에서 돌고, 사람이 Airflow에서 승인한 모델만 서버로 자동 반영됩니다. 12/11 실서버 리허설에서 ct\_auto v13을 승인해 운영 모델이 `v13_8b8c4d`로 바뀌었고, 판정기가 새 모델로 판정하는 것까지 확인했습니다. 아래 1\~6절은 12/6 설계 당시 내용이고, 최종 구성은 이 절이 우선합니다.

| 단계 | 어디서 | 무엇을 | 결과가 남는 곳 |
| --- | --- | --- | --- |
| 1. 주간 적재 | 맥 Airflow `coldguard_week_ingest` | 파일 5를 4주로 나눠 한 주씩 넣음(라벨 없음) | 주차 데이터, Asset 이벤트 |
| 2. 재학습 | 맥 Airflow `coldguard_ct_weekly` (주차가 들어오면 자동 시작) | 회차 k 학습 = 파일 3·4 + 1\~k주차, 경보선 0.5 고정 | MLflow 실험, 모델 파일 |
| 3. 게이트 | `retrain_and_score` | k+1주차 채점: 4분야 재현율 ≥, 오경보/1000 ≤, 놓침 ≤ (현행과 비교) | MLflow 지표, metrics.json |
| 4. 사람 승인 | Airflow Required Actions `approve_candidate` | 엔지니어가 변화량을 보고 Approve 또는 Reject | Airflow 기록 |
| 5. 승격 | `promote` | MLflow 레지스트리 `coldguard-<store>` @production 지정 | MLflow |
| 6. 서버 반영 | `deploy_to_server` → `publish_ct_model.sh` → 서버 `register_published_model.sh` | sha256 대조 → 판정기 이미지에서 모델 열기 시험 → DB 등록 → 판정기 전환. 못 열면 운영 모델 유지(exit 3) | 서버 모델 저장소, `model_version`·`model_run` |
| 7. 판정·경보 | 서버 코일 판정기(worker) | 승인(active) 버전 + sha256 일치 파일만 열어 재생 위치부터 판정 | `judgment`, `alarm` |

**CT 결과 (파일 5 주차별)**: v11 탈락(압하 놓침 +1), v12 탈락(작업롤 놓침 +1), v13 통과(4주차 놓침 1, 오경보 1, 정상 1000코일당 0.21 vs v10 1.47). 경보선 자동 조정(실험 B)은 놓침이 늘어 기각했습니다.

**설계 대비 바뀐 점**

- Airflow·MLflow는 서버가 아니라 맥에서만 돕니다. 서버에는 승인된 모델 파일만 갑니다.
- 재학습 시작은 드리프트(PSI) 감지 대신 주차 데이터 도착(Asset)으로 정했습니다. `drift_check`·`retrain_sensor`는 남아 있지만 운영 흐름에는 쓰지 않습니다.
- 승인은 대시보드 버튼이 아니라 Airflow 사람 승인(HITL)에서 합니다. 웹 담당자와 합의해 대시보드에는 모델 관리 화면을 넣지 않았습니다. 되돌리기는 서버 `switch_judge.sh`.
- 모델 레지스트리는 MLflow(@production)와 서버 DB(`model_version`·`model_run`)를 함께 씁니다. 운영 중인 모델은 서버 DB가 정합니다.
- 재판정 적재 DAG 대신 서버 판정기가 새 모델로 재생 위치부터 판정합니다.
- 12/11 장애에서 배운 것: 학습 환경과 판정기 환경의 패키지 버전이 달라 모델을 못 열었습니다. 판정기에 pyarrow·pandas 버전을 고정하고, 전환 전 열기 시험을 넣었습니다.

## 1. 전체 구성

&#91;embedded content: MLOps 아키텍처 · 서버 1대, 프로필 2개, 외부 연결 4개\]

밖에서 들어오는 길은 네 가지다. 대시보드만 공개되고, Airflow·MLflow 화면은 SSH 터널로만 본다. 운영 모델을 정하는 곳은 PostgreSQL 하나다.

## 2. 구성 원칙

1. **서버 1대, compose 프로필 2개.** 기본(`docker compose up`)은 지금 서비스(DB·API·웹)만 띄운다. MLOps는 `--profile airflow`를 붙일 때만 뜬다. MLOps가 멈춰도 대시보드는 영향이 없다.
2. **저장소 역할을 나눈다.** 실험 기록은 MLflow, "어떤 모델이 운영 중인지"는 PostgreSQL 레지스트리가 맡는다. 운영 규칙(분야별 운영 모델 1개, 승인 필수)은 DB가 강제한다.
3. **밖으로 여는 건 대시보드(:8080) 하나다.** Airflow(:8081)와 MLflow(:5000)는 127.0.0.1에만 열고, 시연 때 SSH 터널로 접속한다.
4. **GPU 학습은 서버 밖(Colab)에서 한다.** 서버에는 학습된 모델 파일만 올라오고, 쓰기 전에 sha256을 확인한다.

## 3. 구성 요소

새로 만드는 컨테이너는 MLflow 하나다. Airflow와 Airflow 전용 DB는 팀원 브랜치(`feat/airflow`)에 이미 있다.

| 구성 요소 | 역할 | 포트 | 프로필 | 상태 (12/6) |
| --- | --- | --- | --- | --- |
| `db` (PostgreSQL 18) | 판정·경보 + 레지스트리(`model_version`, `drift_check`, `retrain_job`) | 127.0.0.1:5432 | 기본 | **완료** — 표 3개·승격/롤백 함수·`coldguard_ml` 계정, v2 기준선 4개 active (테스트 11개 통과) |
| `api` (FastAPI) | 기존 API 19개 + 승격·롤백·드리프트 조회 API | 내부 | 기본 | 기존 있음. MLOps API 만들 것 |
| `web` (대시보드) | 모델 버전·드리프트 화면, 승인·롤백 버튼 | 8080 (공개) | 기본 | 기존 있음. MLOps 화면 만들 것 |
| `airflow` (Airflow 3, LocalExecutor) | DAG 실행: `retrain_sensor`, `coldguard_judgment_load` | 127.0.0.1:8081 | airflow | **뼈대 완료** — `retrain_sensor` 실행 성공. `train` 자리만 비어 있음 |
| `airflow-db` (PostgreSQL 17) | Airflow 메타 DB + MLflow 기록 DB(별도 DB) | 내부 | airflow | **완료** — mlflow 계정·DB 추가 |
| `mlflow` | 실험 기록·비교 화면 | 127.0.0.1:5001 (맥 5000번은 AirPlay) | airflow | **완료** — MLflow 3.16, 화면 확인 |
| 모델 저장소 (볼륨) | 모델 파일(pkl·onnx) 보관, sha256으로 검사 | — | — | **완료** — `./models` → `/srv/coldguard/models`, v2 pkl 보관 |
| `ml/` 코드 | `features.py`, `train.py`, `evaluate.py`, `drift.py` | — | — | 만들 것 (데이터팀 노트북을 스크립트로) |
| Colab | YOLO 학습 (GPU) | — | 서버 밖 | CV 팀 |
| GitHub Actions | 누출 검사·테스트·배포 | — | 서버 밖 | 있음. 학습 코드 테스트 추가 |

## 4. 재학습 한 번이 도는 순서

&#91;embedded content: 재학습 흐름 · 판단 2개, 사람 승인 1번\]

사람이 개입하는 곳은 관리자 승인 한 번뿐이다. 게이트에서 떨어진 모델은 기록만 남고 운영 모델은 바뀌지 않는다.

| 단계 | 누가 | 무엇을 | 결과가 남는 곳 |
| --- | --- | --- | --- |
| 1. 드리프트 확인 | `retrain_sensor` DAG | 판정 구간의 피처별 PSI 계산 | `drift_check` |
| 2. 재학습 | `retrain_sensor` → `train.py` | 기준을 넘으면 DS3·4로 다시 학습 | 모델 저장소, MLflow |
| 3. 평가 게이트 | `retrain_sensor` → `evaluate.py` | 같은 테스트셋(DS5)에서 현행과 비교 | MLflow (지표) |
| 4. 후보 등록 | `retrain_sensor` | 통과하면 candidate, 떨어지면 rejected | `model_version`, `retrain_job` |
| 5. 승인 | 관리자 (대시보드 → API) | candidate → active, 이전 active → retired | `model_version`, 새 `model_run` |
| 6. 재판정 적재 | API → `coldguard_judgment_load` DAG | 새 모델의 판정 적재와 행 수 검증 | `judgment` |
| 7. 경보 | 기존 DB 트리거 | 새 판정으로 경보 생성·묶음 | `alarm` |

롤백은 5단계와 같은 절차로 직전 retired 버전을 다시 active로 만든다.

## 5. 저장소 역할과 보안 규칙

하나의 사실은 한 곳에만 둔다. 같은 정보를 두 곳에 쓰면 어긋난다.

| 저장소 | 담는 것 | 담지 않는 것 |
| --- | --- | --- |
| PostgreSQL `tcm` | 판정, 경보, 모델 버전과 상태(후보·운영·퇴역·거부), 승인자, 드리프트 기록, 재학습 작업 | 모델 파일, 정답 라벨 |
| MLflow | 학습마다 파라미터, 지표, 데이터 버전, 코드 커밋 | "운영 중" 표시 (DB가 정함) |
| 모델 저장소 (볼륨) | 모델 파일. 경로와 sha256은 `model_version`에 기록 | git에 올리지 않음 |
| 학습 컨테이너 안 | 학습에 쓰는 정답 라벨 | API·DB 판정 테이블에는 절대 보내지 않음 |

보안 규칙

- DB 계정을 역할별로 나눈다. Airflow는 소유자 계정(`coldguard`) 대신 전용 역할 `coldguard_airflow`로 접속하고, 필요한 권한만 갖는다.
- 승격·롤백은 관리자만 할 수 있다. API는 권한이 없으면 403, 상태가 맞지 않으면 409를 돌려준다.
- 모델 파일을 불러오기 전에 sha256을 레지스트리 값과 비교하고, 다르면 거부한다.
- 파일 6은 쓰지 않는다. 판정 적재 DAG는 파일 5 이름 규칙과 라벨 열 검사로 막는다.
- 비밀값은 `.env`에만 둔다. `.env.example`의 데모 값은 로컬 전용이고 서버에서는 다른 값을 쓴다.
- Airflow `standalone` 모드는 관리자 비밀번호를 로그에 출력한다. 서버 로그는 공유하지 않는다.

## 6. 만드는 순서

뼈대를 먼저 돌리고 알맹이를 하나씩 끼운다. 각 단계는 혼자 돌아가는 상태로 끝난다.

1. **브랜치 정리**: main에서 `feat/mlops`를 만들고 `feat/airflow`의 파일 5개만 가져온다. Airflow 전용 DB 역할을 만들고, 적재 실패 시 0이 아닌 코드로 끝나게 고친다.
2. **MLflow 추가**: compose에 `mlflow` 서비스를 `airflow` 프로필로 넣는다. 기록은 `airflow-db`의 별도 DB, 파일은 모델 저장소 볼륨에 둔다.
3. **레지스트리 테이블**: `db/09_mlops.sql`에 `model_version`, `drift_check`, `retrain_job`을 만들고, 현행 v2 4개를 등록한다.
4. **`retrain_sensor` 뼈대**: 4단계를 빈 작업으로 만들어 Airflow UI에서 끝까지 초록색으로 도는지 확인한다.
5. **알맹이 끼우기**: `train.py` → `evaluate.py` → `drift.py` 순서로 빈 작업을 바꾼다. 데이터팀 최종 모델(12/8)이 나오면 새 버전으로 등록한다.
6. **승인과 연결**: 승격·롤백 API와 대시보드 버튼을 만들고, 승인되면 `coldguard_judgment_load` DAG를 실행한다.

일정과 예산은 MLOps 구현 계획서를 따른다.
