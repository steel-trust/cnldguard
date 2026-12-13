# scripts/ — 실행 · 운영 스크립트

저장소 폴더에서 `bash scripts/<이름>.sh`로 실행합니다.

## 테스트 · 확인

| 스크립트 | 내용 |
|---|---|
| `run_tests.sh` | API·DB 테스트 (일회용 테스트 DB, 시연 DB는 안 건드림) |
| `sample_responses.sh` | 계정별 API 응답 예시 확인 |

## 데이터 적재

| 스크립트 | 내용 |
|---|---|
| `load_tcm.sh` (+ `.sql`, `_stage.sql`) | 원본 CSV를 DB에 적재. 정답 열은 잘라 냄 |
| `load_judgment.sh` (+ `.sql`) | 판정 결과 CSV 적재. 정답 열이 있으면 거부 |

## 이미 돌고 있는 DB에 구조 변경 적용 (볼륨 삭제 없음, 여러 번 실행해도 같음)

`apply_mlops_db.sh` · `apply_bworker_db.sh` · `apply_surface_db.sh` · `apply_user_admin_db.sh`

## 모델 등록 · 전환

| 스크립트 | 내용 |
|---|---|
| `register_baseline.sh` | 데이터팀 v2 모델을 기준선으로 등록 |
| `register_worker_model.sh` | 코일 판정 모델 등록 (평가 · 게이트 거쳐 후보로) |
| `register_surface_model.sh` | 표면 판정 모델(YOLO ONNX) 등록 |
| `switch_judge.sh` | 판정 방식 A안 ↔ B안 전환, 모델 승인 · 되돌리기 |
| `publish_ct_model.sh` | (로컬 학습 PC) 승인한 재학습 모델을 서버로 보내고 전환 |
| `register_published_model.sh` | (서버) 로컬 학습 PC에서 올라온 모델 등록 · 전환 |

## 서버

| 스크립트 | 내용 |
|---|---|
| `server_setup.sh` | Ubuntu 서버 최초 준비 (Docker · 코드 · .env · 첫 실행) |
| `setup_https.sh` | Caddy로 HTTPS 인증서 자동 발급 |
| `install_gitops.sh` · `gitops_pull.sh` | 서버가 3분마다 main을 받아 적용하는 자동 배포. 실패하면 되돌림 |

서버 스크립트는 운영 서버용입니다. 서버 주소와 접속 키는 저장소에 두지 않습니다.
