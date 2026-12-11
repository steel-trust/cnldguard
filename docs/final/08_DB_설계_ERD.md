# ColdGuard AI DB 설계 (ERD) (최종)

Nov 25, 2026 · @Dohyeon · v0.7 (11/29 저녁, DB 점검: 결함 11개·동시 조치 교착 수정 / v0.6: 키 단순화·계정 세분화·카메라 + 이상 4종(B안) 반영, PostgreSQL 18) · 데이터팀 컬럼 사전 + 결과 양식 + 업무흐름 기반

**v0.7에서 바뀐 것**: ① **업무 막힘 해소** — 조치 유형에 `resolve`(조치 완료, 메모 필수)를 추가했습니다. 교체 요청이 반려되면 다시 요청할 수 있고(결정 대기 중 요청은 1건), 오판은 사유가 필수입니다. ② **오타·적재 버그 차단** — 고정 기준표(데이터셋·분야·제품)와 계정을 가리키는 단일 컬럼 FK 7개를 추가했습니다(16 → 23개, 복합·CASCADE 0개 유지). 측정 행↔롤, 실행↔규칙 분야, 담당 분야 값은 트리거로, 권한 코드는 CHECK로 확인합니다. ③ **동시 조치 교착 수정** — 조치 트리거를 BEFORE로 옮겨 경보를 FK 검사보다 먼저 잠급니다(v0.6 24회 중 4회 교착 → v0.7 48회 중 0회). 기존 테스트 73건 + 신규 6건 통과, v0.6에서 재현한 결함 11건 모두 해결(5절).

**v0.7.1 (11/30, 데이터팀 보고서 반영)**: ① `judgment.decision`에 `hold`(판정 보류) 추가 — 처음 보는 제품이나 계산 불가 코일을 ‘정상’으로 오해하지 않게 함. ② 경보 묶음 형식을 트리거가 검사 — 작업롤 `roll:롤번호`, 베어링·전기 `stand:스탠드`, 압하 `coil:줄번호`(1코일 단발이라 구간 묶음 폐기). 테이블·관계 변경 없음. 기존 테스트 전부 + 신규 6건 통과.

**v0.6에서 바뀐 것**: ① **키 단순화** — 모든 표의 PK를 숫자 ID 하나로, FK 29개(복합 11개) → **16개(복합 0개)**. ‘같은 롤·같은 분야’ 검사는 복합 FK 대신 트리거가 맡아 규칙을 바꿔도 표 구조는 그대로입니다. ② **이상 4종 판정(B안)** — `domain`(작업롤·베어링·전기·압하) 추가, 판정·경보·작업지시가 분야를 가짐. ③ **계정 = 역할 + 담당 분야** — `role`(6개, 권한 목록 포함), `user_scope`. 승인은 같은 분야 반장만. ④ **카메라** — `camera`, `camera_status`, 감지기 전용 DB 계정. 표 17개 → 21개. 테스트 DB에서 58건 모두 통과(5절).

## 최종 구조 (12/11)

최종 DB는 표 27개입니다. 아래 ERD v0.7(21개)에 MLOps 레지스트리, 재생·표면 판정 상태 등을 더했고, 처음 만들 때는 `db/00_schemas.sql`\~`16_cv_role.sh`가 순서대로 실행됩니다. 아래 1절 이후는 v0.7 설계 기록이며, 최종 표 목록은 이 절이 우선합니다.

| 묶음 | 표 | 추가된 SQL |
| --- | --- | --- |
| 기준·원본 (6) | dataset, domain, product, coil, coil\_stand, roll | 01\~02 |
| 판정·모델 (8) | rule, model\_run, judgment, report, feature\_baseline, model\_version, drift\_check, retrain\_job | 03, 09\_mlops, 11\_bworker |
| 경보·조치 (6) | alarm, action, approval, maintenance, maintenance\_log, handover | 04 |
| 사용자·권한 (3) | app\_user, role, user\_scope | 01, 04 |
| 재생·카메라 (4) | replay\_state, camera, camera\_status, surface\_state | 04, 11\_bworker, 15\_surface |

**v0.7 이후 바뀐 것**

- 서버 판정기용(11\_bworker): 판정기 전용 계정, 재생 위치 표(replay\_state), 정상 기준값 표(feature\_baseline), 판정 행을 1코일씩 쓰고 경보를 만드는 함수.
- 모델 전환(13\_model\_switch): 분야마다 운영 모델 1개, 승인(active)된 버전만 판정기에 쓰임.
- 표면 판정(15\_surface): 분야 `surface`, 카메라 5대(S1\~S5), `surface_state`, 표면 경보 묶음 `stand:<원인 스탠드>`, 표면 판정기 계정은 표면 판정만 쓰기(트리거).
- 경보 만들기를 설비(`feed_alarms`)와 표면(`feed_surface_alarms`)으로 나눠 두 판정기가 같은 경보를 두고 다투지 않음.
- 계정 관리(14\_user\_admin): 관리자의 계정 추가·역할 변경·비밀번호 초기화.

## 1. ERD

### 1.1 논리 ERD (발표·현업 설명용)

업무에서 다루는 정보 21개와 관계 29개를 한글 이름으로 그렸습니다. 밑줄은 식별자, ○|는 ‘없을 수도 있음’입니다. 타입·제약은 1.2 물리 ERD를 봅니다.

&#91;image: 논리 ERD v0.7\]

### 1.2 물리 ERD (개발·DB용)

실제 테이블 21개의 컨럼·타입·키입니다. 검은 선은 DB가 FK로 강제하는 연결(23개), **주황 선**은 FK 없이 트리거·API가 확인하는 연결(6개)입니다. 원본은 draw.io 파일(coldguard\_erd\_v0.7.drawio)로 관리합니다.

&#91;image: 물리 ERD v0.7\]

### 1.3 핵심 요약

&#91;embedded content: ERD v0.7 · 표 21개 · FK 23개(모두 단일 컬럼)\]

**읽는 법**: 스탠드별 측정값(`coil_stand`)은 코일과 롤에 속합니다. 분야별 규칙(`rule`)을 데이터셋에 돌린 실행(`model_run`)마다 판정(`judgment`)이 쌓입니다. ‘점검’이 나오면 분야별 묶음 단위(작업롤=롤, 베어링·전기=스탠드, 압하=코일 1개, 단발 이상)로 경보(`alarm`)가 생기고, 조치(`action`)는 당시 근거 판정과 함께 남습니다. 계정은 역할(`role`)과 담당 분야(`user_scope`)를 따로 가집니다.

| 관계 | 뜻 | 연결 방식 |
| --- | --- | --- |
| coil 1 : 5 coil\_stand, roll 1 : N coil\_stand | 코일×스탠드 측정값이 롤에 속함 | FK + 트리거(같은 파일·스탠드·롤 번호) |
| rule 1 : N model\_run 1 : N judgment | 규칙 → 실행 → 판정 | FK + 트리거(실행 분야 = 규칙 분야) |
| coil 1 : N judgment | 판정 대상 코일 | FK + 트리거(스탠드·롤 일치) |
| model\_run 1 : 1 report | 실행별 성능 | FK |
| judgment 1 : N alarm (최초·최신) | 같은 실행·분야·묶음의 판정만 | FK(최초) + 트리거 |
| alarm 1 : N action, judgment 1 : N action(근거) | 조치 이력 + 당시 근거 | FK + 트리거 |
| action 1 : 0..1 approval | 교체 요청 승인·반려 (반려 후 재요청 가능) | FK + 트리거(같은 분야 반장) |
| maintenance 1 : N maintenance\_log | 상태 변경 이력 | FK + 트리거(자동 기록) |
| role 1 : N app\_user 1 : N user\_scope | 역할과 담당 분야 | FK |
| camera 1 : N camera\_status | 가동 상태 변경 이력 | FK |
| dataset·domain·product → coil·rule·model\_run·maintenance, app\_user → handover·maintenance(수정자) | 고정 기준표·계정 참조 (v0.7 추가) | FK (단일 컬럼) |
| judgment→roll, alarm→model\_run·최신 판정, user\_scope→domain, maintenance→alarm·roll | 자주 바뀌거나 표에 없는 값('all')이 들어감 | FK 없음: 트리거 또는 API 확인 |

## 2. 테이블 설명

| 묶음 | 테이블 | 키 | 내용 |
| --- | --- | --- | --- |
| 기준정보 | dataset | data\_id | 파일 3·4 train, 5 valid(시연), 6 test(QA 로컬) |
| 기준정보 | domain | domain | workroll·bearing·electrical·reduction, 경보 묶음 단위(grain), RUL 여부. 새 분야는 행 추가만 |
| 기준정보 | product | product\_id, UQ 속성 5개 | 제품 조건 (3정규형) |
| 기준정보 | role | role | 6개 역할과 권한 코드 목록(`permissions[]`). 권한을 바꿀 때 코드가 아니라 행만 수정. 없는 권한 코드는 CHECK로 거부 |
| 측정 | coil | coil\_id, UQ (data\_id, row\_num) | 코일 공통값 (data\_id·product\_id는 FK) |
| 측정 | roll | roll\_id, UQ (data\_id, stand, roll\_campaign) | 작업롤 1개, 장착 시점 정보만 |
| 측정 | coil\_stand | coil\_stand\_id, UQ (coil\_id, stand), UQ (roll\_id, 순번) | 스탠드별 측정값 9개 + 롤 + 장착 후 순번 |
| 모델 | rule | rule\_version | 분야(domain) + 방법(fixed\_limit·cusum·ewma·ml) + 임계값. domain은 FK |
| 모델 | model\_run | run\_id | 규칙을 데이터셋에 돌린 실행. 데이터셋·분야마다 활성 1개 |
| 모델 | judgment | judgment\_id, UQ (run\_id, coil\_id, stand) | 분야별 판정. 압하는 stand 비움, 작업롤만 roll\_id. 파생변수는 `features`(JSONB) |
| 모델 | report | report\_id, UQ run\_id | 실행별 성능 → 분야×방법×데이터셋이 섞이지 않음 |
| 운영 | alarm | alarm\_id | 분야·묶음(group\_key)별 경보 1회차, 상태 4단계, TEST 여부 |
| 운영 | action | action\_id, UQ (alarm\_id, action\_type), 교체 요청 제외 | 조치 5종 + 근거 판정. 쌓기만. 오판은 사유, 조치 완료는 메모 필수 |
| 운영 | approval | approval\_id, UQ action\_id | 교체 승인·반려 (특강 후 결정). 반려되면 다시 요청 가능 |
| 운영 | maintenance / maintenance\_log | maintenance\_id / log\_id | 분야별 작업지시와 상태 변경 이력. 분야·작성자·수정자는 FK |
| 운영 | handover | handover\_id | 교대 인수인계 (API P1) |
| 계정 | app\_user / user\_scope | user\_id / (user\_id, domain) | 계정·역할·담당 분야(여러 개, `all` = 전 분야). 분야 값은 트리거로 확인 |
| 카메라 | camera / camera\_status | camera\_id / status\_id | 모의 영상 카메라, 가동 상태(running·stopped·no\_signal) 변경 시만 기록 |

정답 라벨 `eval.labels`는 QA 로컬 DB에만 두고 `db/` 폴더에 넣지 않습니다.

## 3. 규칙과 정책

### 3.1 키와 FK 원칙 (리더 피드백: 유연성)

- **PK는 모든 표에 숫자 ID 하나**(담당 분야 표만 예외). 원래 키는 UNIQUE로 남겨 중복 방지는 그대로입니다.
- **FK는 23개**, 모두 단일 컬럼·ON DELETE RESTRICT(CASCADE 0개). ‘부모가 사라지면 이력이 끊기는 곳’ 16개에, v0.7에서 고정 기준표(데이터셋·분야·제품)와 계정을 가리키는 7개를 더했습니다. 바뀌지 않는 표만 가리키므로 유연성은 그대로이고 오타만 막습니다.
- 판정→롤, 경보→실행·최신 판정, 담당 분야('all' 허용)는 FK 없이 트리거가, 작업지시→경보·롤은 API가 확인합니다.
- ‘같은 롤·같은 분야’ 같은 **업무 규칙은 트리거에 모아** `05_logic.sql` 하나만 고치면 됩니다.

| 항목 | v0.5 | v0.6 | v0.7 |
| --- | --- | --- | --- |
| FK | 29개 (복합 11개) | 16개 (복합 0개) | 23개 (복합 0개) |
| 복합 PK | 4개 | 1개 | 1개 |
| 같은 롤 검사 | 복합 FK | 트리거 | 트리거 |
| 분야·역할 추가 | 코드·CHECK 수정 | 행 추가 | 행 추가 |

### 3.2 값이 정해진 칸

- `domain`: workroll(작업롤) / bearing(베어링) / electrical(전기) / reduction(압하) · `rule.method`: fixed\_limit / cusum / ewma / ml
- `judgment.decision`: normal / watch / inspect / hold(판정 보류: 신규 제품·계산 불가, v0.7.1) · `alarm.status`: open / acknowledged / in\_progress / done
- `action.action_type`: acknowledge / inspect\_start / false\_alarm / replace\_request / resolve(조치 완료) · `approval.result`: approved / rejected
- `role`: operator(운전자) / engineer(분야 담당) / lead(분야 반장) / manager(공장 관리자) / admin(시스템 관리자) / viewer(조회)
- `maintenance.work_type`: preventive / routine / planned / anomaly / roll\_replace · `priority`: normal / high / planned · `status`: todo / in\_progress / done
- `camera_status.status`: running / stopped / no\_signal · `handover.shift`: day / night / other

### 3.3 재판정·방법별 성능 (지혁님 1·7)

같은 코일을 다른 규칙으로 다시 판정하면 **새 실행으로 쌓고 기존 판정은 그대로** 둡니다. 화면에는 데이터셋·분야마다 활성 실행 1개만 보입니다. 성능은 실행마다 1줄이라 ‘분야 × 방법(고정 상한·CUSUM·ML) × 데이터셋’이 섞이지 않습니다.

### 3.4 같은 묶음 검사 (지혁님 2·3, 트리거)

- 판정 저장 전: 코일·스탠드의 측정값이 있는지, 작업롤이면 롤이 측정값과 같은지, 분야가 실행 분야와 같은지
- 경보 저장 전: 최초·최신 판정이 같은 실행·분야·스탠드·롤인지
- 조치 저장 전: 근거 판정이 같은 경보 묶음인지. 판정은 삭제 불가라 재판정 뒤에도 당시 근거 조회 가능

### 3.5 경보 상태·트랜잭션·재발생 (지혁님 9·10)

| 조치 | 허용되는 현재 상태 | 바뀜 상태 |
| --- | --- | --- |
| acknowledge | open | acknowledged |
| inspect\_start | open, acknowledged | in\_progress |
| replace\_request | acknowledged, in\_progress (결정 대기 중 요청이 없을 때) | in\_progress (반장 승인 시 done) |
| false\_alarm | open, acknowledged, in\_progress | done |
| resolve (v0.7) | in\_progress (결정 대기 중 교체 요청이 없을 때) | done (메모 필수) |

조치 저장과 상태 변경은 트리거로 **한 트랜잭션**이고, 순서가 틀리면 둘 다 취소됩니다. 동시 클릭은 행 잠금(`FOR UPDATE`)이며, v0.7부터 FK 검사보다 먼저 잠가 교착(deadlock)을 막습니다. 완료된 경보는 다시 열지 않고 같은 묶음에서 다시 나오면 **새 회차**(`occurrence` + 1)로 만듭니다. 묶음마다 진행 중 경보는 1건.

### 3.6 중복·승인 (지혁님 4, 리더 피드백: 계정 세분화)

- 같은 경보에 같은 조치 1회 (UQ, 교체 요청 제외), 결정 대기 중인 교체 요청 1건 (트리거), 같은 요청에 결정 1회 (UQ). 반려되면 다시 요청하거나 조치 완료로 닫습니다
- 승인은 **교체 요청에만, 요청자 본인 제외, 같은 분야(또는 전 분야)를 맡은 반장만** (트리거)
- 작업지시: 같은 분야·스탠드·유형 미완료 1건, 같은 경보 미완료 1건, 완료 시 결과 필수

### 3.7 미래 데이터 차단 (지혁님 5)

롤에는 장착 시점 정보만 둡니다. 롤 상태·RUL은 `tcm.roll_status_asof(data_id, 재생 위치)`, 판정은 `tcm.judgments_asof(data_id, 재생 위치, 분야)`로만 조회하며 둘 다 `row_num <= 재생 위치` 조건을 갖습니다. 경보는 재생기가 해당 코일에 도달할 때 생성합니다.

### 3.8 롤 번호 검증 (지혁님 6)

마일리지 0 = 순번 1(CHECK), 순번 1인데 마일리지가 0이 아닌 것은 1번 롤뿐(CHECK), 롤 안 순번 중복 금지(UQ), 없는 롤 거부(FK), 측정 행의 롤이 같은 파일·스탠드·롤 번호인지(트리거, v0.7).

### 3.9 삭제 정책 (지혁님 11)

CASCADE 0개. 판정·조치·이력이 붙은 행은 지울 수 없고, API 계정은 담당 분야(`user_scope`) 외에는 DELETE 권한이 없습니다. TEST 경보·인수인계는 `deleted_at`, 사용자는 `is_active = false`, 재판정은 새 실행.

## 4. DB 계정별 권한 (지혁님 8)

| 표 | coldguard\_api (웹 API) | coldguard\_cam (카메라 감지기) |
| --- | --- | --- |
| 기준정보·측정·모델 결과 | 읽기 | 없음 |
| alarm | 읽기·추가, 수정은 status·latest\_judgment\_id·deleted\_at(TEST)만 | 없음 |
| action, approval, maintenance\_log | 읽기·추가 (쌓기만) | 없음 |
| maintenance | 읽기·추가, 수정은 상태·우선순위·예정일·메모·결과만 | 없음 |
| handover | 읽기·추가, deleted\_at(보관·복원)만 | 없음 |
| app\_user, user\_scope | 읽기·추가, 역할·비밀번호·활성 수정, 담당 분야 교체 (관리자 화면, API가 admin 확인) | 없음 |
| camera | 읽기, roi·params·is\_active 수정 | 읽기 |
| camera\_status | 읽기 | 읽기·추가 |
| stg, eval | 없음 | 없음 |

비밀번호는 `.env`(`API_DB_PASSWORD`, `CAM_DB_PASSWORD`)에만 두고, 앱 로그인 계정의 공통 비밀번호도 `.env`에서 읽어 해시로만 저장합니다. AWS에서는 시연용과 다른 값을 씁니다.

### 시연 계정 (역할 × 분야)

| 계정 | 역할 | 담당 분야 |
| --- | --- | --- |
| operator01 | operator | all |
| workroll01 · bearing01 · electrical01 · reduction01 | engineer | 각 분야 |
| workroll\_lead · bearing\_lead · electrical\_lead · reduction\_lead | lead | 각 분야 |
| manager01 | manager | all |
| admin01 | admin | — (정비 승인 권한 없음) |

## 5. 피드백 대응표

| 출처 | 피드백 | 대응 | 검증 |
| --- | --- | --- | --- |
| 지혁님 1 | 재판정 충돌 | model\_run, 활성 1개 | 6/6 |
| 지혁님 2 | 경보·판정 같은 롤 | 트리거 | 4/4 |
| 지혁님 3 | 조치 근거 | basis\_judgment\_id + 트리거, 판정 삭제 불가 | 3/3 |
| 지혁님 4 | 중복 요청·승인 | UQ + 트리거 (같은 분야 반장) | 9/9 |
| 지혁님 5 | 미래 데이터 | as-of 함수 2개 | 2/2 |
| 지혁님 6 | campaign 검증 | CHECK 2 + UQ | 3/3 |
| 지혁님 7 | 방법별 성능 | rule.domain·method, report UQ | 2/2 |
| 지혁님 8 | 수정 권한 | 칸 단위 GRANT, 계정 2개 | 8/8 |
| 지혁님 9 | 트랜잭션 | 트리거, 행 잠금 | 3/3 |
| 지혁님 10 | 재발생 | 새 회차 | 2/2 |
| 지혁님 11 | 삭제 정책 | RESTRICT, CASCADE 0 | 5/5 |
| 리더 1 | FK·PK 남용 금지 | 숫자 ID PK, FK 23개 모두 단일 컬럼(추가 7개는 기준표·계정만), 규칙은 트리거 | 확인 |
| 리더 2 | 계정 세분화·화면 분할 | role 6개 + user\_scope, 권한 목록으로 화면 제어 | 3/3 |
| 리더 3 | 카메라 실시간 현황 | camera·camera\_status, 감지기 계정 | 4/4 |
| DB 점검 (v0.7) | 결함 11개 + 동시 조치 교착 | FK 7개·트리거 3개·CHECK 추가, 조치 완료, 잠금 순서 | 11/11, 교착 0/48 |

테스트 DB에 가짜 데이터(코일 10개 × 스탠드 5, 롤 2개, 분야 3개 실행 4개, 계정 6개)를 넣고 58건을 확인했습니다(통과 58/58). v0.7에서는 이 58건 + 추가 15건 + 신규 6건이 모두 통과했고, v0.6에서 재현한 결함 11건이 모두 막혔으며, 동시 조치 48회에서 교착이 0회였습니다(PostgreSQL 16 기준).

## 6. 미결 사항

| # | 내용 | 정할 사람 |
| --- | --- | --- |
| 1 | 롤 번호 재계산 CSV와 헤더 | 데이터팀 |
| 2 | 분야별 판정 결과 CSV(결과 양식 v0.2: domain·score·features) | 데이터팀 + 분야 담당 (12/3) |
| 3 | (해결 11/30) 압하 경보 묶음 = 코일 1개(group\_key coil:줄번호). 데이터팀 검정 H10: 압하 이상은 1코일 단발, 직전 코일과 무관 | 압하 담당 |
| 4 | 승인 단계 사용 여부, 오판 후 재발생 유예 | 현업 특강 → PM |
| 5 | 분야별 반장 조직 구조 확인 | 현업 특강 (질문지 Q37) |
| 6 | 적재 후 stg 비우기, 서버에는 라벨 없는 CSV만 | 백엔드 |
| 7 | 운영 후 스키마 변경 방식 (db/migrations/에 변경 파일을 쌓기. 초기 스크립트는 빈 DB에서 한 번만 실행) | 백엔드 |
| 8 | API 명세에 v0.7 반영 (resolve 추가, 오판 사유 필수, 반려 후 재요청) | PM |
