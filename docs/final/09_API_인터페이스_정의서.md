# ColdGuard AI API 인터페이스 정의서 v1.0 (최종)

Dec 1, 2026 · @Dohyeon

실제로 구현돼 돌아가는 API 12개를 기준으로 정리한 정의서입니다. 웹은 이 문서와 응답 샘플 5개(`api_samples`)를 보고 화면을 연결하고, 기능명세서 v0.3에만 있고 아직 없는 API는 5절에 따로 모았습니다.

## 최종 API 목록 (v1.0, 12/11)

운영 서버(https://cold-guard.kr)의 API는 26개입니다. 모두 `/api`로 시작하고 세션 쿠키로 로그인하며, 재생 위치 이후 데이터와 정답 라벨은 내보내지 않습니다. 자세한 요청·응답은 서버의 `/api/docs`(Swagger)가 기준이고, 아래 1\~5절은 v0.4(12/1) 당시 예시입니다.

| 분류 | 메서드 · 경로 | 하는 일 |
| --- | --- | --- |
| 로그인 | POST /api/auth/login · GET /api/auth/me · POST /api/auth/logout | 세션 쿠키 발급·내 정보·로그아웃 |
| 로그인 | GET /api/auth/accounts | 로그인 화면 계정 빠른 선택 (서버는 `LOGIN_ACCOUNT_LIST=off`면 404) |
| 로그인 | POST /api/auth/password | 내 비밀번호 변경 |
| 상태 | GET /api/health | 서버·DB 상태 (로그인 불필요) |
| 재생 | GET /api/replay · POST /api/replay | 재생 상태 / play·pause·speed·step·seek (operator·manager·admin) |
| 경보 | GET /api/alarms · GET /api/alarms/{id} | 경보 목록(내 담당 분야, 최신순) / 경보 상세(판정 추이·조치 이력) |
| 판정 | GET /api/judgments/{id} · GET /api/judgments/{id}/methods | 판정 상세(근거 점수·모델·같은 코일의 다른 스탠드·원본 측정값) / 판정 방법 비교(같은 코일·스탠드를 고정 상한값·CUSUM·제안 모델로 판정한 결과) |
| 표면 | GET /api/surface/coils | 카메라 5대 판정: 코일별 원인 스탠드와 스탠드별 AI 상자 |
| 조치 | POST /api/actions | 확인·점검 시작·교체 요청·조치 완료·오판 기록 |
| 승인 | GET /api/approvals/pending · POST /api/actions/{id}/approval · GET /api/approvals/history | 승인 대기 / 교체 요청 승인·반려(같은 분야 반장) / 이력 |
| 리포트 | GET /api/reports/summary | 분석 리포트: 기간 안의 경보·조치·모델 버전 비교·롤 수명·직전 기간 비교 |
| 계정 관리 | GET·POST /api/users · PATCH /api/users/{id} · POST /api/users/{id}/password · POST /api/users/{id}/reset-password | 계정 목록·추가·수정·비밀번호 설정·초기화 (시스템 관리자) |
| 모델 | GET /api/models · POST /api/models/{tag}/activate · POST /api/models/rollback | 모델 목록·전환·되돌리기 (관리자). 대시보드는 쓰지 않고, 운영 교체는 Airflow 승인·서버 스크립트로 함 |

**v0.4 이후 추가된 것**: 표면 카메라 판정, 판정 방법 비교, 승인 이력, 리포트 요약, 계정 관리 5개, 비밀번호 변경, 로그인 계정 목록, 모델 3개.

## 1. 공통 규칙

모든 API는 `/api`로 시작하고, JSON으로 주고받으며, 로그인은 세션 쿠키 하나로 합니다.

| 항목 | 규칙 |
| --- | --- |
| 주소 | 시연: `http://<PM 맥 IP>:8000` (같은 와이파이) · 배포 후: `http://<서버 주소>/api` (nginx 80) |
| 문서 | Swagger `/api/docs`, OpenAPI `/api/openapi.json` |
| 인증 | `POST /api/auth/login` → HttpOnly 쿠키 `cg_session` (12시간). 이후 요청은 쿠키만 같이 보내면 됨 (`credentials: 'include'`) |
| 웹 연결 | 웹 개발 서버는 Vite 프록시로 `/api`를 API 서버에 넘김. 화면 코드는 `/api/...` 상대 주소만 씀 |
| 형식 | 요청·응답 모두 JSON, 값은 영문 코드 (`open`, `inspect` 등). 화면 문구는 웹이 바꿔서 보여 줌 |
| 시간 | `sim_time` = 가상 시각 (2026-12-01 06:00 +09:00부터 코일 1개당 2분). 실제 시각이 아님 |
| 미래 차단 | 모든 조회는 **재생 위치(row\_num) 이하**만 돌려줌. 재생 위치보다 뒤의 판정·경보는 404 또는 목록에서 빠짐 |
| 담당 분야 | 로그인 계정의 `domains`(예: `["bearing"]`, `["all"]`) 밖의 경보·판정은 목록에서 빠지거나 403 |
| 정답 라벨 | API에 없음 (DB에도 적재하지 않음) |

**값 목록**

| 칸 | 값 |
| --- | --- |
| `domain` (분야) | `workroll` 작업롤 · `bearing` 베어링 · `electrical` 전기 · `reduction` 압하 |
| `decision` (판정) | `normal` 정상 · `watch` 관찰 · `inspect` 점검 · `hold` 판정 보류 (처음 보는 제품 등) |
| `status` (경보 상태) | `open` 미확인 · `acknowledged` 확인 완료 · `in_progress` 조치 중 · `done` 조치 완료 |
| `action_type` (조치) | `acknowledge` 확인 · `inspect_start` 점검 시작 · `replace_request` 교체 요청 · `resolve` 조치 완료 · `false_alarm` 오판 |
| `role` (역할) | `operator` · `engineer` · `lead` · `manager` · `admin` · `viewer` |
| `group_key` (경보 묶음) | 작업롤 `roll:<롤 ID>` · 베어링·전기 `stand:<1~5>` · 압하 `coil:<행 번호>` |

## 2. API 목록

구현된 API는 12개입니다. ID는 기능명세서 v0.3 번호를 그대로 쓰고, 새로 생긴 경보 상세만 API-02-1로 붙였습니다.

| ID | 메서드 | 주소 | 기능 | 권한 | 쓰는 화면 (12/1 웹 정의서) |
| --- | --- | --- | --- | --- | --- |
| API-17 | POST | `/api/auth/login` | 로그인, 쿠키 발급 | 없음 | SCR-00 로그인 |
| API-17 | GET | `/api/auth/me` | 내 정보(역할·담당 분야) | 로그인 | 헤더·사이드바 사용자 정보, 메뉴 권한 |
| API-17 | POST | `/api/auth/logout` | 로그아웃 | 없음 | 헤더 로그아웃 |
| API-10 | GET | `/api/health` | 서버·DB 상태, 재생 상태 | 없음 | 헤더 연결 상태줄, SCR-04 데이터 품질 |
| API-11 | GET | `/api/replay` | 재생 위치·가상 시각 (부를 때마다 위치 갱신 + 그 구간 경보 생성) | 로그인 | 헤더 재생 Row, SCR-01 공통 데이터 재생, SCR-04 |
| API-12 | POST | `/api/replay` | 재생 조작: play, pause, speed, step, seek | operator·manager·admin | SCR-01 재생·배속·+100 코일·Row 이동 |
| API-02 | GET | `/api/alarms` | 경보 목록 (재생 위치까지, 내 분야만, 최신순) | 로그인 | SCR-01 KPI·최근 경보, SCR-02, SCR-05, SCR-06, POP-02, 헤더 분야 필터 건수 |
| API-02-1 | GET | `/api/alarms/{alarm_id}` | 경보 상세: 판정 추이 + 조치 이력 | 로그인 (내 분야) | POP-01 경보 상세 |
| API-03 | GET | `/api/judgments/{judgment_id}` | 판정 상세: 점수·모델·경보선, 같은 코일 다른 스탠드, 원본 측정값 | 로그인 (내 분야) | POP-01 안 판정 근거 |
| API-05 | POST | `/api/actions` | 조치 기록 (확인·점검 시작·교체 요청·조치 완료·오판) | viewer 제외 | SCR-06 조치 저장, SCR-02 |
| API-06 | GET | `/api/approvals/pending` | 승인 대기 교체 요청 | 로그인 (내 분야) | SCR-07 목록, 사이드바 건수 배지 |
| API-07 | POST | `/api/actions/{action_id}/approval` | 교체 요청 승인·반려 | 같은 분야 반장 (DB가 검사) | SCR-07 승인·반려 |

웹은 경보·재생·서버 상태를 **3초마다** 다시 부릅니다. 재생 속도 1×(초당 1코일)이면 화면의 Row가 3씩 오르는 것이 정상입니다. 카메라 가동 감지 상태 API와, `me` 응답의 권한 목록(`permissions`)은 아직 없습니다(5절).

- 로그인이 필요한 API를 로그인 없이 부르면 401입니다.
- 승인은 API가 아니라 DB 규칙이 검사합니다. 요청자 본인, 다른 분야 반장, 반장이 아닌 사람은 409와 이유 메시지를 받습니다.

## 3. API별 요청·응답

아래 예시는 12/1 실제 서버에서 받은 응답(`api_samples`)을 줄인 것입니다.

### 로그인 · 내 정보 (API-17)

요청 `POST /api/auth/login`: `{"username": "operator01", "password": "…"}`. 응답(내 정보 `GET /api/auth/me`도 같은 모양):

```json
{"user_id": 1, "username": "operator01", "role": "operator", "domains": ["all"], "must_change_password": false}
```

### 재생 (API-11, API-12)

`GET /api/replay` 응답:

```json
{"state": "playing", "data_id": 5, "row_num": 3669, "sim_time": "2026-12-06T08:18:00+09:00",
 "speed": 1.0, "start_row": 2000, "last_row": 20004}
```

`POST /api/replay` 요청: `{"command": "play"}` · `{"command": "pause"}` · `{"command": "speed", "value": 5}`(초당 코일 수, 0 초과 100 이하) · `{"command": "step", "value": 100}`(1\~5,000) · `{"command": "seek", "row_num": 3000}`. 응답은 위와 같은 재생 상태입니다.

- 재생 위치는 서버 메모리에 하나뿐이라, 한 사람이 멈추면 모두의 화면이 멈춥니다.
- 서버를 다시 켜면 2,000행·멈춤으로 돌아갑니다.
- 속도 1 = 1초에 코일 1개. 화면은 `row_num`을 그대로 보여 주고, 자체적으로 코일 번호를 세지 않습니다.

### 경보 목록 (API-02)

| 조회 조건 | 값 | 기본 |
| --- | --- | --- |
| `status` | `all`, `open`, `acknowledged`, `in_progress`, `done` | 비우면 전체 |
| `domain` | `all`, `workroll`, `bearing`, `electrical`, `reduction` | 비우면 내 담당 분야 전체 |
| `limit` | 1\~500 | 50 |
| `before` | 직전 응답의 `next_before` (다음 페이지) | 없음 |

```json
{"items": [{
   "alarm_id": 23, "domain": "workroll", "group_key": "roll:511", "stand": 3, "occurrence": 1, "status": "open",
   "first":  {"judgment_id": 237448, "data_id": 5, "row_num": 3478, "sim_time": "2026-12-06T01:56:00+09:00"},
   "latest": {"judgment_id": 237478, "data_id": 5, "row_num": 3484, "sim_time": "2026-12-06T02:08:00+09:00"},
   "summary": {"score": 8.01095, "prob": 0.995, "decision": "inspect", "rule_version": "workroll-morf-v1", "model_name": "Multi-output RF"},
   "roll": {"roll_id": 511, "roll_campaign": 54, "coils_since_install": 7},
   "created_at": "…", "updated_at": "…"}],
 "next_before": null, "row_num": 3669}
```

- `first`는 처음 울린 판정, `latest`는 재생 위치까지 중 가장 최근 판정입니다. 같은 롤·스탠드의 연속 점검은 경보 1개로 묶입니다.
- `roll`은 작업롤 경보에만 있고 나머지는 `null`. 압하 경보는 `stand`가 `null`입니다.

### 경보 상세 (API-02-1)

`GET /api/alarms/{alarm_id}` → `{"alarm": {목록 항목과 같은 모양}, "trend": […], "actions": […]}`

```json
"trend": [{"judgment_id": 17712, "row_num": 3542, "stand": 2, "score": 0.638968, "prob": 8.86e-06, "decision": "normal", "sim_time": "…"}, …],
"actions": [{"action_id": 4, "action_type": "acknowledge", "username": "operator01", "basis_judgment_id": 17822,
             "reason": null, "memo": null, "created_at": "…",
             "approval_result": null, "approver": null, "approval_reason": null, "decided_at": null}]
```

- `trend`는 추이 그래프용입니다. 첫 판정 20코일 전부터 재생 위치까지, 같은 스탠드(작업롤은 같은 롤)만 담고, 최대 200개입니다. 압하는 단발이라 첫 판정까지만 나옵니다.
- **그래프 기준선은 `prob`에 그립니다.** 경보선(`threshold`)은 확률과 비교하는 값이고, `score`는 0\~1 범위가 아닙니다.

### 판정 상세 (API-03)

`GET /api/judgments/{judgment_id}` → `{"judgment": {…}, "other_stands": […], "raw": […]}`

```json
"judgment": {"judgment_id": 17822, "domain": "bearing", "data_id": 5, "row_num": 3564, "stand": 2, "roll_id": null,
             "score": 19.7331, "prob": 0.999936, "decision": "inspect", "product_is_new": false, "features": {"in_training": false},
             "rule_version": "bearing-catboost-v1", "model_name": "CatBoost", "method": "ml", "threshold": 0.63,
             "product_id": 2, "sim_time": "2026-12-06T04:48:00+09:00"},
"other_stands": [{"judgment_id": 17821, "stand": 1, "score": -1.63, "prob": 0.999936, "decision": "normal"}, …],
"raw": [{"stand": 1, "roll_id": 35, "roll_campaign": 35, "coils_since_install": 41, "work_roll_diam": 544.0,
         "work_roll_mileage": 45.56, "reduction": 0.3879, "tension_exit": 102513.0, "roll_speed": 5.134,
         "force": 12045372.0, "torque": 134873.0, "gap": 1.301, "motor_power": 2720.25}, …]
```

- `other_stands`는 같은 코일·같은 분야의 스탠드 1\~5 비교용입니다. 베어링·전기는 확률이 코일당 하나라 다섯 스탠드의 `prob`가 같고, 어느 스탠드인지는 `score`와 `decision`으로 봅니다.
- `raw`는 그 코일의 스탠드별 원본 측정값 5줄입니다. 하중(`force`)은 N 단위 그대로입니다.

### 조치 (API-05)

요청 `POST /api/actions`:

```json
{"alarm_id": 23, "action_type": "false_alarm", "basis_judgment_id": null, "reason": "센서 튀", "memo": null}
```

응답 201: `{"action_id": 7, "alarm_id": 23, "alarm_status": "done", "created_at": "…"}`

| 조치 | 가능한 경보 상태 | 바뀐 상태 | 필수 값 |
| --- | --- | --- | --- |
| `acknowledge` 확인 | open | acknowledged | 없음 |
| `inspect_start` 점검 시작 | open, acknowledged | in\_progress | 없음 |
| `replace_request` 교체 요청 | acknowledged, in\_progress | in\_progress (승인되면 done) | 없음 (`memo` 권장) |
| `resolve` 조치 완료 | in\_progress | done | `memo` |
| `false_alarm` 오판 | open, acknowledged, in\_progress | done | `reason` |

- `basis_judgment_id`를 비우면 경보의 최신 판정이 근거로 기록됩니다.
- 같은 조치를 두 번 하거나 순서가 틀리면 409입니다. 교체 요청은 반려된 뒤 다시 할 수 있고, 결정을 기다리는 요청이 있으면 조치 완료가 막힙니다.

### 승인 (API-06, API-07)

`GET /api/approvals/pending` → `{"items": [{"action_id", "alarm_id", "domain", "group_key", "stand", "requested_by", "memo", "created_at"}]}` (내 분야만, 오래된 순)

`POST /api/actions/{action_id}/approval` 요청 `{"result": "approved"}` 또는 `{"result": "rejected", "reason": "…"}` → 응답 201 `{"approval_id", "alarm_id", "alarm_status", "decided_at"}`. 승인하면 경보가 `done`, 반려하면 상태가 그대로입니다.

### 상태 (API-10)

`GET /api/health` (로그인 불필요) → `{"status": "ok", "db": "ok", "judgments": 320080, "replay": {재생 상태}}`. DB가 죽으면 503 `{"status": "error", "db": "down"}`.

## 4. 에러 형식과 코드

모든 에러는 같은 모양이고, 화면은 `message`를 그대로 보여 주면 됩니다.

```json
{"error": {"code": "rule_violation", "message": "요청한 사람은 승인할 수 없습니다"}}
```

| HTTP | code | 언제 |
| --- | --- | --- |
| 400 | `invalid_input` | 오판 사유·조치 완료 메모 빠짐, 재생 값 범위 밖 |
| 400 | `not_found` | 없는 대상을 가리키는 값 (DB 참조 오류) |
| 401 | `unauthorized` / `login_failed` | 로그인 안 함 / 아이디·비밀번호 틀림 |
| 403 | `forbidden` | 권한 없는 역할(viewer의 조치·재생 조작), 담당이 아닌 분야 |
| 404 | `not_found` | 경보·판정이 없거나 아직 재생 위치에 도달하지 않음 |
| 409 | `duplicate` | 같은 조치를 이미 기록함 |
| 409 | `rule_violation` | 경보 상태 순서 위반, 승인 규칙 위반 (메시지에 이유) |
| 422 | `invalid_input` | 값 목록에 없는 값 (예: `status=closed`), `detail`에 어느 칸인지 |
| 500 | `db_error` | 그 밖의 DB 오류 |
| 503 | (health 전용) | DB에 연결 안 됨 |

## 5. v0.3 명세와 달라진 점, 아직 없는 API

구현하면서 바뀐 것은 4가지이고, v0.3에만 있는 API는 우선순위를 다시 정했습니다.

**바뀐 것**

| 항목 | v0.3 | v0.4 (구현) | 이유 |
| --- | --- | --- | --- |
| 판정 상세 주소 | `/api/judgments/{data_id}/{row_num}/{stand}` | `/api/judgments/{judgment_id}` | 경보 응답에 `judgment_id`가 있어 바로 누름 |
| 경보 상세 | 없음 | API-02-1 `/api/alarms/{alarm_id}` 신설 | 추이 그래프·조치 이력을 한 번에 |
| 경보 목록 조회 | `status` 값 4개 | `status`·`domain`에 `all` 추가 | 11/30 웹 요청 (422 오류 수정) |
| 하중 단위 | kN으로 바꿔서 주기 | N 그대로 (`raw.force`) | 웹이 표시할 때 바꿈 |

**아직 없는 API (v0.3에만 있음)**

| ID | 주소 | 기능 | 제안 우선순위 |
| --- | --- | --- | --- |
| API-01 | `GET /api/stands` | 스탠드 5개 현재 상태 | B안 기간 (12/4\~6) |
| API-14 | `GET /api/summary` | 홈 상단 요약 숫자 | B안 기간 |
| API-13 | `GET /api/coils/series` | 스탠드·변수별 원본 추세 | B안 기간 |
| API-08 | `GET /api/rolls` | 현재 롤·남은 코일 수 | 여유 있으면 (DB 함수는 있음) |
| API-04 | `GET /api/judgments` | 판정 이력 검색 | 여유 있으면 |
| API-09 · API-16 | `/api/rules/current` · `/api/report` | 적용 중인 모델 버전, 성능 리포트 | MLOps 시연용 (12/8\~) |
| API-15 | `/api/maintenance` | 점검 메모·정비 일정 | 보류 (조치 메모로 대체) |
| API-18 | `DELETE /api/alarms/test` | 테스트 경보 삭제 | 보류 (개발용) |
| API-19\~24 | v0.3 8절 | 카메라·계정 관리 등 | 카메라 작업 때 같이 |

**웹 화면 정의서(12/1)에서 나온 추가 요청**

| 항목 | 내용 | 제안 우선순위 |
| --- | --- | --- |
| `me`에 `permissions` 추가 | 웹은 서버가 권한 목록을 주면 그걸 씁니다. DB `role.permissions`를 웹·API 기준으로 맞춘 뒤 내보내면 권한을 한 곳에서 관리합니다 | 중간발표 후 |
| 경보 대상 표시용 칸 | 작업롤 `roll_id`(예: 816) 대신 `S{스탠드}`, 압하는 `S1 · 코일 번호`. 압하 스탠드는 데이터팀 값이 오면 `features`에 넣음 | 작음, 가능하면 바로 |
| 카메라 가동 감지 상태 | SCR-03·헤더의 카메라 배지용 (API-19\~24 중) | 카메라 작업 때 |

12/3 중간발표 시연은 지금 12개로 충분합니다. 새 API를 만들 때는 테스트를 먼저 쓰고 구현합니다(TDD).

**관련 자료**: API 기능명세서 v0.3 · 웹 연동 안내서 · 기획안 v1.3 · 응답 샘플 `scripts/sample_responses.sh` · 테스트 `api/tests/test_api.py`
