# db/ — PostgreSQL 18 스키마

표 27개를 다섯 묶음으로 나눴습니다. DB가 **처음 만들어질 때만** 파일 이름 순서대로 자동 실행됩니다.

| 묶음 | 표 예시 | 내용 |
|---|---|---|
| 기준 · 원본 | `coil`, `coil_stand`, `product`, `roll` | 코일과 스탠드별 측정값. 한 번 넣으면 바뀌지 않음 |
| 판정 · 모델 | `rule`, `model_run`, `judgment`, `model_version` | 판정은 모델 버전마다 따로 쌓여 v10과 v13을 나란히 비교 가능 |
| 경보 · 조치 | `alarm`, `action`, `approval`, `maintenance` | 현장 업무 기록 |
| 사용자 · 권한 | `role`, `app_user`, `user_scope` | 역할과 담당 분야 |
| 재생 · 카메라 | `replay_state`, `surface_state`, `camera` | 재생 위치, 카메라 상태 |

## 파일

| 파일 | 내용 |
|---|---|
| `00_schemas.sql` | 스키마: `tcm`(운영), `stg`(CSV 임시 적재) |
| `01_master.sql` · `02_measure.sql` | 기준 정보 · 측정 표 |
| `03_model.sql` | 규칙 → 실행 → 판정 → 성능 |
| `04_ops.sql` | 계정 · 경보 · 조치 · 승인 · 정비 · 인수인계 · 카메라 |
| `05_logic.sql` | 트리거와 함수: 교체 승인은 같은 분야 반장만, 본인 요청은 본인이 승인 못 함, as-of(재생 위치 이후 차단) |
| `06_roles.sh` | 서비스별 DB 계정 (삭제 권한은 어디에도 없음) |
| `07_seed_demo.sh` | 시연 계정 11개 + 카메라 |
| `08_alarm_feed.sql` | 재생 위치가 움직이면 그 구간의 점검 판정을 경보로 |
| `09_mlops.sql` · `10_mlops_roles.sh` | 모델 레지스트리 · 드리프트 · 재학습 기록, ML 계정 |
| `11_bworker.sql` · `12_bworker_role.sh` | 코일 판정기(B안) 상태와 계정 |
| `13_model_switch.sql` | 모델 승인 · 되돌리기를 한 트랜잭션으로 |
| `14_user_admin.sql` | 관리자가 작업자 아이디를 바꿀 권한 |
| `15_surface.sql` · `16_cv_role.sh` | 표면 카메라 5대 판정과 계정 |

## 이미 돌고 있는 DB를 바꿀 때

새 SQL 파일을 이 폴더에 더하고 `scripts/apply_*.sh`로 적용합니다(백업 먼저). 내 PC 데모 DB는 `docker compose down -v`로 초기화해도 되지만, 운영 DB에서는 `down -v`를 쓰지 않습니다.

정답 라벨 열은 적재 단계에서 버리므로 DB에 없습니다.
