# ColdGuard AI

냉간압연(TCM) 작업롤 불량 조기 판정 — POSCO K-뉴딜 아카데미 팀 프로젝트

> 데이터는 공개 시뮬레이션 데이터셋(Zenodo 11469702, TCM)이다. 실제 공장 데이터가 아니며, 결과는 방법 검증 범위로 한정한다.

## 폴더

| 폴더 | 내용 | 담당 팀 |
|---|---|---|
| `db/` | DB 스키마(`.sql`). DB가 처음 만들어질 때 이름 순서대로 자동 실행 | backend |
| `api/` | FastAPI | backend |
| `web/` | 대시보드 | frontend |
| `model/` | 전처리·모델 코드 (`.py`) | data |
| `notebooks/` | EDA·실험 노트북 (1인 1파일) | data |
| `docs/` | 기획·명세 문서 | PM |
| `demo/` | 데모 초기화(`init`)와 판정 결과(`db_export`, 라벨 없음) | backend |
| `data/` | **git에 올리지 않음.** 파일 5는 `init`이 Zenodo에서 받아 여기에 둔다 | — |

## 실행 (clone → 화면까지 한 번에)

준비물: **Docker Desktop만** 있으면 됩니다. 맥·윈도우·리눅스 모두 같은 방법입니다 (bash·WSL 필요 없음).

```bash
git clone https://github.com/steel-trust/cnldguard.git
cd cnldguard
cp .env.example .env                 # 윈도우 PowerShell: copy .env.example .env
docker compose up -d --build         # db + init(데이터 적재) + api + web
docker compose logs -f init          # "[init] 완료" 가 나오면 준비 끝 (Ctrl+C로 빠져나옴)
```

- 처음 한 번은 몇 분 걸린다. `init` 컨테이너가 파일 5 내려받기(Zenodo) → DB 적재 → 판정 결과(`demo/db_export`) 적재까지 하고 종료한다. 다시 켜면 이미 있는 것은 건너뛴다.
- 대시보드: **http://localhost:8080** (같은 네트워크의 다른 PC는 `http://<이 PC IP>:8080`)
- 로그인: 시연 계정(`operator01`, `workroll01`, `workroll_lead`, `manager01`, `admin01` …) + `.env`의 `SEED_USER_PASSWORD` (예시 값 `demo2026`)
- 재생은 멈춤 상태로 시작한다. 대시보드의 재생 버튼(또는 Swagger `POST /api/replay` `{"command":"play"}`)을 누른다.
- API 문서: http://localhost:8000/api/docs · DB 접속: `docker compose exec db psql -U coldguard -d coldguard`
- `api`가 안 뜨면 `docker compose logs init` 부터 본다 (처음 켤 때 인터넷이 끊겨 Zenodo에서 못 받는 경우 등).
- 5432 포트가 이미 쓰이는 PC(로컬 PostgreSQL)는 `docker-compose.yml`의 db 포트를 `127.0.0.1:5433:5432`로 바꿔 띄운다 (커밋하지 않음)
- `.env.example`의 값은 내 PC 데모용 예시다. 서버에 올릴 때는 반드시 다른 값을 쓴다.

끄기: `docker compose down` (데이터 유지) / `docker compose down -v` (DB 초기화)

**데이터팀이 새 판정 결과를 주면**: `demo/db_export/`의 파일을 바꿔 커밋한다. 다음 `docker compose up` 때 `init`이 새 규칙 버전을 적재한다. (`.pkl` 모델 파일은 올리지 않는다)

**데이터 출처**: 원본은 Zenodo 공개 데이터 [TCM dataset](https://zenodo.org/records/11469702) (CC BY 4.0) 파일 5. `demo/db_export/`는 이 데이터로 만든 모델 판정 결과(확률·판정)이며 정답 라벨은 들어 있지 않다.

### 화면만 고치며 개발할 때 (web/)

```bash
cd web
npm install
cp .env.example .env.local           # 다른 PC의 API를 쓰면 VITE_API_TARGET=http://<API PC IP>:8000
npm run dev                          # http://localhost:5173 (저장하면 바로 반영)
```

화면을 고친 뒤 `docker compose up -d --build web` 하면 8080 화면에도 반영된다.

휴대폰(Android 앱)으로 보려면 [`web/MOBILE.md`](web/MOBILE.md) 를 따른다 (USB 없이 Tailscale로 접속, 경보 테스트 포함).

> 스키마는 데이터팀의 컬럼명 확정 후 `db/01_schema.sql` 로 추가한다. `db/` 의 SQL은 **DB를 처음 만들 때만** 실행되므로, 스키마를 바꾼 뒤에는 `docker compose down -v` 로 초기화하고 다시 올린다.

## 협업 규칙

- `main` 에 직접 push 하지 않는다. 작업 브랜치 → PR → 리뷰 1명 승인 → merge.
- 브랜치 이름: `feat/…` 기능, `fix/…` 수정, `docs/…` 문서
- 커밋 메시지: `feat(api): 경보 목록 조회 추가` 처럼 `종류(범위): 내용`
- 이슈 제목에 WBS 번호를 붙인다. 예: `[2.3.1] EDA① 분포·데이터 이동`
- PR 설명에 `Closes #이슈번호` 를 쓰면 머지 때 이슈가 닫힌다.
- 노트북은 1인 1파일. 공통 코드는 `model/` 의 `.py` 로 뺀다.

## 지켜야 할 원칙

- 1·2번 파일은 탐지 학습·평가에 쓰지 않는다.
- 규칙은 5번 파일로만 고른다. 6번(시험) 정답은 규칙 확정 뒤 QA 담당만 연다. 저장소·공유 드라이브에 6번 정답을 두지 않는다.
- 정답 데이터(eval)는 API로 노출하지 않는다.
- DB 포트는 `127.0.0.1` 에만 연다. 비밀번호는 `.env` 에만 둔다.
