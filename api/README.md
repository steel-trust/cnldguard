# api/ — ColdGuard API (FastAPI)

대시보드와 Android 앱이 쓰는 API 서버입니다. API 26개, 문서는 실행 후 http://localhost:8000/api/docs 에서 봅니다.

## 하는 일

- **로그인 · 권한**: 세션 쿠키 로그인. 역할(운전자 · 분야 담당 · 반장 · 관리자)과 담당 분야에 따라 볼 수 있는 경보와 할 수 있는 조치가 다릅니다.
- **재생 위치까지만 노출**: 파일 5를 "지금까지 생산된 코일"처럼 재생합니다. 재생 위치 이후의 데이터는 DB 함수(as-of) 단계에서 막혀 API가 볼 수 없습니다.
- **경보 · 조치 · 승인**: 점검 시작, 교체 요청, 같은 분야 반장 승인, 인수인계. 업무 규칙은 DB 트리거가 한 번 더 지킵니다.
- **모델 관리**: 모델 버전 조회와 승인 · 되돌리기(관리자). 실제 전환은 DB 함수(`db/13_model_switch.sql`)가 합니다.
- **A안 판정**: `JUDGE_MODE=a`이면 미리 적재한 판정 결과로 경보를 만듭니다.

## 구성

| 파일 | 내용 |
|---|---|
| `app/main.py` | FastAPI 앱 전체 (라우트, 인증, 재생, 경보·조치, 리포트) |
| `app/judge.py` | 판정 규칙 계산 (TDD로 작성) |
| `tests/` | 단위 · DB 규칙 · 시나리오 테스트 128개. 일회용 테스트 DB 사용 (`tests/README.md`) |
| `Dockerfile` · `Dockerfile.test` | 실행용 · 테스트용 이미지 |

## 실행

루트에서 `docker compose up -d --build` 하면 같이 뜹니다. 테스트는 `bash scripts/run_tests.sh`.

DB에는 API 전용 계정(`coldguard_api`)으로 붙습니다. 삭제 권한은 없고, 화면에 필요한 만큼만 읽고 씁니다.
