# ColdGuard AI

냉간압연(TCM) 설비 이상을 **작업롤 · 베어링 · 전기 · 압하** 네 분야로 나눠 조기에 판정하고, 표면 긁힘의 **원인 스탠드**를 카메라로 찾아 주는 시스템입니다.
POSCO K-디지털 아카데미 팀 프로젝트 · 팀 SteelTrust

> **데이터 안내** 공개 시뮬레이션 데이터셋([Zenodo 11469702](https://zenodo.org/records/11469702), CC BY 4.0)을 썼습니다. 실제 공장 데이터가 아니며, 결과는 "방법이 통한다"는 검증 범위로 한정합니다.

> **운영 서버 안내** 발표(2026-12-15)까지 https://cold-guard.kr 에서 운영하고, 발표 뒤 서버를 종료합니다. 종료 뒤에는 이 저장소를 받아 **내 PC에서 Docker로 실행**합니다. 아래 [로컬 실행](#로컬-실행)과 [로컬 실행의 한계](#로컬-실행의-한계)를 보세요.

## 목차

1. [최종 결과](#최종-결과)
2. [시스템 구조](#시스템-구조)
3. [폴더 구조](#폴더-구조)
4. [로컬 실행](#로컬-실행)
5. [로컬 실행의 한계](#로컬-실행의-한계)
6. [프로젝트의 한계와 다음 단계](#프로젝트의-한계와-다음-단계)
7. [팀](#팀)
8. [지켜야 할 원칙](#지켜야-할-원칙)

## 최종 결과

파일 6(개발 중 한 번도 보지 않은 평가 데이터, 25개 제품, QA 1회 평가) 기준입니다.

| 항목 | 목표 | 결과 |
|---|---|---|
| 오경보 (정상 1,000코일당) | 2.0 이하 | **0.262** |
| 재현율 | 현행·통계 기준선보다 높게 | 작업롤 **0.996** · 베어링 0.994 · 전기 1.000 · 압하 0.871 |
| 어느 부품 문제인지 | 분야별 판정 | 경보 코일의 **98%**가 한 분야에서만 경보 |
| 표면 긁힘 원인 스탠드 | 자동 판정 | 원인 일치 **84%**(125/148), 긁힘 없는 헛경보 0건, 코일당 1.04초 |
| 현장 조치 · 모델 교체 | 판정 → 경보 → 조치 → 승인 → 기록, 안전한 교체 | 운영 서버에서 끝까지 동작, 재학습 모델은 사람 승인 뒤에만 반영 |

- 비교 기준: 지금 현장 방식(고정 상한)을 같은 데이터에 적용하면 불량 롤 41개 중 23개만 잡고 오경보 402건 (파일 5).
- 운영 모델: 코일 판정 `v13`(주차별 재학습, 경보선 0.5) · 표면 판정 YOLOv8s `surface-yolo-v1`(기준값 0.20).
- 테스트: API·DB 128 · ML 168 · 코일 판정기 19 · 표면 판정기 29 · 자동 배포 9 · Airflow DAG 4, 모두 통과 ([목록](docs/dev/testing.md)).
- 자세한 내용: [최종 산출물 문서 14종](docs/final/README.md).

## 시스템 구조

```mermaid
flowchart LR
  subgraph IN[입력 · 시뮬레이션]
    S[코일 센서값<br/>파일 5 재생]
    C[카메라 5대<br/>스탠드별 영상]
  end
  subgraph SV[운영 서버 · Docker Compose]
    W[worker<br/>코일 판정기 4분야]
    CV[cv-worker<br/>표면 판정기]
    DB[(db<br/>PostgreSQL 18<br/>표 27개)]
    API[api<br/>FastAPI · API 26개]
    WEB[web<br/>React 대시보드]
  end
  subgraph MAC[로컬 학습 PC]
    AF[Airflow<br/>재학습 · 게이트 · 사람 승인]
    MF[MLflow<br/>@production]
  end
  U[현장 사용자<br/>웹 · Android 앱]
  GH[GitHub main]

  S --> W --> DB
  C --> CV --> DB
  DB <--> API --> WEB --> U
  AF --> MF -->|승인 모델만 · sha256| W
  GH -->|3분마다 pull| SV
```

| 흐름 | 설명 |
|---|---|
| 코일 판정 | 센서값 → 정상 예측과의 차이(파생변수) → 4분야 모델 → 판정·경보 |
| 표면 판정 | 출측 카메라에서 긁힘 확정 → 상류 카메라로 거슬러 원인 스탠드 |
| 현장 조치 | 역할별 경보 카드 → 점검 · 교체 요청 · 같은 분야 반장 승인 → 기록 |
| 재학습 | 주간 데이터로 재학습 → 하나라도 나빠지면 탈락 → 사람 승인 → 서버 반영 |
| 코드 배포 | PR → CI 테스트 → main → 서버가 3분마다 받아 적용, 실패하면 되돌림 |

판정 방식은 두 가지입니다.

- **A안 (기본, `JUDGE_MODE=a`)**: 운영 모델 v13으로 미리 계산한 판정 결과(`demo/db_export`)를 재생 위치에 맞춰 보여 줍니다. 저장소만으로 실행됩니다. 파일 5의 1~3주차는 v13이 학습에 쓴 구간이라 `in_training`으로 표시돼 있습니다.
- **B안 (`JUDGE_MODE=worker`)**: 판정기(`worker`, `cv-worker`)가 재생 위치를 따라 실시간으로 판정합니다. 모델 파일이 필요합니다.

## 폴더 구조

각 폴더 안의 `README.md`에 자세한 설명이 있습니다.

```mermaid
flowchart TB
  subgraph RUN[실행되는 서비스 · docker-compose.yml]
    db[db/<br/>DB 스키마]
    api[api/<br/>API 서버]
    web[web/<br/>대시보드 · Android 앱]
    worker[worker/<br/>코일 판정기]
    cam[cam/<br/>표면 판정기 · CV 추론]
    demo[demo/<br/>데모 초기화]
  end
  subgraph MLOPS[학습 · MLOps · 로컬 학습 PC에서만]
    ml[ml/<br/>피처 · 평가 · 재학습]
    airflow[airflow/<br/>DAG]
    mlflow[mlflow/<br/>모델 기록]
    model[model/<br/>데이터팀 원본 코드]
  end
  subgraph OPS[운영 도구]
    scripts[scripts/<br/>DB 적용 · 모델 등록 · 배포]
    deploy[deploy/<br/>GitOps systemd]
    gh[.github/<br/>CI · PR 규칙]
  end
  subgraph DOC[분석 · 문서]
    notebooks[notebooks/<br/>EDA · 실험]
    docs[docs/<br/>최종 산출물 · 분석 보고서]
  end

  demo --> db
  api --> db
  web --> api
  worker --> db
  cam --> db
  worker -.피처 코드.-> ml
  airflow --> ml
  airflow --> mlflow
  ml -.원본.-> model
  scripts --> db
  deploy --> scripts
  notebooks -.결과 정리.-> docs
```

```
cnldguard/
├── api/            FastAPI 서버 (재생 위치까지만 노출, 역할·분야 권한)
├── web/            React 대시보드 + Android 앱(Capacitor)
├── db/             PostgreSQL 스키마·규칙·계정 (처음 만들 때 이름 순서대로 실행)
├── worker/         코일 판정기 (B안) — 4분야 판정·경보·드리프트
├── cam/            표면 판정기(worker) · CV 추론 API(detector) · 영상 도구(surface)
├── demo/           docker compose up 때 데이터·판정 결과를 넣는 초기화
├── ml/             피처 코드 · 평가·게이트 · 주차별 재학습(CT) · 최적화 실험
├── airflow/        주간 적재 → 재학습 → 사람 승인 → 서버 반영 DAG
├── mlflow/         실험·모델 기록 서버 이미지
├── model/          데이터팀 피처 코드 원본 (ml/이 이 코드를 그대로 씀)
├── notebooks/      데이터팀 EDA·가설검정·실험 노트북
├── scripts/        테스트 · DB 변경 적용 · 모델 등록·전환 · 서버 준비·배포
├── deploy/         서버 자동 배포(GitOps) systemd 파일과 테스트
├── docs/           최종 산출물(final) · 분석 보고서(analysis) · CV · 개발 문서(dev)
├── data/           원본 CSV 자리 (git 밖, init이 Zenodo에서 받음)
├── downloads/      Android 설치 파일(APK) 자리 (git 밖)
├── .github/        CI 워크플로 · PR 템플릿 · 코드 담당자
├── docker-compose.yml        전체 서비스 정의
├── docker-compose.test.yml   테스트용 일회용 DB
└── .env.example              환경 변수 예시 (복사해서 .env로)
```

| 폴더 | 한 줄 설명 | 담당 |
|---|---|---|
| [`api/`](api/README.md) | 대시보드가 쓰는 API 26개, 로그인·권한, 재생 위치 이후 데이터 차단 | 박도현 |
| [`web/`](web/README.md) | 대시보드(메뉴 11개)와 Android 앱 | 김지혁 |
| [`db/`](db/README.md) | 표 27개, 서비스별 DB 계정, 업무 규칙 트리거 | 박도현 · 김지혁 |
| [`worker/`](worker/README.md) | 코일 판정기: 승인 모델 + sha256 일치 파일만 사용 | 박도현 |
| [`cam/`](cam/README.md) | 카메라 5대 원인 스탠드 판정, ONNX 추론 | 김태호 · 김지혁 · 박도현 |
| [`demo/`](demo/README.md) | 첫 실행 때 파일 5와 판정 결과를 DB에 넣음 | 박도현 |
| [`ml/`](ml/README.md) | 피처·평가·재학습 코드와 실험 기록 | 김지민 · 임규혁 · 김태호 · 박도현 |
| [`airflow/`](airflow/README.md) | 주차별 재학습(CT)과 사람 승인 DAG | 박도현 |
| [`mlflow/`](mlflow/README.md) | 모델 레지스트리 서버 | 박도현 |
| [`model/`](model/README.md) | 데이터팀 피처 코드 원본 | 김지민 · 임규혁 |
| [`notebooks/`](notebooks/README.md) | EDA·가설검정·임계값 실험 노트북 | 김지민 · 임규혁 · 김태호 |
| [`scripts/`](scripts/README.md) | 실행·운영 스크립트 모음 | 박도현 |
| [`deploy/`](deploy/README.md) | GitOps 타이머 | 박도현 |
| [`docs/`](docs/README.md) | 문서 전체 목차 | 심현수 · 전원 |
| [`data/`](data/README.md) · [`downloads/`](downloads/README.md) | git 밖 파일 자리 | — |

## 로컬 실행

### 1. 대시보드 시연 (저장소만으로 됨)

준비물은 **Docker Desktop** 하나입니다. 맥·윈도우·리눅스 모두 같습니다.

```bash
git clone https://github.com/steel-trust/cnldguard.git
cd cnldguard
cp .env.example .env                 # 윈도우 PowerShell: copy .env.example .env
docker compose up -d --build         # db + init(데이터 적재) + api + web
docker compose logs -f init          # "[init] 완료"가 나오면 준비 끝 (Ctrl+C로 빠져나옴)
```

| 주소 | 내용 |
|---|---|
| http://localhost:8080 | 대시보드 |
| http://localhost:8000/api/docs | API 문서 (Swagger) |
| `docker compose exec db psql -U coldguard -d coldguard` | DB 접속 |

- **처음 한 번은 몇 분** 걸립니다. `init`이 Zenodo에서 파일 5를 받아 DB에 넣고, 미리 계산한 판정 결과(`demo/db_export`)를 넣은 뒤 끝납니다. 다시 켜면 이미 있는 건 건너뜁니다. 인터넷이 필요합니다.
- **로그인**: 시연 계정(`operator01`, `workroll01`, `workroll_lead`, `manager01`, `admin01` 등 11개) + `.env`의 `SEED_USER_PASSWORD` 값. 로그인 화면에 계정 목록이 보입니다(`LOGIN_ACCOUNT_LIST=on`).
- **재생**: 멈춤 상태로 시작합니다. 대시보드의 재생 버튼을 누르면 코일이 흘러가며 경보가 뜹니다.
- **끄기**: `docker compose down`(데이터 유지) / `docker compose down -v`(DB 초기화).
- 5432 포트를 이미 쓰는 PC(로컬 PostgreSQL)는 `docker-compose.yml`의 db 포트를 `127.0.0.1:5433:5432`로 바꿔 띄웁니다(커밋하지 않음).
- `api`가 안 뜨면 `docker compose logs init`부터 봅니다.

### 2. 실시간 판정기 (B안 · 모델 파일 필요)

모델 파일(`.pkl`, `.onnx`)과 카메라 원본 영상은 저장소에 없습니다. 팀에서 모델 묶음을 받은 경우에만 됩니다.

```bash
# 1) 코일 판정 모델 등록: 파일 5로 평가·게이트를 거쳐 후보로 올라감 (라벨 있는 파일 5가 TRAIN_DATA_DIR에 있어야 함)
bash scripts/register_worker_model.sh <모델.pkl> <기준값.json> <태그>
# 2) 표면 판정 모델 등록: models/cv/yolo_best.onnx (영상은 models/cv/videos/)
bash scripts/register_surface_model.sh <yolo_best.onnx>
# 3) 판정 방식을 B안으로 바꾸고, .env의 JUDGE_MODE=worker 로 맞춘 뒤 판정기까지 켜기
bash scripts/switch_judge.sh worker <태그>
docker compose --profile worker --profile cam up -d --build
```

되돌리기: `bash scripts/switch_judge.sh a` 후 `.env`를 `JUDGE_MODE=a`로.

### 3. 재학습 파이프라인 (Airflow · MLflow)

```bash
docker compose --profile airflow up -d --build
```

- Airflow http://localhost:8081 · MLflow http://localhost:5001 (이 PC에서만 열림)
- 라벨이 있는 파일 3·4·5를 Zenodo에서 받아 `.env`의 `TRAIN_DATA_DIR` 폴더에 둡니다. 저장소에는 두지 않습니다.
- 기준 모델(v10)을 만들려면 데이터팀 원본 모델(`ColdGuard_Final.pkl`)이 필요합니다. 순서는 [`docs/dev/ct_runbook.md`](docs/dev/ct_runbook.md)에 있습니다.
- Docker Desktop 메모리를 6GB 이상으로 둡니다.

### 4. 화면만 고치며 개발

```bash
cd web
npm install
cp .env.example .env.local           # API가 다른 PC면 VITE_API_TARGET=http://<API PC IP>:8000
npm run dev                          # http://localhost:5173
```

### 5. Android 앱으로 보기

설치된 앱은 운영 서버 주소(cold-guard.kr)를 바라보므로 **서버 종료 뒤에는 열리지 않습니다.** 로컬에서는 내 PC의 개발 서버를 가리키게 바꿔 다시 빌드합니다.

```bash
cd web
npm run dev                                       # 내 PC에서 화면 띄우기
npm run mobile:url -- https://<내 PC>.<tailnet>.ts.net   # 앱이 볼 주소 바꾸기 (Tailscale)
npm run mobile:apk                                # 디버그 APK 만들기
```

USB 연결, 경보음 시험 등은 [`web/MOBILE.md`](web/MOBILE.md)를 따릅니다.

### 6. 테스트

```bash
bash scripts/run_tests.sh                                   # API·DB (일회용 테스트 DB)
cd ml && python -m pytest -q && cd ../worker && python -m pytest -q tests
```

전체 목록과 Airflow·통합 테스트 실행법은 [`docs/dev/testing.md`](docs/dev/testing.md)에 있습니다.

## 로컬 실행의 한계

| 기능 | 저장소만으로 | 필요한 것 |
|---|---|---|
| 대시보드 · 로그인 · 경보 · 조치 · 승인 · 이력 | ✅ | Docker Desktop, 첫 실행 때 인터넷 |
| 경보에 쓰이는 판정 결과 | ✅ 운영 모델 **v13**의 판정 결과를 미리 계산해 재생 | 실시간 계산은 B안 + 모델 파일 |
| 실시간 코일 판정기 (B안) | ❌ | 모델 파일(`models/`), 등록 스크립트 |
| 표면 경보 · 원인 스탠드 · '사진으로 AI 검사' | ❌ (카메라 화면 영상만 재생) | YOLO ONNX 모델, 카메라 원본 영상 |
| 재학습 · 게이트 · 사람 승인 | ❌ | 라벨 CSV(Zenodo 공개), 데이터팀 원본 모델 |
| 운영 서버로 자동 반영 · GitOps | ❌ | 서버 (발표 뒤 종료) |
| Android 앱 | ⚠️ 설치본은 서버 종료로 안 열림 | 앱 주소를 내 PC로 바꿔 다시 빌드 |
| 푸시 알림 (화면 꺼진 상태) | ❌ | Firebase 설정 (구현 전) |
| 파일 6 최종 평가 재현 | ❌ | 파일 6 라벨 (QA만 보관) |

모델 파일, 라벨, 서버 정보는 보안 원칙에 따라 공개 저장소에 넣지 않았습니다.

## 프로젝트의 한계와 다음 단계

| 한계 | 다음 단계 |
|---|---|
| 공개 시뮬레이션 데이터 기준이라 실제 설비 효과는 확인 전 | 현장 센서 데이터로 정상 예측 재학습 |
| 압하 재현율 0.871, 신규 제품·생산 증가(드리프트)에 약함 | 새 데이터 기준으로 압하 드리프트 원인 분석 |
| 표면 모델은 공개 사진의 선형 긁힘 1종만 학습, 현장 조명·해상도와 다름 | 현장 카메라 사진 확보, 정답 상자 표시 통일 후 재학습 |
| 붙어 있는 긁힘을 모델이 하나로 그리면 규칙으로 못 나눔 | 정답 표시 기준 통일 |
| 서버 1대, 라인 1개 | 여러 라인으로 늘리면 쿠버네티스 + Argo CD |
| 앱은 화면이 켜져 있어야 경보음이 남 | 푸시 알림(FCM) → Google Play 공개 |

## 팀

| 이름 | 역할 |
|---|---|
| 박도현 | PM · 백엔드(DB·API) · 판정기 · 배포 · MLOps |
| 김지민 | 데이터 품질 검증 · 분석 단위 설계 · EDA · 가설검정 |
| 임규혁 | 데이터 분석 · 모델링 · 개선 |
| 김태호 | 데이터 분석 · EDA · 파생변수 · CV 긁힘 모델(YOLO · RT-DETR) |
| 김지혁 | 대시보드(프론트) · 백엔드 서포트 · CV 연동 |
| 심현수 | 문서화 · 산출물·자료 종합 |

## 지켜야 할 원칙

- 파일 1·2는 학습·평가에 쓰지 않습니다. 규칙은 파일 5로만 고르고, 파일 6의 정답은 QA만 엽니다.
- 정답 라벨은 저장소·DB·서버·API 어디에도 두지 않습니다.
- 비밀값은 `.env`에만 둡니다. `.env.example`의 값은 내 PC 데모용 예시입니다.
- 모델 파일은 sha256을 확인한 뒤에만 엽니다.
- DB(5432) · Airflow(8081) · MLflow(5001) 포트는 `127.0.0.1`에만 엽니다.
- `main`에 직접 push하지 않습니다. 작업 브랜치 → PR → 리뷰 1명 → merge. 커밋은 `종류(범위): 내용`.

**데이터 출처**: [TCM dataset, Zenodo 11469702](https://zenodo.org/records/11469702) (CC BY 4.0). `demo/db_export/`는 이 데이터로 만든 v13 모델 판정 결과(확률·판정)이며 정답 라벨은 없습니다.
