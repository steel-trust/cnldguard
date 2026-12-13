# deploy/ — 서버 자동 배포 (GitOps)

서버가 스스로 GitHub `main`을 확인해서 바뀌었으면 받아 적용하는 pull 방식 자동 배포입니다.

| 파일 | 내용 |
|---|---|
| `coldguard-gitops.timer` | 3분마다 실행 |
| `coldguard-gitops.service` | `scripts/gitops_pull.sh` 실행 |
| `tests/test_gitops_pull.py` | 새 커밋 적용, 손으로 바꾼 파일 · DB 변경이 있으면 멈춤, health 실패 시 되돌림, 꺼진 컨테이너 다시 띄움 (9개, 가짜 git · docker로 CI에서 실행) |
| `no-key/` | Airflow 배포 키 자리 (기본은 빈 폴더) |

설치: 서버에서 `bash scripts/install_gitops.sh`. DB 구조 변경은 자동 적용하지 않고 사람이 확인합니다.
`.github/workflows/deploy.yml`은 급할 때 손으로 누르는 예비용입니다.
