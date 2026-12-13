# ml/ — 피처 · 평가 · 재학습

데이터팀이 만든 피처 코드를 판정기와 재학습에서 그대로 쓰도록 감싼 코드, 평가·게이트, 주차별 재학습(CT), 그리고 최적화 실험 기록입니다.

## 운영에 쓰는 코드

| 파일 | 내용 | 쓰는 곳 |
|---|---|---|
| `fs_v2_builder.py` | 데이터팀 피처 코드(`model/ColdGuard_feature_builder.py`)의 피처 부분 | fs_v2 |
| `fs_v2.py` | 피처를 판정기·평가기 인터페이스로 감싼 어댑터 | 판정기, 평가 |
| `fs_v2n.py` | fs_v2 + 처음 보는 제품 자동 등록 | 판정기 |
| `fs_v3.py` · `fs_v4*.py` | 이후 피처 버전 (데이터팀 ver_03·04와 수정판) | 판정기, 평가 |
| `evaluate.py` | 평가 + 게이트. 재학습 DAG와 수동 등록이 같은 기준을 씀 | Airflow, `scripts/register_worker_model.sh` |
| `ct_rules.py` | 주차 나누기 · 회차 범위 · 게이트 규칙 (모델 없이 테스트 가능) | Airflow |
| `ct_weekly.py` | 주차별 재학습: 파일 5를 4주로 나눠 운영 데이터처럼 하나씩 | Airflow |
| `ct_publish.py` | 승인 모델을 서버 등록 정보로 변환 | Airflow → 서버 |
| `train.py` | 모델 4개 재학습 → 평가 → 저장 → MLflow 기록 | Airflow |
| `clean_v2.py` | 기준 모델 v10 만들기 (파일 5를 보지 않는 규칙으로 v2 재현) | 로컬 학습 PC |

## 실험 기록 (운영에는 안 씀)

| 파일 | 실험 |
|---|---|
| `opt_product_cv.py` | 파일 3·4 안에서 제품 단위 교차검증 |
| `opt_warmup.py` · `opt_warmup_lite.py` | 새 제품 처음 N코일을 본 뒤 성능, 가벼운 등록 방식 |
| `eval_v2n.py` | fs_v2 vs fs_v2n 파일 5 비교 (1회) |
| `cv_alpha.py` | 5번 스탠드 Ridge alpha 변경 검증 |
| `prepare_v10_worker.py` | v10을 판정기에 올리기 전 준비 |

## 테스트

`tests/`에 168개. 모델·데이터 없이 CI에서 돕니다(가짜 코일 `tests/synth.py`). 실제 모델 통합 테스트는 `tests/integration/`(로컬 학습 PC).

```bash
cd ml && python -m pytest -q
```

`tests/test_leakage.py`는 피처에 정답이 섞이면 실패하는지까지 확인합니다.

## 원칙

파일 3·4로 학습, 파일 5로 채점, 파일 6은 QA가 한 번만. 라벨 CSV와 `.pkl`은 저장소에 올리지 않고, 모델은 sha256 확인 뒤에만 엽니다.
