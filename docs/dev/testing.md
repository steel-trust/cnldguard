# 테스트 모음 (ColdGuard AI)

테스트는 구성 요소마다 각자의 `tests/` 폴더에 있다. 코드 옆에 두어야 import·CI가 단순해서 한 곳으로 모으지 않았다.
자세한 목적·실패 기록은 테스트 계획서(팀 문서)를 본다. 이 파일은 저장소 안의 목차다.

## 어디에 무엇이 있나

| 폴더 | 종류 | 무엇을 지키나 | 실행 환경 |
|---|---|---|---|
| [`ml/tests/`](../../ml/tests) | 단위 | 재학습 주차·회차·게이트 규칙, 피처 계산(fs_v2·fs_v2n), 모델 파일 sha256 | CI (모델·데이터 없이) |
| [`ml/tests/integration/`](../../ml/tests/integration) | 모델 통합 | 실제 v10 모델로 판정기 방식(100코일 묶음) = 한 번에 계산 | 맥 airflow 컨테이너 |
| [`worker/tests/`](../../worker/tests) | 단위 | 판정기 안전장치(승인 모델·sha256·저장소 밖 파일 거부), 판정 행 만들기 | CI |
| [`api/tests/`](../../api/tests) | 단위·DB·시나리오 | 로그인·권한, 재생 위치 이후 미래 데이터 차단, 경보·조치·승인, 모델 전환 | CI (일회용 테스트 DB) |
| [`deploy/tests/`](../../deploy/tests) | 배포 스크립트 | pull 방식 자동 배포: 새 커밋 적용, 손으로 바꾼 파일·DB 변경 시 멈춤, health 실패 시 되돌림, 꺼진 컨테이너 다시 띄움 | CI (가짜 git·docker) |
| [`airflow/tests/`](../../airflow/tests) | 파이프라인 | DAG 읽기, 재학습 → 게이트 → **사람 승인** → 교체 순서 | 맥 airflow 컨테이너 |

**데이터 누수 검사** [`ml/tests/test_leakage.py`](../../ml/tests/test_leakage.py): 선정 모델(v10)은 원본 CSV에서 정답 컬럼을 지운 뒤 피처를 만든다(X/Y 파일 분리 아님). 그래서 정답이 없을 때·정답 A·정답 B 세 경우의 피처, 새 제품 등록 통계, 학습 정상 기준(Ridge·제품 보정)이 완전히 같은지 확인한다. 피처에 정답을 일부러 섞으면 실패하는 것까지 확인함.

테스트용 가짜 코일은 [`ml/tests/synth.py`](../../ml/tests/synth.py)가 만든다 (컬럼은 실제 원본과 같고 정답 라벨 없음).
정답 라벨 CSV·모델 파일·파일 6은 어떤 테스트에도 쓰지 않는다.

## TDD로 만든 것 (테스트 먼저 → 실패 확인 → 코드 → 통과)

| # | 대상 | 테스트 | 코드 |
|---|---|---|---|
| 1 | 주차 나누기·회차 범위·게이트 | `ml/tests/test_ct_rules.py` `test_week_of_*` `test_round_*` `test_gate_*` | `ml/ct_rules.py` |
| 2 | 다음 회차 고르기 | `test_next_round`, `test_next_round_rejects_out_of_order` | `ct_rules.next_round` → Airflow `which_round` |
| 3 | 모델 파일 sha256 대조 | `test_check_sha256_*` | `ct_rules.check_sha256` → `ml/ct_weekly.py` |
| 4 | 판정기 인자 맞추기 | `worker/tests/test_model_cache.py` `test_batch_kwargs_*` | `worker/app/main.py` `batch_kwargs` |
| 5 | 세션 비밀값 검사 | `api/tests/test_unit.py` `test_session_secret_*` | `api/app/main.py` `session_secret` |
| 6 | 새 제품 자동 등록 | `ml/tests/test_fs_v2n.py` | `ml/fs_v2n.py` |
| 7 | 빈 센서값 버그 (51열 × 빈 값·무한대, 86개 실패에서 시작) | `test_one_bad_sensor_value_holds_only_that_coil`, `test_bad_coil_is_held_by_predict`, `test_bad_sensor_in_warmup_is_held_and_not_learned` | `ml/fs_v2.py` `features_of`, `ml/fs_v2n.py` |
| 8 | pull 방식 자동 배포 (9개 실패에서 시작, 되돌린 커밋 반복 배포 막기 1개 추가) | `deploy/tests/test_gitops_pull.py` | `scripts/gitops_pull.sh` |

나머지 테스트는 이미 있던 코드의 동작을 고정한 특성 테스트다 (예: 묶음으로 끊어도 결과 동일, 승인 안 된 모델은 열지 않음).

## 실행

```bash
# API 단위·DB·시나리오 (일회용 테스트 DB, 시연 DB는 안 건드림)
bash scripts/run_tests.sh

# ml·판정기 단위 (CI와 같음)
cd ml && python -m pytest -q && cd ../worker && python -m pytest -q tests

# 실제 v10 모델 통합 (맥 airflow 컨테이너)
docker compose --profile airflow run --rm -T airflow bash -c "pip install -q pytest && cd /opt/coldguard/ml && python -m pytest -q -p no:cacheprovider -m integration tests"

# Airflow DAG (맥 airflow 컨테이너)
docker compose --profile airflow run --rm -T -v "$PWD/airflow/tests:/opt/airflow/tests:ro" airflow bash -c "pip install -q pytest && python -m pytest -q -p no:cacheprovider /opt/airflow/tests"
```

CI(`.github/workflows/ci.yml`)는 PR마다 `check` · `ml-worker-unit` · `tests`를 돌린다. main에 합치려면 셋 다 통과해야 한다.

## 합격 기준

- 실패 0개. 건너뜀(skip)은 환경에 모델·데이터 파일이 없을 때만 허용
- 테스트를 통과시키려고 규칙(게이트 기준·경보선)을 바꾸지 않는다. 규칙을 바꿀 때는 테스트를 먼저 고치고 이유를 PR에 적는다
